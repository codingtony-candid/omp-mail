import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, session, waitFor } from "./helpers.mjs";

let d;
let boot;
let repo;
before(async () => {
  d = await startDaemon();
  process.env.OMP_MAIL_HOME = d.home;
  ({ bootExtension: boot } = await import("./ext-helpers.mjs"));
  // A throwaway git repo with an origin remote — identifiers only leave via intro.
  repo = mkdtempSync(join(tmpdir(), "omp-mail-repo-"));
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "pipe" }).toString().trim();
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  g("remote", "add", "origin", "https://example.com/demo-org/demo-repo.git");
});
after(async () => { await d?.kill(); rmSync(repo, { recursive: true, force: true }); });

test("intro frame merges per key, clears with null, caps length, ignores unknown keys, survives re-register", async () => {
  const { c } = await session(d.sock, { sessionId: "in-a-000001", title: "a" });
  let r = await c.request({ type: "intro", intro: { repo: "demo-org/demo-repo", branch: "main", bogus: "x" } });
  assert.equal(r.type, "ok");
  assert.deepEqual(r.intro, { repo: "demo-org/demo-repo", branch: "main" });
  r = await c.request({ type: "intro", intro: { purpose: "qa scan" } });
  assert.deepEqual(r.intro, { repo: "demo-org/demo-repo", branch: "main", purpose: "qa scan" });
  r = await c.request({ type: "intro", intro: { branch: null, purpose: "x".repeat(300) } });
  assert.deepEqual(r.intro, { repo: "demo-org/demo-repo", purpose: "x".repeat(200) });
  const list = await c.request({ type: "list" });
  assert.deepEqual(list.agents.find((a) => a.sessionId === "in-a-000001").intro, r.intro);
  c.close();
  const again = await session(d.sock, { sessionId: "in-a-000001", title: "a" });
  assert.deepEqual(again.ack.intro, r.intro);
  again.c.close();
});

test("extension gathers repo@branch from git, purpose round-trips, hello card has no absolute paths", async () => {
  const peer = await session(d.sock, { sessionId: "in-peer-000001", title: "peer" });
  const ext = await boot({ sessionId: "in-ext-000001", cwd: repo, sessionName: "Demo Session" });
  assert.equal(await ext.run("name ford"), "name set: ford");

  const row = await waitFor(async () => {
    const list = await peer.c.request({ type: "list" });
    const r = list.agents.find((a) => a.sessionId === "in-ext-000001");
    return r?.intro?.repo ? r : null;
  });
  assert.equal(row.intro.repo, "demo-org/demo-repo");
  assert.equal(row.intro.branch, "main");
  assert.equal(row.intro.worktree, undefined);

  assert.equal(await ext.run("purpose qa scan of auth"), "purpose set: qa scan of auth");
  assert.equal(await ext.run("purpose"), "purpose: qa scan of auth  (set: /mail purpose <text> · clear: /mail purpose -)");

  // Roster rendering: repo@branch on the default row, purpose only when verbose.
  const brief = await ext.run("agents");
  assert.match(brief, /● ford · Demo Session · omp-mail-repo-[^ ]+ · demo-org\/demo-repo@main · live$/m);
  assert.doesNotMatch(brief, /qa scan/);
  assert.doesNotMatch(brief, /in-ext-000001/);
  const verbose = await ext.run("agents -v");
  assert.match(verbose, /ford .* · in-ext-000001 · .* · qa scan of auth/);

  // Filters: registry holds live ford (ext), live peer, offline in-a-000001.
  const byName = await ext.run("agents ford");
  assert.match(byName, /^● ford /m);
  assert.doesNotMatch(byName, /peer|in-a/);
  assert.doesNotMatch(await ext.run("agents --live"), /○/);
  assert.equal(await ext.run("agents nobody"), 'no agents match "nobody"');
  const tool = await ext.tools.get("mail_agents").execute("t", { name: "ford" });
  assert.match(tool.content[0].text, /^● ford /);

  await ext.run("hello peer");
  const mail = await peer.c.next("mail");
  assert.equal(mail.subject, "hello from ford");
  assert.equal(mail.fromAddr, "ford");
  assert.equal(mail.body, [
    "name: ford",
    "title: Demo Session",
    "repo: demo-org/demo-repo",
    "branch: main",
    "purpose: qa scan of auth",
  ].join("\n"));
  assert.doesNotMatch(mail.body, /(^|\s)\/[^\s]/, "card must not carry an absolute path");

  assert.equal(await ext.run("purpose -"), "purpose cleared");
  ext.shutdown();
  peer.c.close();
});

test("purpose persists in the daemon and is restored on the next session start", async () => {
  const first = await boot({ sessionId: "in-p-000001", cwd: repo });
  await first.run("purpose triage bugs");
  first.shutdown();
  const second = await boot({ sessionId: "in-p-000001", cwd: repo });
  assert.equal(await second.run("purpose"), "purpose: triage bugs  (set: /mail purpose <text> · clear: /mail purpose -)");
  second.shutdown();
});

test("outside a git repo the card carries only name and title", async () => {
  const plain = mkdtempSync(join(tmpdir(), "omp-mail-plain-"));
  try {
    const peer = await session(d.sock, { sessionId: "in-peer2-000001", title: "peer2" });
    const ext = await boot({ sessionId: "in-nogit-000001", cwd: plain, sessionName: "Plain" });
    await ext.run("hello peer2");
    const mail = await peer.c.next("mail");
    assert.equal(mail.body, "name: plain\ntitle: Plain");
    ext.shutdown();
    peer.c.close();
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});
