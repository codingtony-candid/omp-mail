import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, sleep, waitFor } from "./helpers.mjs";

// A fake `herdr` binary on PATH that records argv and can be told to fail.
const bin = mkdtempSync(join(tmpdir(), "omp-mail-herdr-"));
const argvLog = join(bin, "argv.log");
writeFileSync(join(bin, "herdr"), `#!/bin/sh
printf '%s\\n' "$*" >> "${argvLog}"
if [ -n "$HERDR_FAKE_FAIL" ]; then echo "rename rejected: $HERDR_FAKE_FAIL" >&2; exit 1; fi
exit 0
`);
chmodSync(join(bin, "herdr"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

let d;
let boot;
before(async () => {
  d = await startDaemon();
  process.env.OMP_MAIL_HOME = d.home;
  ({ bootExtension: boot } = await import("./ext-helpers.mjs"));
});
after(async () => { await d?.kill(); rmSync(bin, { recursive: true, force: true }); });
beforeEach(() => {
  rmSync(argvLog, { force: true });
  delete process.env.HERDR_ENV;
  delete process.env.HERDR_PANE_ID;
  delete process.env.OMP_MAIL_HERDR;
  delete process.env.HERDR_FAKE_FAIL;
});

const argv = () => (existsSync(argvLog) ? readFileSync(argvLog, "utf8").trim().split("\n") : []);

test("outside Herdr: naming never spawns herdr", async () => {
  const ext = await boot({ sessionId: "hd-a-000001" });
  assert.equal(await ext.run("name arthur"), "name set: arthur");
  await ext.run("name -");
  await sleep(250);
  assert.deepEqual(argv(), []);
  ext.shutdown();
});

test("inside Herdr: name set renames the pane, clear clears it", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-7";
  const ext = await boot({ sessionId: "hd-b-000001" });
  assert.equal(await ext.run("name zaphod"), "name set: zaphod");
  await waitFor(() => argv().length === 1);
  assert.deepEqual(argv(), ["agent rename pane-7 zaphod"]);
  await ext.run("name -");
  await waitFor(() => argv().length === 2);
  assert.equal(argv()[1], "agent rename pane-7 --clear");
  // Clearing again is a no-op: we never touch a pane name we did not set.
  await ext.run("name -");
  await sleep(150);
  assert.equal(argv().length, 2);
  ext.shutdown();
});

test("/new keeps the mail name and re-applies it to the Herdr pane (Herdr may have dropped it)", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-11";
  const ext = await boot({ sessionId: "hd-f-000001" });
  assert.equal(await ext.run("name ford"), "name set: ford");
  await waitFor(() => argv().length === 1);
  // omp /new (or plan accept): same process, new session id, session_switch fires.
  ext.ctx.sessionManager.getSessionId = () => "hd-f-000002";
  await ext.handlers.get("session_switch")({}, ext.ctx);
  await waitFor(async () => (await ext.run("whoami")).includes("id hd-f-000002"));
  assert.match(await ext.run("whoami"), /^you are "ford" /);
  await waitFor(() => argv().length === 2);
  assert.deepEqual(argv(), ["agent rename pane-11 ford", "agent rename pane-11 ford"]); // re-applied, never --clear
  ext.shutdown();
});

test("OMP_MAIL_HERDR=0 is a kill switch inside Herdr", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-8";
  process.env.OMP_MAIL_HERDR = "0";
  const ext = await boot({ sessionId: "hd-c-000001" });
  await ext.run("name trillian");
  await sleep(250);
  assert.deepEqual(argv(), []);
  ext.shutdown();
});

test("herdr failure warns but keeps the mail name", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-9";
  process.env.HERDR_FAKE_FAIL = "pane busy";
  const ext = await boot({ sessionId: "hd-d-000001" });
  await ext.run("name marvin");
  await waitFor(() => ext.notices.some((n) => n.level === "warning"));
  const warn = ext.notices.find((n) => n.level === "warning");
  assert.equal(warn.text, "herdr rename failed: rename rejected: pane busy");
  assert.match(await ext.run("whoami"), /^you are "marvin"/);
  ext.shutdown();
});

test("name persisted in the daemon is re-applied to the pane on the next session start", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "pane-10";
  const first = await boot({ sessionId: "hd-e-000001" });
  await first.run("name ford");
  await waitFor(() => argv().length === 1);
  first.shutdown();
  rmSync(argvLog, { force: true });
  const second = await boot({ sessionId: "hd-e-000001" });
  await waitFor(() => argv().length === 1);
  assert.deepEqual(argv(), ["agent rename pane-10 ford"]);
  second.shutdown();
});
