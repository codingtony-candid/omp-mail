import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, session, waitFor } from "./helpers.mjs";

let d;
before(async () => { d = await startDaemon(); });
after(async () => { await d?.kill(); });

test("register derives slug from title and acks name=null", async () => {
  const { c, ack } = await session(d.sock, { sessionId: "nm-a-000001", title: "Arthur Review" });
  assert.equal(ack.slug, "arthur-review");
  assert.equal(ack.name, null);
  c.close();
});

test("name set / clear / grammar", async () => {
  const { c } = await session(d.sock, { sessionId: "nm-b-000001", title: "b" });
  let r = await c.request({ type: "name", name: "arthur" });
  assert.equal(r.type, "ok");
  assert.equal(r.name, "arthur");

  for (const bad of ["Arthur", "9x", "a".repeat(33), "with space", "dot.name"]) {
    r = await c.request({ type: "name", name: bad });
    assert.equal(r.type, "error", `expected rejection for ${JSON.stringify(bad)}`);
    assert.match(r.message, /must match/);
  }
  // valid edge: 32 chars, underscores and digits
  r = await c.request({ type: "name", name: "a1_-" + "z".repeat(28) });
  assert.equal(r.type, "ok");

  r = await c.request({ type: "name", name: null });
  assert.equal(r.type, "ok");
  assert.equal(r.name, null);
  r = await c.request({ type: "name", name: "arthur" });
  assert.equal(r.type, "ok");
  r = await c.request({ type: "name", name: "" });
  assert.equal(r.name, null);
  c.close();
});

test("name collisions: another session's name and another session's slug are both taken", async () => {
  const a = await session(d.sock, { sessionId: "col-a-000001", title: "Ford Prefect" }); // slug ford-prefect
  const b = await session(d.sock, { sessionId: "col-b-000001", title: "b" });
  assert.equal((await a.c.request({ type: "name", name: "zaphod" })).type, "ok");

  let r = await b.c.request({ type: "name", name: "zaphod" });
  assert.equal(r.type, "error");
  assert.equal(r.message, "name taken by zaphod");

  r = await b.c.request({ type: "name", name: "ford-prefect" });
  assert.equal(r.type, "error");
  assert.equal(r.message, "name taken by zaphod");

  // Re-setting your own current name is fine.
  assert.equal((await a.c.request({ type: "name", name: "zaphod" })).type, "ok");
  a.c.close(); b.c.close();
});

test("new registrations never receive a slug equal to an existing name", async () => {
  const a = await session(d.sock, { sessionId: "slg-a-000001", title: "a" });
  assert.equal((await a.c.request({ type: "name", name: "trillian" })).type, "ok");
  const b = await session(d.sock, { sessionId: "slg-b-000001", title: "Trillian" });
  assert.equal(b.ack.slug, "trillian-2");
  a.c.close(); b.c.close();
});

test("register with inheritFrom moves the name to the new session", async () => {
  const { c } = await session(d.sock, { sessionId: "nm-i-000001", title: "i" });
  assert.equal((await c.request({ type: "name", name: "ford" })).type, "ok");
  // /new: same socket, new session id, previous id handed over.
  const ack = await c.request({ type: "register", sessionId: "nm-i-000002", title: "i", cwd: "/tmp/demo-repo", pid: 1, inheritFrom: "nm-i-000001" });
  assert.equal(ack.type, "ok");
  assert.equal(ack.name, "ford");
  const list = await c.request({ type: "list" });
  assert.equal(list.agents.find((a) => a.sessionId === "nm-i-000001").name, null);
  assert.equal(list.agents.find((a) => a.sessionId === "nm-i-000002").name, "ford");

  const other = await session(d.sock, { sessionId: "nm-i-other01", title: "o" });
  const r = await other.c.request({ type: "send", to: "ford", subject: "s", body: "b" });
  assert.equal(r.type, "ok");
  assert.equal(r.toId, "nm-i-000002");
  c.close(); other.c.close();
});

test("inheritFrom never overwrites a target that already has a name", async () => {
  const a = await session(d.sock, { sessionId: "nm-j-000001", title: "j" });
  const b = await session(d.sock, { sessionId: "nm-j-000002", title: "j" });
  assert.equal((await a.c.request({ type: "name", name: "ford" })).type, "ok");
  assert.equal((await b.c.request({ type: "name", name: "arthur" })).type, "ok");
  const ack = await b.c.request({ type: "register", sessionId: "nm-j-000002", title: "j", cwd: "/tmp/demo-repo", pid: 1, inheritFrom: "nm-j-000001" });
  assert.equal(ack.name, "arthur");
  const list = await b.c.request({ type: "list" });
  assert.equal(list.agents.find((x) => x.sessionId === "nm-j-000001").name, "ford");
  a.c.close(); b.c.close();
});

test("an offline session's name can be taken over; a live one still blocks", async () => {
  const a = await session(d.sock, { sessionId: "tk-a-000001", title: "Tk A" });
  assert.equal((await a.c.request({ type: "name", name: "marvin" })).type, "ok");
  a.c.close();
  const b = await session(d.sock, { sessionId: "tk-b-000001", title: "Tk B" });
  await waitFor(async () => (await b.c.request({ type: "list" })).agents.find((x) => x.sessionId === "tk-a-000001").alive === false);

  let r = await b.c.request({ type: "name", name: "marvin" });
  assert.equal(r.type, "ok");
  assert.equal(r.takenFrom, "tk-a");
  const list = await b.c.request({ type: "list" });
  const loser = list.agents.find((x) => x.sessionId === "tk-a-000001");
  assert.equal(loser.name, null);
  assert.equal(loser.slug, "tk-a");

  const c = await session(d.sock, { sessionId: "tk-c-000001", title: "Tk C" });
  r = await c.c.request({ type: "name", name: "marvin" });
  assert.equal(r.type, "error");
  assert.equal(r.message, "name taken by marvin");
  b.c.close(); c.c.close();
});

