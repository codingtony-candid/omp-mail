import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitFor } from "./helpers.mjs";

const home = mkdtempSync(join(tmpdir(), "omp-mail-upg-"));
mkdirSync(join(home, "mail"), { recursive: true });
const pidPath = join(home, "mail-daemon.pid");
const readPid = () => { try { return Number(readFileSync(pidPath, "utf8")) || 0; } catch { return 0; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

after(() => {
  const pid = readPid();
  if (pid && alive(pid)) { try { process.kill(pid, "SIGTERM"); } catch {} }
  rmSync(home, { recursive: true, force: true });
});

test("a pre-0.2 daemon is replaced by the bundled one on first register", async () => {
  const old = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/old-daemon.mjs", import.meta.url))], {
    env: { ...process.env, OMP_MAIL_HOME: home }, stdio: ["ignore", "pipe", "ignore"],
  });
  let out = "";
  old.stdout.on("data", (d) => { out += d; });
  await waitFor(() => out.includes("listening"));
  assert.equal(readPid(), old.pid);

  process.env.OMP_MAIL_HOME = home;
  const { bootExtension } = await import("./ext-helpers.mjs");
  const ext = await bootExtension({ sessionId: "upg-a-000001", sessionName: "Upgrade Check", timeout: 10_000 });

  // Old daemon got killed by the extension…
  await waitFor(() => old.exitCode !== null || old.signalCode !== null, { timeout: 5000 });
  assert.ok(ext.notices.some((n) => n.text === "omp-mail: restarted outdated mail daemon"), JSON.stringify(ext.notices));
  // …and the bundled daemon took over the same socket (reconnect fires after 2s).
  await waitFor(() => readPid() && readPid() !== old.pid && alive(readPid()), { timeout: 8000 });
  await waitFor(async () => (await ext.run("test")).startsWith("daemon ok"), { timeout: 8000 });
  assert.match(await ext.run("whoami"), /^you are "upgrade-check" · session "Upgrade Check" · slug upgrade-check · id upg-a-000001$/);
  assert.ok(existsSync(join(home, "mail", "agents.json")));
  ext.shutdown();
});
