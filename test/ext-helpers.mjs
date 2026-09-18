// Boot the real extension (omp-mail.ts) against a test daemon with a fake
// `pi` API and a fake command context. Set OMP_MAIL_HOME (and any HERDR_*
// vars) on process.env *before* calling bootExtension: module-level paths are
// read at import, per-instance flags at ompMail(pi) time.
import { waitFor } from "./helpers.mjs";

// zod stub: any method call returns the stub (z.object({...}), z.string().describe(...)).
const zodStub = new Proxy(function () {}, {
  get: (_t, prop) => (prop === Symbol.toPrimitive ? undefined : () => zodStub),
  apply: () => zodStub,
});

export function fakePi({ sessionName = "Demo Session" } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const userMessages = [];
  const pi = {
    zod: zodStub,
    on(ev, fn) { handlers.set(ev, fn); },
    registerTool(t) { tools.set(t.name, t); },
    registerCommand(n, c) { commands.set(n, c); },
    async sendUserMessage(text) { userMessages.push(text); },
    async sendMessage(msg) { userMessages.push(msg.content); },
    getSessionName: () => sessionName,
    logger: { debug() {} },
  };
  return { pi, handlers, tools, commands, userMessages };
}

export function fakeCtx({ sessionId, cwd = "/tmp/demo-repo" }) {
  const timers = new Set();
  const notices = [];
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (text, level) => notices.push({ text, level }) },
    setTimeout(fn, ms) { const t = setTimeout(fn, ms); t.unref(); timers.add(t); return t; },
    setInterval(fn, ms) { const t = setInterval(fn, ms); t.unref(); timers.add(t); return t; },
  };
  const dispose = () => { for (const t of timers) { clearTimeout(t); clearInterval(t); } };
  return { ctx, notices, dispose };
}

export async function bootExtension({ sessionId, cwd, sessionName, timeout = 3000 }) {
  const mod = await import("../omp-mail.ts");
  const { pi, handlers, tools, commands, userMessages } = fakePi({ sessionName });
  mod.default(pi);
  const { ctx, notices, dispose } = fakeCtx({ sessionId, cwd });
  await handlers.get("session_start")({}, ctx);
  const mail = commands.get("mail");
  const run = async (args) => { await mail.handler(args, ctx); return notices.at(-1)?.text ?? ""; };
  // Registered once whoami reports a real slug.
  await waitFor(async () => !(await run("whoami")).includes("(pending)"), { timeout });
  const shutdown = () => { handlers.get("session_shutdown")?.(); dispose(); };
  return { pi, ctx, notices, userMessages, tools, handlers, run, shutdown };
}
