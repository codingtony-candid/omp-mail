import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, client, session, waitFor } from "./helpers.mjs";

let d;
before(async () => { d = await startDaemon(); });
after(async () => { await d?.kill(); });

test("register acks with slug and writes state only under OMP_MAIL_HOME", async () => {
  const { c, ack } = await session(d.sock, { sessionId: "sess-a-000001", title: "Arthur Review" });
  assert.equal(ack.type, "ok");
  assert.equal(ack.op, "register");
  assert.equal(ack.sessionId, "sess-a-000001");
  assert.equal(typeof ack.slug, "string");
  assert.ok(existsSync(join(d.home, "mail-daemon.pid")));
  assert.ok(existsSync(join(d.home, "mail-daemon.log")));
  assert.ok(existsSync(join(d.home, "mail", "agents.json")));
  c.close();
});

test("rejects unsafe sessionId", async () => {
  const c = client(d.sock);
  await c.ready;
  const res = await c.request({ type: "register", sessionId: "../escape", title: "x" });
  assert.equal(res.type, "error");
  assert.equal(res.message, "invalid sessionId");
  const res2 = await c.request({ type: "register", sessionId: "__proto__", title: "x" });
  assert.equal(res2.type, "error");
  c.close();
});

test("live send delivers a mail frame to the connected recipient", async () => {
  const a = await session(d.sock, { sessionId: "live-a-000001", title: "a" });
  const b = await session(d.sock, { sessionId: "live-b-000001", title: "b" });
  const ok = await a.c.request({ type: "send", to: "live-b-000001", subject: "ping", body: "hi" });
  assert.equal(ok.type, "ok");
  assert.equal(ok.live, 1);
  const mail = await b.c.next("mail");
  assert.equal(mail.subject, "ping");
  assert.equal(mail.body, "hi");
  assert.equal(mail.from, "live-a-000001");
  assert.equal(mail.seq, 1);
  a.c.close(); b.c.close();
});

test("self-send is blocked", async () => {
  const a = await session(d.sock, { sessionId: "self-a-000001", title: "a" });
  const res = await a.c.request({ type: "send", to: "self-a-000001", subject: "x", body: "y" });
  assert.equal(res.type, "error");
  assert.match(res.message, /self-send blocked/);
  a.c.close();
});

test("offline mail is stored and replayed once on re-register (cursor advances)", async () => {
  const b = await session(d.sock, { sessionId: "off-b-000001", title: "b" });
  b.c.close();
  await waitFor(async () => {
    const reg = JSON.parse(readFileSync(join(d.home, "mail", "agents.json"), "utf8"));
    return reg["off-b-000001"]?.alive === false;
  });
  const a = await session(d.sock, { sessionId: "off-a-000001", title: "a" });
  const ok = await a.c.request({ type: "send", to: "off-b-000001", subject: "later", body: "read me" });
  assert.equal(ok.type, "ok");
  assert.equal(ok.live, 0);
  assert.ok(existsSync(join(d.home, "mail", "off-b-000001.jsonl")));

  const b2 = client(d.sock);
  await b2.ready;
  b2.send({ type: "register", sessionId: "off-b-000001", title: "b", cwd: "/tmp/demo-repo", pid: 1 });
  const replay = await b2.next("mail");
  assert.equal(replay.subject, "later");
  await b2.next("ok");
  b2.close();

  // Second register: cursor already advanced, nothing replays.
  const b3 = client(d.sock);
  await b3.ready;
  const ack = await b3.request({ type: "register", sessionId: "off-b-000001", title: "b", cwd: "/tmp/demo-repo", pid: 1 });
  assert.equal(ack.type, "ok");
  assert.equal(b3.pending(), 0);
  const inbox = await b3.request({ type: "inbox" });
  assert.equal(inbox.messages.length, 1);
  a.c.close(); b3.close();
});

test("unregistered socket cannot send or list", async () => {
  const c = client(d.sock);
  await c.ready;
  const r1 = await c.request({ type: "send", to: "all", subject: "x", body: "y" });
  assert.equal(r1.type, "error");
  assert.equal(r1.message, "not registered");
  const r2 = await c.request({ type: "list" });
  assert.equal(r2.type, "error");
  c.close();
});
