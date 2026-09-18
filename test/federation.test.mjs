import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, session, waitFor, sleep } from "./helpers.mjs";

let haveOpenssl = true;
try { execFileSync("openssl", ["version"], { stdio: "ignore" }); } catch { haveOpenssl = false; }
const skip = haveOpenssl ? false : "openssl not on PATH";

// hub + spoke daemons in separate homes; fast ping/reconnect so the keepalive
// path is observable within a test.
const fastEnv = { OMP_MAIL_FED_PING_MS: "200", OMP_MAIL_FED_RECONNECT_MS: "200" };
let hubD, spokeD, hubS, spokeS, code, rotatedCode;

before(async () => {
  if (skip) return;
  hubD = await startDaemon({ env: fastEnv });
  spokeD = await startDaemon({ env: fastEnv });
  hubS = await session(hubD.sock, { sessionId: "hub-a-000001", title: "Hub Arthur" });
  await hubS.c.request({ type: "name", name: "arthur" });
  spokeS = await session(spokeD.sock, { sessionId: "spk-f-000001", title: "Spoke Ford" });
  await spokeS.c.request({ type: "name", name: "ford" });
});
after(async () => { await hubD?.kill(); await spokeD?.kill(); });

const rosterOf = async (c) => (await c.request({ type: "list" })).agents.filter((a) => a.remote).map((a) => a.name).sort();
const peersOf = async (c) => (await c.request({ type: "peers" })).peers;

test("serve mints a pairing code and persists key material under OMP_MAIL_HOME", { skip }, async () => {
  const r = await hubS.c.request({ type: "serve", port: 0, as: "hub" }, 15_000);
  assert.equal(r.type, "ok", JSON.stringify(r));
  assert.equal(r.label, "hub");
  assert.match(r.code, /^.+:\d+\/[0-9a-f]{32}\.[A-Za-z0-9_-]{16,}$/);
  assert.equal(Number(r.code.split("/")[0].split(":").pop()), r.port);
  code = r.code;
  for (const f of ["tls-key.pem", "tls-cert.pem", "token", "peers.json"]) assert.ok(existsSync(join(hubD.home, "mail-federation", f)), f);
  const peers = await peersOf(hubS.c);
  assert.deepEqual(peers.map((p) => [p.label, p.role, p.state]), [["hub", "hub", "serving"]]);
});

