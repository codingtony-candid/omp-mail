// Test helpers: spawn an isolated daemon in a temp OMP_MAIL_HOME and talk
// NDJSON to it over the Unix socket.
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DAEMON = fileURLToPath(new URL("../daemon.mjs", import.meta.url));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(pred, { timeout = 3000, step = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await sleep(step);
  }
}

// Start a daemon in a fresh temp home. `home` may be passed to restart a
// daemon over an existing state dir (registry/mailbox persistence tests).
export async function startDaemon({ home, env = {} } = {}) {
  const owned = !home;
  home ??= mkdtempSync(join(tmpdir(), "omp-mail-"));
  const sock = join(home, "mail-daemon.sock");
  const child = spawn(process.execPath, [DAEMON], {
    env: { ...process.env, OMP_MAIL_HOME: home, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  await waitFor(() => existsSync(sock) && out.includes("listening"), { timeout: 5000 });
  const kill = async ({ keepHome = false, signal = "SIGTERM" } = {}) => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill(signal);
      await exited;
    }
    if (owned && !keepHome) rmSync(home, { recursive: true, force: true });
  };
  return { home, sock, child, kill, output: () => out };
}

// NDJSON client. `next(pred)` resolves with the first frame matching `pred`
// (a type string or a predicate); frames arriving before a matching `next`
// call are buffered so nothing is lost between awaits.
export function client(sock) {
  const socket = connect(sock);
  const queue = [];
  const waiters = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      const w = waiters.findIndex((x) => x.pred(frame));
      if (w >= 0) waiters.splice(w, 1)[0].resolve(frame);
      else queue.push(frame);
    }
  });
  socket.on("error", () => {});
  const ready = new Promise((r) => socket.once("connect", r));
  const toPred = (p) => (typeof p === "string" ? (f) => f.type === p : p ?? (() => true));
  return {
    socket,
    ready,
    send(frame) { socket.write(JSON.stringify(frame) + "\n"); },
    next(p, timeout = 3000) {
      const pred = toPred(p);
      const i = queue.findIndex(pred);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const k = waiters.indexOf(w);
          if (k >= 0) { waiters.splice(k, 1); reject(new Error(`next(${String(p)}): timed out`)); }
        }, timeout).unref();
      });
    },
    // Send a frame with a reqId and await the matching response.
    async request(frame, timeout = 3000) {
      const reqId = Math.random().toString(36).slice(2);
      const p = this.next((f) => f.reqId === reqId, timeout);
      this.send({ ...frame, reqId });
      return p;
    },
    pending() { return queue.length; },
    close() { socket.destroy(); },
  };
}

// Register a session and return the client plus the register ack.
export async function session(sock, { sessionId, title, cwd = "/tmp/demo-repo", pid = 1 }) {
  const c = client(sock);
  await c.ready;
  const ack = await c.request({ type: "register", sessionId, title, cwd, pid });
  return { c, ack };
}