test("send carries fromAddr (name over slug) and fromTitle; no session id in addr fields", async () => {
  const a = await session(d.sock, { sessionId: "snd-a-000001", title: "Sender Title" });
  const b = await session(d.sock, { sessionId: "snd-b-000001", title: "b" });
  await a.c.request({ type: "send", to: "snd-b-000001", subject: "s1", body: "x" });
  let m = await b.c.next("mail");
  assert.equal(m.fromAddr, "sender-title");
  assert.equal(m.fromTitle, "Sender Title");
  assert.equal(m.fromName, undefined);
  assert.equal(m.fromSlug, undefined);

  await a.c.request({ type: "name", name: "marvin" });
  await a.c.request({ type: "send", to: "snd-b-000001", subject: "s2", body: "x" });
  m = await b.c.next("mail");
  assert.equal(m.fromAddr, "marvin");
  a.c.close(); b.c.close();
});

test("resolve precedence: name beats slug beats id prefix", async () => {
  // Session X's slug is "target"; session Y takes the name "target-2"... build
  // a case where a name and another session's slug would both match.
  const x = await session(d.sock, { sessionId: "prec-x-000001", title: "Target" }); // slug target
  const y = await session(d.sock, { sessionId: "prec-y-000001", title: "y" });
  const z = await session(d.sock, { sessionId: "prec-z-000001", title: "z" });
  // Y cannot take "target" (X's slug) — collision rule. So test name > id-prefix instead:
  assert.equal((await y.c.request({ type: "name", name: "prec-z" })).type, "ok");
  // "prec-z" is both Y's name and a ≥6-char prefix of Z's id → name wins.
  const ok = await x.c.request({ type: "send", to: "prec-z", subject: "who", body: "?" });
  assert.equal(ok.type, "ok");
  assert.equal(ok.toId, "prec-y-000001");
  await y.c.next("mail");
  // slug still resolves
  const ok2 = await y.c.request({ type: "send", to: "target", subject: "slug", body: "?" });
  assert.equal(ok2.toId, "prec-x-000001");
  await x.c.next("mail");
  // id prefix resolves when nothing else matches
  const ok3 = await x.c.request({ type: "send", to: "prec-z-0", subject: "prefix", body: "?" });
  assert.equal(ok3.toId, "prec-z-000001");
  await z.c.next("mail");
  x.c.close(); y.c.close(); z.c.close();
});

test('"all" excludes the sender', async () => {
  const home = mkdtempSync(join(tmpdir(), "omp-mail-all-"));
  const iso = await startDaemon({ home });
  try {
    const a = await session(iso.sock, { sessionId: "all-a-000001", title: "a" });
    const solo = await a.c.request({ type: "send", to: "all", subject: "x", body: "y" });
    assert.equal(solo.type, "error");
    assert.equal(solo.message, "no other sessions registered");
    const b = await session(iso.sock, { sessionId: "all-b-000001", title: "b" });
    const c = await session(iso.sock, { sessionId: "all-c-000001", title: "c" });
    const r = await a.c.request({ type: "send", to: "all", subject: "bcast", body: "y" });
    assert.equal(r.type, "ok");
    assert.equal(r.delivered, 2);
    await b.c.next("mail");
    await c.c.next("mail");
    assert.equal(a.c.pending(), 0);
    a.c.close(); b.c.close(); c.c.close();
  } finally {
    await iso.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

test("migrates a pre-0.2 registry (name=title, aliases[]) on load", async () => {
  const home = mkdtempSync(join(tmpdir(), "omp-mail-mig-"));
  mkdirSync(join(home, "mail"), { recursive: true });
  writeFileSync(join(home, "mail", "agents.json"), JSON.stringify({
    "old-a-000001": { name: "Old Title A", slug: "old-title-a", aliases: ["arthur"], cwd: "/tmp/demo-repo", pid: 1, lastSeen: 1, alive: false, cursor: 0 },
    "old-b-000001": { name: "Old Title B", slug: "old-title-b", aliases: [], cwd: "/tmp/demo-repo", pid: 1, lastSeen: 1, alive: false, cursor: 3 },
  }));
  const iso = await startDaemon({ home });
  try {
    const reg = JSON.parse(readFileSync(join(home, "mail", "agents.json"), "utf8"));
    assert.deepEqual(
      { name: reg["old-a-000001"].name, title: reg["old-a-000001"].title, aliases: reg["old-a-000001"].aliases },
      { name: "arthur", title: "Old Title A", aliases: undefined },
    );
    assert.equal(reg["old-b-000001"].name, null);
    assert.equal(reg["old-b-000001"].title, "Old Title B");
    assert.equal(reg["old-b-000001"].cursor, 3);
    // Migrated name is a live address.
    const { c } = await session(iso.sock, { sessionId: "new-c-000001", title: "c" });
    const r = await c.request({ type: "send", to: "arthur", subject: "x", body: "y" });
    assert.equal(r.type, "ok");
    assert.equal(r.toId, "old-a-000001");
    const list = await c.request({ type: "list" });
    const row = list.agents.find((a) => a.sessionId === "old-a-000001");
    assert.equal(row.name, "arthur");
    assert.equal(row.title, "Old Title A");
    assert.equal(row.aliases, undefined);
    c.close();
  } finally {
    await iso.kill();
    rmSync(home, { recursive: true, force: true });
  }
});
