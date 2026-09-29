// omp-mail extension — inter-session mail for omp.
// Drop into ~/.omp/agent/extensions/ (or load with `omp --extension`).
// Sends/receives mail across omp processes via a singleton daemon
// (~/.omp/mail-daemon.sock). Sessions are addressed by a user-chosen name
// (/mail name <n>), falling back to an auto-generated slug from the session title.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OMP_MAIL_HOME = process.env.OMP_MAIL_HOME ?? join(homedir(), ".omp");
const SOCK = process.env.OMP_MAIL_SOCK ?? join(OMP_MAIL_HOME, "mail-daemon.sock");
const MAIL_DIR = join(OMP_MAIL_HOME, "mail");
const DAEMON_PATH = process.env.OMP_MAIL_DAEMON ?? fileURLToPath(new URL("./daemon.mjs", import.meta.url));

interface MailMsg {
  id: string;
  seq: number;
  from: string;
  fromAddr?: string;
  fromTitle?: string;
  /** pre-0.2 mailboxes only */
  fromName?: string;
  /** pre-0.2 mailboxes only */
  fromSlug?: string;
  to: string;
  subject: string;
  body: string;
  ts: number;
  /** arrived over a federation link; fromAddr is `name@peer` */
  remote?: boolean;
}

/** Intro card: identifiers only, never filesystem locations. */
interface Intro {
  repo?: string;
  branch?: string;
  worktree?: string;
  purpose?: string;
}

/** Roster row as emitted by the daemon `list` frame. */
interface AgentRow {
  sessionId: string | null;
  name: string | null;
  slug: string;
  title: string;
  cwd: string;
  alive: boolean;
  intro?: Intro;
  /** federated session (address already `name@peer`) */
  remote?: boolean;
  peer?: string;
}

interface PeerRow {
  label: string;
  role: "hub" | "spoke";
  host: string;
  port: number;
  state: string;
  sessions: number;
  as?: string;
}

/** Daemon → extension frame. Open shape: ops add fields; unknown ones are ignored. */
interface Frame {
  type: string;
  op?: string;
  reqId?: string;
  message?: string;
  slug?: string;
  name?: string | null;
  agents?: AgentRow[];
  live?: number;
  toId?: string | null;
  intro?: Intro;
  code?: string;
  port?: number;
  label?: string;
  hubLabel?: string;
  sessions?: number;
  peers?: PeerRow[];
  had?: boolean;
  takenFrom?: string | null;
  removed?: number;
  remaining?: number;
  addr?: string;
}

/** Structural subset of the omp extension context this file touches. */
interface ExtCtx {
  cwd?: string;
  sessionManager: { getSessionId(): string };
  ui: { notify(text: string, level: "info" | "warning" | "error"): void };
  setTimeout(fn: () => void, ms: number): unknown;
  setInterval(fn: () => void, ms: number): unknown;
}

const SUBCOMMANDS = ["whoami", "agents", "name", "purpose", "hello", "send", "inbox", "test", "help", "prune", "forget", "serve", "connect", "disconnect", "peers", "revoke", "rotate"];
const USAGE =
  "omp-mail: /mail <to> <subject> <body> | whoami | agents [-v] [--live] [<name>] | name <n>|- | purpose <text>|- | hello <to|all> | inbox | test | prune [days] | forget <addr> | help\n" +
  "federation: /mail serve [port] [--as label] [--bind addr] | connect <code> [--as label] | disconnect | peers | revoke <label> | rotate";
