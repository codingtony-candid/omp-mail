import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, session, waitFor } from "./helpers.mjs";

let d;
before(async () => { d = await startDaemon(); });
after(async () => { await d?.kill(); });

const offline = (c, id) => waitFor(async () => (await c.request({ type: "list" })).agents.find((a) => a.sessionId === id)?.alive === false);

test("prune removes only offline sessions older than the cutoff, with their mailbox and cursor", async () => {
  const a = await session(d.sock, { sessionId: "pr-a-000001", title: "Pr A" });
  const b = await session(d.sock, { sessionId: "pr-b-000001", title: "Pr B" });
  const c = await session(d.sock, { sessionId: "pr-c-000001", title: "Pr C" });
  assert.equal((await a.c.request({ type: "send", to: "pr-b", subject: "s", body: "b" })).type, "ok");
  const mailbox = join(d.home, "mail", "pr-b-000001.jsonl");
  const cursor = join(d.home, "mail", "pr-b-000001.cursor");
  writeFileSync(cursor, "1");
  assert.ok(existsSync(mailbox));
  b.c.close(); c.c.close();
  await offline(a.c, "pr-b-000001");
  await offline(a.c, "pr-c-000001");

  let r = await a.c.request({ type: "prune", days: 7 });
  assert.equal(r.type, "ok");
  assert.equal(r.removed, 0); // just went offline: lastSeen is now
  r = await a.c.request({ type: "prune", days: 0 });
  assert.equal(r.type, "ok");
  assert.equal(r.removed, 2);
  assert.equal(r.remaining, 1);
  assert.equal(existsSync(mailbox), false);
  assert.equal(existsSync(cursor), false);
  const list = await a.c.request({ type: "list" });
  assert.deepEqual(list.agents.map((x) => x.sessionId), ["pr-a-000001"]);
  assert.doesNotMatch(readFileSync(join(d.home, "mail", "agents.json"), "utf8"), /pr-b-000001/);
  a.c.close();
});

test("prune rejects bad days", async () => {
  const a = await session(d.sock, { sessionId: "pr-d-000001", title: "Pr D" });
  assert.equal((await a.c.request({ type: "prune", days: -1 })).type, "error");
  assert.equal((await a.c.request({ type: "prune", days: "x" })).type, "error");
  a.c.close();
});

test("forget removes one offline session by slug, refuses live and self", async () => {
  const a = await session(d.sock, { sessionId: "fg-a-000001", title: "Fg A" });
  const b = await session(d.sock, { sessionId: "fg-b-000001", title: "Fg B" });
  b.c.close();
  await offline(a.c, "fg-b-000001");

  let r = await a.c.request({ type: "forget", addr: "fg-b" });
  assert.equal(r.type, "ok");
  assert.equal(r.addr, "fg-b");
  assert.equal((await a.c.request({ type: "list" })).agents.some((x) => x.sessionId === "fg-b-000001"), false);
  r = await a.c.request({ type: "forget", addr: "fg-b" });
  assert.equal(r.type, "error");
  assert.equal(r.message, "unknown session: fg-b");
  r = await a.c.request({ type: "forget", addr: a.ack.slug });
  assert.equal(r.type, "error");
  assert.equal(r.message, "cannot forget yourself");

  const c = await session(d.sock, { sessionId: "fg-c-000001", title: "Fg C" });
  r = await a.c.request({ type: "forget", addr: "fg-c" });
  assert.equal(r.type, "error");
  assert.match(r.message, /is live/);
  a.c.close(); c.c.close();
});