test("connect pins the fingerprint, exchanges rosters, and qualifies addresses", { skip }, async () => {
  // The code names the machine's hostname; tests must dial loopback.
  const local = code.replace(/^[^/]+:(\d+)\//, "127.0.0.1:$1/");
  const r = await spokeS.c.request({ type: "connect", code: local, as: "spoke" }, 15_000);
  assert.equal(r.type, "ok", JSON.stringify(r));
  assert.equal(r.label, "spoke");
  assert.equal(r.hubLabel, "hub");
  assert.deepEqual(await rosterOf(spokeS.c), ["arthur@hub"]);
  await waitFor(async () => (await rosterOf(hubS.c)).length === 1);
  assert.deepEqual(await rosterOf(hubS.c), ["ford@spoke"]);
  const row = (await hubS.c.request({ type: "list" })).agents.find((a) => a.remote);
  assert.equal(row.sessionId, null);
  assert.equal(row.cwd, "");
  assert.equal(row.title, "Spoke Ford");
  assert.equal(row.peer, "spoke");
  const persisted = JSON.parse(readFileSync(join(spokeD.home, "mail-federation", "peers.json"), "utf8"));
  assert.equal(persisted.hub.code, local);
  assert.equal(persisted.label, "spoke");
});

test("roster updates propagate: name change and new/closed sessions", { skip }, async () => {
  const extra = await session(spokeD.sock, { sessionId: "spk-z-000001", title: "Zaphod" });
  await waitFor(async () => (await rosterOf(hubS.c)).length === 2);
  assert.deepEqual(await rosterOf(hubS.c), ["ford@spoke", "zaphod@spoke"]);
  await extra.c.request({ type: "name", name: "beeblebrox" });
  await waitFor(async () => (await rosterOf(hubS.c)).includes("beeblebrox@spoke"));
  extra.c.close();
  await waitFor(async () => (await rosterOf(hubS.c)).length === 1);
});

test("cross-machine send in both directions carries remote:true and a qualified fromAddr", { skip }, async () => {
  const r = await spokeS.c.request({ type: "send", to: "arthur@hub", subject: "hi there", body: "from the spoke" });
  assert.equal(r.type, "ok", JSON.stringify(r));
  assert.equal(r.remote, true);
  assert.equal(r.live, 1);
  const m = await hubS.c.next("mail");
  assert.equal(m.remote, true);
  assert.equal(m.fromAddr, "ford@spoke");
  assert.equal(m.fromTitle, "Spoke Ford");
  assert.equal(m.subject, "hi there");
  assert.equal(m.to, "hub-a-000001");
  assert.equal(m.seq, 1);
  // Reply along the qualified address the header showed.
  const back = await hubS.c.request({ type: "send", to: m.fromAddr, subject: "Re: hi there", body: "ack" });
  assert.equal(back.type, "ok", JSON.stringify(back));
  const m2 = await spokeS.c.next("mail");
  assert.equal(m2.fromAddr, "arthur@hub");
  assert.equal(m2.remote, true);
  // Stored in the recipient mailbox like local mail.
  const inbox = await spokeS.c.request({ type: "inbox" });
  assert.equal(inbox.messages.at(-1).id, m2.id);
});

test("local address qualified with the own label resolves locally; unknown peers and broadcasts fail", { skip }, async () => {
  const other = await session(hubD.sock, { sessionId: "hub-t-000001", title: "Trillian" });
  const r = await hubS.c.request({ type: "send", to: "trillian@hub", subject: "local", body: "x" });
  assert.equal(r.type, "ok");
  assert.equal(r.remote, undefined);
  await other.c.next("mail");
  other.c.close();
  const bad = await spokeS.c.request({ type: "send", to: "nobody@hub", subject: "x", body: "y" });
  assert.equal(bad.type, "error");
  assert.equal(bad.message, "nobody@hub: unknown recipient: nobody");
  const badPeer = await spokeS.c.request({ type: "send", to: "arthur@mars", subject: "x", body: "y" });
  assert.equal(badPeer.type, "error");
  assert.equal(badPeer.message, "arthur@mars: unknown peer: mars");
  const bcast = await spokeS.c.request({ type: "send", to: "all@hub", subject: "x", body: "y" });
  assert.equal(bcast.type, "error");
  assert.equal(bcast.message, "all@hub: broadcast is local only");
});

test("keepalive: an unresponsive hub is detected via missed pongs and the spoke reconnects", { skip }, async () => {
  hubD.child.kill("SIGSTOP"); // socket stays open, no pongs
  try {
    await waitFor(async () => (await peersOf(spokeS.c)).some((p) => p.role === "hub" && p.state === "reconnecting"), { timeout: 3000 });
  } finally {
    hubD.child.kill("SIGCONT");
  }
  await waitFor(async () => (await peersOf(spokeS.c)).some((p) => p.role === "hub" && p.state === "connected"), { timeout: 5000 });
  await waitFor(async () => (await rosterOf(hubS.c)).includes("ford@spoke"));
  assert.deepEqual(await rosterOf(spokeS.c), ["arthur@hub"]);
});

test("bad token and wrong fingerprint are rejected", { skip }, async () => {
  const other = await startDaemon({ env: fastEnv });
  try {
    const s = await session(other.sock, { sessionId: "oth-a-000001", title: "Other" });
    const local = code.replace(/^[^/]+:(\d+)\//, "127.0.0.1:$1/");
    const bad = await s.c.request({ type: "connect", code: local.slice(0, -4) + "XXXX" }, 15_000);
    assert.equal(bad.type, "error");
    assert.equal(bad.message, "bad token");
    // Second hub with its own cert; use hub #1's fingerprint+token against it.
    const srv = await s.c.request({ type: "serve", port: 0, as: "other" }, 15_000);
    assert.equal(srv.type, "ok", JSON.stringify(srv));
    const spoofed = local.replace(/:\d+\//, `:${srv.port}/`);
    const fp = await s.c.request({ type: "connect", code: spoofed }, 15_000);
    assert.equal(fp.type, "error");
    assert.equal(fp.message, "fingerprint mismatch");
    // Neither failure left a persisted hub behind.
    const persisted = JSON.parse(readFileSync(join(other.home, "mail-federation", "peers.json"), "utf8"));
    assert.equal(persisted.hub, null);
    s.c.close();
  } finally {
    await other.kill();
  }
});

test("revoke drops a link now; rotate invalidates the old code and the spoke stops retrying", { skip }, async () => {
  const rv = await hubS.c.request({ type: "revoke", label: "spoke" });
  assert.equal(rv.type, "ok");
  await waitFor(async () => (await rosterOf(hubS.c)).length === 0);
  // Token still valid → spoke reconnects on its own.
  await waitFor(async () => (await rosterOf(hubS.c)).includes("ford@spoke"), { timeout: 5000 });

  const rot = await hubS.c.request({ type: "rotate" });
  assert.equal(rot.type, "ok");
  assert.notEqual(rot.code, code);
  rotatedCode = rot.code;
  await waitFor(async () => (await peersOf(spokeS.c)).some((p) => p.role === "hub" && p.state === "rejected"), { timeout: 5000 });
  await sleep(600); // several fast reconnect windows
  assert.deepEqual(await rosterOf(hubS.c), []);
  assert.equal(JSON.parse(readFileSync(join(spokeD.home, "mail-federation", "peers.json"), "utf8")).hub, null);

  const old = await spokeS.c.request({ type: "connect", code: code.replace(/^[^/]+:(\d+)\//, "127.0.0.1:$1/") }, 15_000);
  assert.equal(old.type, "error");
  assert.equal(old.message, "bad token");
  const fresh = await spokeS.c.request({ type: "connect", code: rot.code.replace(/^[^/]+:(\d+)\//, "127.0.0.1:$1/") }, 15_000);
  assert.equal(fresh.type, "ok", JSON.stringify(fresh));
  assert.deepEqual(await rosterOf(spokeS.c), ["arthur@hub"]);

  const dc = await spokeS.c.request({ type: "disconnect" });
  assert.equal(dc.had, true);
  await waitFor(async () => (await rosterOf(hubS.c)).length === 0);
  assert.deepEqual(await rosterOf(spokeS.c), []);
});

test("hub resumes serving after a daemon restart with the same code", { skip }, async () => {
  hubS.c.close();
  await hubD.kill({ keepHome: true });
  hubD = await startDaemon({ home: hubD.home, env: fastEnv });
  hubS = await session(hubD.sock, { sessionId: "hub-a-000001", title: "Hub Arthur" });
  const peers = await waitFor(async () => { const p = await peersOf(hubS.c); return p.some((x) => x.state === "serving") ? p : null; });
  const port = peers.find((x) => x.state === "serving").port;
  const current = (await hubS.c.request({ type: "serve", port, as: "hub" }, 15_000)).code;
  // Same fingerprint + token as the rotated code (cert and token persisted), same port.
  assert.equal(current.split("/")[1], rotatedCode.split("/")[1]);
  assert.equal(port, Number(rotatedCode.split("/")[0].split(":").pop()));
  const r = await spokeS.c.request({ type: "connect", code: current.replace(/^[^/]+:(\d+)\//, "127.0.0.1:$1/") }, 15_000);
  assert.equal(r.type, "ok", JSON.stringify(r));
  await spokeS.c.request({ type: "disconnect" });
});