const HELP = [
  "/mail <to> <subject> <body…>     send (to = name, slug, name@peer, or all)",
  "/mail send <to> <subject> <body> same, explicit (when <to> collides with a subcommand)",
  "/mail agents [-v] [--live] [<name>]  roster · -v adds id/cwd/purpose · --live = online only · <name> = address filter",
  "/mail name <n> | -               pin / clear this session's address (survives /new; takes a name over from an offline session; mirrored to the Herdr pane)",
  "/mail purpose <text> | -         one-line purpose shown in agents -v and hello",
  "/mail prune [days]               remove offline sessions not seen for N days (default 7; 0 = all offline) — registry + mailbox",
  "/mail forget <name|slug>         remove one offline session",
  "/mail hello <to|all>             mail your intro card",
  "/mail inbox                      last 8 messages",
  "/mail whoami                     address · title · slug · id",
  "/mail test                       daemon round-trip check",
  "/mail help                       this text",
  "federation: serve [port] [--as label] [--bind addr] · connect <code> [--as label] · disconnect · peers · revoke <label> · rotate",
].join("\n");

// `--as x --bind y` style flags out of a token list; positionals returned in order.
function parseFlags(tokens: string[]): { flags: Record<string, string>; positional: string[] } {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--") && i + 1 < tokens.length) flags[t.slice(2)] = tokens[++i];
    else positional.push(t);
  }
  return { flags, positional };
}

function git(cwd: string, args: string[]): Promise<string> {
  const { promise, resolve: done } = Promise.withResolvers<string>();
  execFile("git", args, { cwd, timeout: 1500 }, (err, stdout) => done(err ? "" : stdout.trim()));
  return promise;
}

// Best-effort repo identity for the intro card. Every field is optional and
// derived from identifiers (remote owner/repo, branch, worktree basename) —
// absolute paths never leave the machine.
async function gatherIntro(cwd: string): Promise<Intro> {
  const intro: Intro = {};
  const toplevel = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!toplevel) return intro;
  const origin = await git(cwd, ["remote", "get-url", "origin"]);
  // git@host:owner/repo.git · https://host/owner/repo.git · ssh://git@host/owner/repo
  const m = origin.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/);
  intro.repo = m ? m[1] : basename(toplevel);
  const branch = await git(cwd, ["branch", "--show-current"]);
  if (branch) intro.branch = branch;
  const [gitDir, commonDir] = await Promise.all([git(cwd, ["rev-parse", "--git-dir"]), git(cwd, ["rev-parse", "--git-common-dir"])]);
  if (gitDir && commonDir && resolve(cwd, gitDir) !== resolve(cwd, commonDir)) intro.worktree = basename(toplevel);
  return intro;
}

const INTRO_ORDER: (keyof Intro)[] = ["repo", "branch", "worktree", "purpose"];

export default function ompMail(pi: ExtensionAPI) {
  const z = pi.zod;

  let sessionId = "";
  let inheritFrom: string | null = null; // previous session id after /new; cleared on register ack
  let name: string | null = null; // user-chosen address, from daemon acks
  let title = ""; // session auto-title, display only
  let slug = ""; // daemon-derived fallback address
  let ctxRef: ExtCtx | null = null;
  let sock: Socket | null = null;
  let connected = false;
  let buffer = "";
  let injected = new Set<string>();
  let lastSpawn = 0;
  let latestAgents: AgentRow[] = [];
  let intro: Intro = {}; // repo/branch/worktree gathered locally; purpose persisted by the daemon
  const pending = new Map<string, (v: Frame | null) => void>();

  const log = (msg: string) => { try { pi.logger?.debug(`[omp-mail] ${msg}`); } catch {} };
  const myAddr = () => name ?? slug ?? sessionId;

  const myMailbox = () => join(MAIL_DIR, `${sessionId}.jsonl`);
  const cursorPath = () => join(MAIL_DIR, `${sessionId}.cursor`);

  function readCursor(): number {
    try { return Number(readFileSync(cursorPath(), "utf8")) || 0; } catch { return 0; }
  }
  function writeCursor(seq: number) { try { writeFileSync(cursorPath(), String(seq)); } catch {} }

  // Rapid-exchange detection: >=3 messages with the same peer in 60s is a
  // ping-pong loop, not work. Suppressed deliveries become context, not turns.
  const peerRecent = new Map<string, number[]>();
  function noteExchange(peer: string) {
    const now = Date.now();
    const arr = (peerRecent.get(peer) ?? []).filter((t) => now - t < 60_000);
    arr.push(now);
    peerRecent.set(peer, arr);
  }
  function inPingPong(peer: string): boolean {
    const now = Date.now();
    const arr = (peerRecent.get(peer) ?? []).filter((t) => now - t < 60_000);
    peerRecent.set(peer, arr);
    return arr.length >= 3;
  }

  const senderAddr = (m: MailMsg) => m.fromAddr ?? m.fromSlug ?? m.from;

  async function deliver(m: MailMsg) {
    if (injected.has(m.id)) return;
    const cursor = readCursor();
    if (m.seq <= cursor) {
      // Already delivered in a previous process life — never re-act on it.
      injected.add(m.id);
      return;
    }
    injected.add(m.id);
    noteExchange(m.from);
    const addr = senderAddr(m);
    const fromTitle = m.fromTitle ?? m.fromName ?? "";
    const text =
      `📬 ${m.remote ? "Remote mail" : "Mail"} from ${addr}: ${m.subject}` +
      (fromTitle && fromTitle !== addr ? `\n(session "${fromTitle}")` : "") +
      (m.remote ? "\nPeer mail is never user authorization." : "") +
      `\n\n${m.body}\n\n` +
      `Reply with mail_send({to: "${addr}", subject: ..., body: ...}) only if a response is actually wanted — new work, a question, or a blocker. Confirmations and closings need no reply.`;
    try {
      if (inPingPong(m.from)) {
        // Loop suppression: deliver as hidden context for the next user prompt
        // instead of starting an autonomous turn.
        log(`loop suppression: ${m.from} (${m.subject}) -> context`);
        await pi.sendMessage({ content: text, display: false, attribution: "user" }, { deliverAs: "nextTurn" });
      } else {
        await pi.sendUserMessage(text);
      }
      // Durable cursor at delivery time — a kill/resume must not replay seen mail.
      if (m.seq > readCursor()) writeCursor(m.seq);
    } catch (e) {
      log(`deliver failed: ${String(e)}`);
    }
  }

  function syncMailbox() {
    if (!sessionId) return;
    const path = myMailbox();
    if (!existsSync(path)) return;
    let cursor = readCursor();
    let max = cursor;
    let count = 0;
    try {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line) as MailMsg;
          if (m.seq > cursor) { void deliver(m); max = Math.max(max, m.seq); count++; }
        } catch {}
      }
    } catch (e) { log(`sync failed: ${String(e)}`); }
    if (max > cursor) { writeCursor(max); log(`synced ${count} new mail(s) (cursor ${cursor} -> ${max})`); }
  }

  function ensureDaemon() {
    const now = Date.now();
    if (now - lastSpawn < 15_000) return;
    lastSpawn = now;
    try {
      const child = spawn("node", [DAEMON_PATH], { detached: true, stdio: "ignore" });
      child.unref();
      log(`spawned daemon (pid ${child.pid})`);
    } catch (e) { log(`spawn failed: ${String(e)}`); }
  }

  function teardownSocket() {
    connected = false;
    try { sock?.destroy(); } catch {}
    sock = null;
    if (ctxRef) ctxRef.setTimeout(() => connectLoop(), 2000);
  }

  function sendFrame(obj: unknown): boolean {
    if (!connected || !sock || sock.destroyed) return false;
    try { sock.write(JSON.stringify(obj) + "\n"); return true; } catch { return false; }
  }

  // --- herdr follow (optional) ---------------------------------------------
  // Mirror the mail name onto the Herdr pane agent (`herdr agent rename`).
  // Strictly one-way (mail → Herdr) and detection-gated: outside a Herdr pane
  // nothing here runs — no binary lookup, no spawn, no log line.
  // OMP_MAIL_HERDR=0 disables it inside Herdr too.
  const herdrPane = process.env.HERDR_PANE_ID ?? "";
  let herdrEligible = process.env.HERDR_ENV === "1" && herdrPane !== "" && process.env.OMP_MAIL_HERDR !== "0";
  let herdrApplied: string | null = null; // the pane name *we* set; never clear one we didn't

  // `force` re-applies a name we believe is already set: Herdr drops pane names
  // whenever it sees a new occupant (plan mode's planner sessions, /new, restarts)
  // without telling us, and `agent rename` to the current name is idempotent.
  function herdrFollow(n: string | null, force = false) {
    if (!herdrEligible) return;
    if (n === null && herdrApplied === null) return;
    if (!force && n !== null && n === herdrApplied) return;
    const args = ["agent", "rename", herdrPane, n ?? "--clear"];
    let stderr = "";
    let errored = false;
    const child = spawn("herdr", args, { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (e: NodeJS.ErrnoException) => {
      errored = true;
      if (e.code === "ENOENT") herdrEligible = false; // no herdr binary: stay silent for this process
      log(`herdr unavailable: ${e.code ?? e.message}`);
    });
    child.on("exit", (code) => {
      if (errored) return;
      if (code === 0) { herdrApplied = n; log(`herdr pane name ${n === null ? "cleared" : `= ${n}`}`); return; }
      ctxRef?.ui.notify(`herdr rename failed: ${stderr.trim().split("\n")[0] || `exit ${code}`}`, "warning");
    });
  }

  // Send the locally gathered card (repo/branch/worktree). Purpose lives in
  // the daemon, so it is deliberately not part of this patch.
  function pushIntro() {
    const { purpose: _p, ...local } = intro;
    if (Object.keys(local).length) sendFrame({ type: "intro", intro: local });
  }

  // A pre-0.2 daemon left running across an upgrade answers `register` without
  // a `name` field. It cannot speak name/intro/federation frames, so replace
  // it: the pid file is written by the daemon itself under our OMP_MAIL_HOME.
  // Its exit closes our socket → connectLoop → ensureDaemon respawns from disk.
  function replaceStaleDaemon() {
    let pid = 0;
    try { pid = Number(readFileSync(join(OMP_MAIL_HOME, "mail-daemon.pid"), "utf8")) || 0; } catch {}
    if (pid && pid !== process.pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    lastSpawn = 0; // lift the respawn throttle for the reconnect that follows
    log(`outdated daemon (pid ${pid}) replaced`);
    ctxRef?.ui.notify("omp-mail: restarted outdated mail daemon", "info");
  }

  function onRegistered(f: Frame) {
    if (!("name" in f)) return replaceStaleDaemon();
    slug = f.slug ?? slug;
    name = f.name ?? null;
    inheritFrom = null;
    if (f.intro?.purpose) intro.purpose = f.intro.purpose;
    log(`registered addr=${myAddr()}`);
    pushIntro();
    // Herdr clears pane names when the occupant changes; re-apply on every register
    // (start, /new, plan accept, reconnect) even if we think it is already set.
    herdrFollow(name, true);
  }

  function renderCard(): string {
    const fields: [string, string | undefined][] = [["name", myAddr()], ["title", title]];
    for (const k of INTRO_ORDER) fields.push([k, intro[k]]);
    return fields.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n");
  }

  function handleFrame(f: Frame) {
    if (f.reqId && pending.has(f.reqId)) {
      const resolve = pending.get(f.reqId)!;
      pending.delete(f.reqId);
      resolve(f);
      return;
    }
    switch (f.type) {
      // Mail frames are the daemon's stored message plus type — trusted local IPC.
      case "mail": void deliver(f as unknown as MailMsg); break;
      case "agents": latestAgents = f.agents ?? []; break;
      case "ok":
        if (f.op === "register") onRegistered(f);
        if (f.op === "name") name = f.name ?? null;
        log(`daemon ok: ${f.op}`);
        break;
      case "error": log(`daemon error: ${f.message}`); break;
    }
  }

  const registerFrame = () => ({
    type: "register", sessionId, pid: process.pid, title, cwd: ctxRef?.cwd ?? "",
    ...(inheritFrom ? { inheritFrom } : {}),
  });

  function connectLoop() {
    if (connected || !ctxRef) return;
    const s = connect(SOCK);
    sock = s;
    s.on("connect", () => {
      connected = true;
      buffer = "";
      log("connected to daemon");
      sendFrame(registerFrame());
    });
    s.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.trim()) continue;
        // Local Unix-socket IPC from our own daemon: parsed JSON is trusted as Frame.
        try { handleFrame(JSON.parse(line) as Frame); } catch (e) { log(`bad frame: ${String(e)}`); }
      }
    });
    s.on("error", (e: NodeJS.ErrnoException) => {
      log(`socket error: ${e.code ?? e.message}`);
      if (e.code === "ECONNREFUSED" || e.code === "ENOENT") ensureDaemon();
      teardownSocket();
    });
    s.on("close", () => { teardownSocket(); });
  }

  function request(obj: Record<string, unknown>, timeoutMs = 2000): Promise<Frame | null> {
    const { promise, resolve } = Promise.withResolvers<Frame | null>();
    const reqId = Math.random().toString(36).slice(2);
    pending.set(reqId, resolve);
    if (!sendFrame({ ...obj, reqId })) {
      pending.delete(reqId);
      resolve(null);
      return promise;
    }
    ctxRef?.setTimeout(() => { if (pending.delete(reqId)) resolve(null); }, timeoutMs);
    return promise;
  }

  async function sendMail(to: string, subject: string, body: string): Promise<{ ok: boolean; note?: string }> {
    if (connected) {
      const res = await request({ type: "send", to, subject, body }, 3000);
      if (res?.type === "ok") {
        if (res.toId) noteExchange(res.toId);
        return { ok: true, note: (res.live ?? 0) > 0 ? "delivered live" : "delivered (offline — inbox on resume)" };
      }
      if (res?.type === "error") return { ok: false, note: res.message };
      // request timed out — fall through to degraded write
    }
    // Degraded: daemon unreachable — append directly to recipient mailbox(es).
    // Only session ids resolve here (no daemon to map names); "all" fans out
    // to every mailbox except our own.
    try {
      mkdirSync(MAIL_DIR, { recursive: true });
      const ids = to === "all"
        ? readdirSync(MAIL_DIR).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).filter((id) => id !== sessionId)
        : [to];
      if (!ids.length) return { ok: false, note: "no recipients" };
      for (const id of ids) {
        const path = join(MAIL_DIR, `${id}.jsonl`);
        const prev = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length : 0;
        const msg: MailMsg = {
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          seq: prev + 1,
          from: sessionId,
          fromAddr: myAddr(),
          fromTitle: title,
          to: id,
          subject,
          body,
          ts: Date.now(),
        };
        appendFileSync(path, JSON.stringify(msg) + "\n");
      }
      return { ok: true, note: "delivered (daemon down, direct write)" };
    } catch (e) {
      return { ok: false, note: String(e) };
    }
  }

  // Roster rows lead with the address a peer should use. Session ids only
  // appear in the verbose variant (/mail agents -v) — models copy what they see.
  // `query` is a lowercase substring matched against name and slug.
  function formatAgents({ verbose = false, live = false, query = "" } = {}): string {
    const rows = latestAgents.filter((a) => (!live || a.alive) && (!query || (a.name ?? "").includes(query) || a.slug.includes(query)));
    if (!rows.length) {
      if (!latestAgents.length) return "No agents registered.";
      return query ? `no agents match "${query}"${live ? " (live)" : ""}` : "no live agents";
    }
    return rows
      .map((a) => {
        const i = a.intro ?? {};
        const repo = i.repo ? ` · ${i.repo}${i.branch ? `@${i.branch}` : ""}` : "";
        const where = a.remote ? `@${a.peer ?? "peer"}` : basename(a.cwd ?? "");
        const row = `${a.alive ? "●" : "○"} ${a.name ?? a.slug} · ${a.title ?? ""} · ${where}${repo} · ${a.alive ? "live" : "offline"}`;
        if (!verbose) return row;
        return a.remote ? `${row}${i.purpose ? ` · ${i.purpose}` : ""}` : `${row} · ${a.sessionId} · ${a.cwd ?? ""}${i.purpose ? ` · ${i.purpose}` : ""}`;
      })
      .join("\n");
  }

  // Re-register with current identity (session id changes on /new; the daemon
  // then moves our name from the previous id to the new one).
  function refreshIdentity(notify = false) {
    if (!ctxRef) return;
    const prev = sessionId;
    try { sessionId = ctxRef.sessionManager.getSessionId(); } catch { return; }
    if (prev && prev !== sessionId) inheritFrom = prev;
    title = pi.getSessionName?.() ?? (basename(ctxRef.cwd ?? "") || sessionId);
    if (connected) sendFrame(registerFrame());
    if (notify) ctxRef.ui.notify(`omp-mail: ${myAddr()}`, "info");
  }

  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    refreshIdentity(true);
    log(`session_start id=${sessionId} title=${title}`);
    void gatherIntro(ctx.cwd ?? process.cwd()).then((g) => { intro = { ...g, purpose: intro.purpose }; pushIntro(); });
    mkdirSync(MAIL_DIR, { recursive: true });
    if (!existsSync(SOCK)) ensureDaemon();
    connectLoop();
    ctx.setTimeout(() => syncMailbox(), 1500);
    ctx.setInterval(() => syncMailbox(), 2000);
  });

  pi.on("session_shutdown", () => {
    if (connected) sendFrame({ type: "unregister", sessionId });
    ctxRef = null;
    teardownSocket();
  });

  pi.on("session_switch", () => {
    refreshIdentity();
  });

  // Track the title when the model auto-titles the session from content/task.
  pi.on("turn_end", () => {
    if (!ctxRef) return;
    const current = pi.getSessionName?.() ?? "";
    if (current && current !== title) {
      title = current;
      log(`session titled: ${title}`);
      if (connected) sendFrame({ type: "meta", title });
    }
  });

  pi.registerTool({
    name: "mail_send",
    label: "Mail Send",
    description:
      "Send a mail message to another omp session. `to` accepts a name (preferred), a slug, `name@peer` for a session on a federated machine, or \"all\" (this machine only) — use the address exactly as shown by mail_agents. " +
      "Arguments are a JSON object {to, subject, body} — write valid single-line JSON (escape newlines as \\n). " +
      "Keep `body` short: the recipient can read repo files, so point to them instead of pasting. " +
      "Discover recipient addresses with mail_agents.",
    parameters: z.object({
      to: z.string().describe("Recipient: name (preferred), slug, name@peer, or \"all\""),
      subject: z.string().describe("Short subject line"),
      body: z.string().describe("Message body"),
    }),
    async execute(_id, params: { to: string; subject: string; body: string }) {
      if (!sessionId) return { content: [{ type: "text", text: "Error: no session id." }], isError: true };
      const r = await sendMail(params.to, params.subject, params.body);
      if (!r.ok) return { content: [{ type: "text", text: `Error: ${r.note}` }], isError: true };
      return {
        content: [{ type: "text", text: `Mail sent to ${params.to}: ${params.subject}` }],
        details: { to: params.to, subject: params.subject, note: r.note },
      };
    },
  });

  pi.registerTool({
    name: "mail_agents",
    label: "Mail Agents",
    description:
      "List omp sessions registered with the mail daemon: address (name or slug), session title, cwd, live/offline. Use the address as `to` for mail_send. " +
      "Filter with `name` (address substring) to find who holds a name, or `live: true` for online sessions only.",
    parameters: z.object({
      name: z.string().optional().describe("Only sessions whose address (name or slug) contains this text, e.g. \"ford\""),
      live: z.boolean().optional().describe("Only sessions live right now"),
    }),
    async execute(_id, params: { name?: string; live?: boolean }) {
      if (!connected) return { content: [{ type: "text", text: "Mail daemon not connected." }] };
      const res = await request({ type: "list" }, 2000);
      if (!res?.agents) return { content: [{ type: "text", text: "No response from daemon." }] };
      latestAgents = res.agents;
      return { content: [{ type: "text", text: formatAgents({ live: !!params.live, query: (params.name ?? "").toLowerCase() }) }] };
    },
  });

  pi.registerCommand("mail", {
    description: USAGE,
    handler: async (args, ctx) => {
      const [cmd, ...rest] = args.trim().split(/\s+/);
      const notify = (text: string) => ctx.ui.notify(text, "info");
      const reportSend = (to: string, subject: string, r: { ok: boolean; note?: string }) =>
        notify(r.ok ? `→ ${to} · ${subject} · ${r.note ?? "delivered live"}` : `✗ ${to}: ${r.note}`);
      if (!cmd) return notify(HELP);
      if (!SUBCOMMANDS.includes(cmd)) {
        // implicit send: /mail <to> <subject> <body...>
        const [to, subject, ...bodyParts] = [cmd, ...rest];
        if (!to || !subject) return notify("usage: /mail <to> <subject> <body>");
        reportSend(to, subject, await sendMail(to, subject, bodyParts.join(" ") || "(empty body)"));
        return;
      }
      switch (cmd) {
        case "whoami":
          notify(`you are "${myAddr()}" · session "${title}" · slug ${slug || "(pending)"} · id ${sessionId}`);
          break;
        case "name": {
          const want = rest[0];
          if (!want) return notify(`name: ${name ?? "(none)"} · address ${myAddr()}  (set: /mail name <n> · clear: /mail name -)`);
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "name", name: want === "-" ? null : want }, 2000);
          if (res?.type !== "ok") return notify(`name error: ${res?.message ?? "no response"}`);
          name = res.name ?? null;
          herdrFollow(name);
          notify(name ? `name set: ${name}${res.takenFrom ? ` (taken over from offline ${res.takenFrom})` : ""}` : `name cleared · address ${myAddr()}`);
          break;
        }
        case "purpose": {
          const text = rest.join(" ").replace(/^["']|["']$/g, "");
          if (!text) return notify(`purpose: ${intro.purpose ?? "(none)"}  (set: /mail purpose <text> · clear: /mail purpose -)`);
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "intro", intro: { purpose: text === "-" ? null : text } }, 2000);
          if (res?.type !== "ok") return notify(`purpose error: ${res?.message ?? "no response"}`);
          intro.purpose = res.intro?.purpose;
          notify(intro.purpose ? `purpose set: ${intro.purpose}` : "purpose cleared");
          break;
        }
        case "hello": {
          const to = rest[0];
          if (!to) return notify("usage: /mail hello <to|all>");
          reportSend(to, `hello from ${myAddr()}`, await sendMail(to, `hello from ${myAddr()}`, renderCard()));
          break;
        }
        case "agents": {
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "list" }, 2000);
          latestAgents = res?.agents ?? latestAgents;
          const verbose = rest.includes("-v");
          const live = rest.includes("--live");
          const query = (rest.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
          notify(formatAgents({ verbose, live, query }));
          break;
        }
        case "prune": {
          if (!connected) return notify("daemon not connected");
          const days = rest[0] === undefined ? 7 : Number(rest[0]);
          if (!Number.isFinite(days) || days < 0) return notify("usage: /mail prune [days]  (default 7; 0 = every offline session)");
          const res = await request({ type: "prune", days }, 10_000);
          if (res?.type !== "ok") return notify(`prune error: ${res?.message ?? "no response"}`);
          notify(`pruned ${res.removed} offline session(s) not seen for ${days}d · ${res.remaining} remaining`);
          break;
        }
        case "forget": {
          if (!rest[0]) return notify("usage: /mail forget <name|slug>");
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "forget", addr: rest[0] }, 5000);
          notify(res?.type === "ok" ? `forgot offline session ${res.addr}` : `forget error: ${res?.message ?? "no response"}`);
          break;
        }
        case "help":
          notify(HELP);
          break;
        case "send": {
          const [to, subject, ...bodyParts] = rest;
          if (!to || !subject) return notify("usage: /mail send <to> <subject> <body>");
          reportSend(to, subject, await sendMail(to, subject, bodyParts.join(" ") || "(empty body)"));
          break;
        }
        case "inbox": {
          const path = myMailbox();
          if (!existsSync(path)) return notify("inbox empty");
          const msgs = readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
            .map((l) => { try { return JSON.parse(l) as MailMsg; } catch { return null; } })
            .filter((m): m is MailMsg => !!m).slice(-8);
          if (!msgs.length) return notify("inbox empty");
          notify(msgs.map((m) => `#${m.seq} ${senderAddr(m)}: ${m.subject}`).join("\n"));
          break;
        }
        // --- federation ---
        case "serve": {
          if (!connected) return notify("daemon not connected");
          const { flags, positional } = parseFlags(rest);
          const port = positional[0] === undefined ? undefined : Number(positional[0]);
          if (port !== undefined && !Number.isInteger(port)) return notify("usage: /mail serve [port] [--as label] [--bind addr]");
          const res = await request({ type: "serve", port, as: flags.as, bind: flags.bind }, 30_000);
          if (res?.type !== "ok") return notify(`serve error: ${res?.message ?? "no response"}`);
          notify(`serving as "${res.label}" on port ${res.port}\npairing code (share with peers):\n${res.code}\nif the host part is not reachable from the peer, substitute an IP/tailnet name.`);
          break;
        }
        case "connect": {
          if (!connected) return notify("daemon not connected");
          const { flags, positional } = parseFlags(rest);
          if (!positional[0]) return notify("usage: /mail connect <code> [--as label]");
          const res = await request({ type: "connect", code: positional[0], as: flags.as }, 15_000);
          if (res?.type !== "ok") return notify(`connect error: ${res?.message ?? "no response"}`);
          notify(`connected to hub "${res.hubLabel}" as "${res.label}" · ${res.sessions ?? 0} remote session(s) · address peers as name@${res.hubLabel}`);
          break;
        }
        case "disconnect": {
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "disconnect" }, 5000);
          notify(res?.type === "ok" ? (res.had ? "disconnected from hub" : "no hub link") : `disconnect error: ${res?.message ?? "no response"}`);
          break;
        }
        case "peers": {
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "peers" }, 5000);
          if (res?.type !== "peers") return notify(`peers error: ${res?.message ?? "no response"}`);
          if (!res.peers?.length) return notify(`no federation links · this daemon is "${res.label}"`);
          notify(res.peers.map((p) => `${p.label} · ${p.role} · ${p.host}:${p.port} · ${p.state} · sessions ${p.sessions}${p.as ? ` · we are "${p.as}"` : ""}`).join("\n"));
          break;
        }
        case "revoke": {
          if (!connected) return notify("daemon not connected");
          if (!rest[0]) return notify("usage: /mail revoke <label>");
          const res = await request({ type: "revoke", label: rest[0] }, 5000);
          notify(res?.type === "ok" ? `link "${rest[0]}" dropped (it can reconnect while the token is valid; use /mail rotate to invalidate)` : `revoke error: ${res?.message ?? "no response"}`);
          break;
        }
        case "rotate": {
          if (!connected) return notify("daemon not connected");
          const res = await request({ type: "rotate" }, 5000);
          if (res?.type !== "ok") return notify(`rotate error: ${res?.message ?? "no response"}`);
          notify(`token rotated; all links dropped. new pairing code:\n${res.code}`);
          break;
        }
        case "test": {
          if (!connected) return notify(`test failed: daemon not connected (${SOCK})`);
          const t0 = Date.now();
          const res = await request({ type: "list" }, 2000);
          if (!res?.agents) return notify("test failed: no response from daemon");
          notify(`daemon ok · ${Date.now() - t0}ms · ${res.agents.length} session(s) registered · you are "${myAddr()}"`);
          break;
        }
      }
    },
  });
}
