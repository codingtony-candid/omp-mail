#!/usr/bin/env node
// omp-mail daemon — singleton inter-session mailbox for omp.
// Newline-delimited JSON over Unix socket ~/.omp/mail-daemon.sock
// Frames: register(inheritFrom?) | meta | name | intro | send | list | inbox | unregister | prune | forget
//         serve | connect | disconnect | peers | revoke | rotate   (federation)
import { createServer, connect as netConnect } from "node:net";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createFederation, splitAddr } from "./federation.mjs";

const OMP_MAIL_HOME = process.env.OMP_MAIL_HOME ?? join(homedir(), ".omp");
const SOCK = process.env.OMP_MAIL_SOCK ?? join(OMP_MAIL_HOME, "mail-daemon.sock");
const MAIL_DIR = join(OMP_MAIL_HOME, "mail");
const REGISTRY = join(MAIL_DIR, "agents.json");
const LOG_PATH = join(OMP_MAIL_HOME, "mail-daemon.log");
const PID_PATH = join(OMP_MAIL_HOME, "mail-daemon.pid");

mkdirSync(MAIL_DIR, { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try { appendFileSync(LOG_PATH, line + "\n"); } catch {}
  console.log(line);
}

let registry = {};
try { registry = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, "utf8")) : {}; } catch { registry = {}; }
// Atomic: readers (other daemons at boot, tooling, tests) never see a torn file.
const saveRegistry = () => {
  try { writeFileSync(REGISTRY + ".tmp", JSON.stringify(registry, null, 2)); renameSync(REGISTRY + ".tmp", REGISTRY); } catch {}
};

// Migrate pre-0.2 entries: {name: <session title>, aliases: [...]} becomes
// {name: <user-chosen name | null>, title: <session title>}.
{
  let migrated = false;
  for (const [id, e] of Object.entries(registry)) {
    if (Array.isArray(e.aliases) || e.title === undefined) {
      e.title = e.title ?? e.name ?? id;
      e.name = e.aliases?.[0] ?? null;
      delete e.aliases;
      migrated = true;
    }
  }
  if (migrated) saveRegistry();
}

const clients = new Map(); // sessionId -> socket

// --- naming ---------------------------------------------------------------
// User-chosen names share Herdr's agent-name grammar so they mirror 1:1.
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

const slugify = (s) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48);

function uniqueSlug(want, forId) {
  const base = slugify(want) || "session";
  let slug = base;
  let n = 2;
  const taken = new Set();
  for (const [id, a] of Object.entries(registry)) {
    if (id === forId) continue;
    if (a.slug) taken.add(a.slug);
    if (a.name) taken.add(a.name);
  }
  while (taken.has(slug)) slug = `${base}-${n++}`;
  return slug;
}

// Precedence: name → slug → exact session id → unique id prefix (≥6 chars).
// "all" is every registered session except the sender.
function resolveTarget(to, senderId) {
  if (typeof to !== "string" || !to) return null;
  if (to === "all") return Object.keys(registry).filter((id) => id !== senderId);
  const entries = Object.entries(registry);
  for (const [id, a] of entries) if (a.name === to) return [id];
  for (const [id, a] of entries) if (a.slug === to) return [id];
  if (registry[to]) return [to];
  if (to.length >= 6) {
    const ids = Object.keys(registry).filter((id) => id.startsWith(to));
    if (ids.length === 1) return ids;
  }
  return null;
}

const addrOf = (a) => a?.name ?? a?.slug;

// Intro card: short self-description a session shares with peers. Only these
// keys travel, each a string (or null to clear) capped at 200 chars — never
// absolute paths (the extension sends repo identifiers, not locations).
const INTRO_KEYS = ["repo", "branch", "worktree", "purpose"];
function mergeIntro(prev, patch) {
  const out = { ...(prev ?? {}) };
  if (!patch || typeof patch !== "object") return out;
  for (const k of INTRO_KEYS) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (v === null || v === "") delete out[k];
    else if (typeof v === "string") out[k] = v.slice(0, 200);
  }
  return out;
}

// --- mailboxes ------------------------------------------------------------
const mailboxPath = (id) => join(MAIL_DIR, `${id}.jsonl`);
const readMailbox = (id) => {
  if (!existsSync(mailboxPath(id))) return [];
  return readFileSync(mailboxPath(id), "utf8")
    .trim().split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
};
const lastSeq = (id) => { const m = readMailbox(id); return m.length ? m[m.length - 1].seq : 0; };
const appendMail = (id, msg) => appendFileSync(mailboxPath(id), JSON.stringify(msg) + "\n");
const sendTo = (socket, obj) => { try { if (socket && !socket.destroyed) socket.write(JSON.stringify(obj) + "\n"); } catch {} };
// Drop a session for good: registry row, mailbox, and the extension's cursor file.
function removeSession(id) {
  delete registry[id];
  for (const p of [mailboxPath(id), join(MAIL_DIR, `${id}.cursor`)]) { try { unlinkSync(p); } catch {} }
}

// Append + live-push one message to each target mailbox. Shared by local
// sends and mail arriving from a federated peer.
function deliverTo(targets, base) {
  let live = 0;
  for (const t of targets) {
    const msg = { ...base, to: t, seq: lastSeq(t) + 1 };
    appendMail(t, msg);
    const sock = clients.get(t);
    if (sock) { sendTo(sock, { type: "mail", ...msg }); live++; }
    else log(`mail ${msg.id} -> ${t} (offline, stored seq=${msg.seq})`);
  }
  return live;
}

// --- federation -------------------------------------------------------------
const fed = createFederation({
  home: OMP_MAIL_HOME,
  log,
  // What peers may know about local sessions: address, title, intro. No cwd, no ids.
  localSessions: () => Object.values(registry)
    .filter((a) => a.alive)
    .map((a) => ({ addr: addrOf(a), title: a.title ?? "", intro: a.intro ?? {} })),
  // Mail arriving from a peer; `msg` is peer-supplied and re-shaped here.
  deliverLocal: (addr, msg) => {
    const targets = resolveTarget(addr, null);
    if (!targets?.length) return { ok: false, message: `unknown recipient: ${addr}` };
    const base = {
      id: typeof msg.id === "string" ? msg.id.slice(0, 64) : `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
      from: String(msg.from ?? "").slice(0, 128),
      fromAddr: String(msg.fromAddr ?? "?").slice(0, 96),
      fromTitle: String(msg.fromTitle ?? "").slice(0, 200),
      subject: String(msg.subject ?? "").slice(0, 500),
      body: String(msg.body ?? "").slice(0, 200_000),
      ts: Number(msg.ts) || Date.now(),
      remote: true,
    };
    const live = deliverTo(targets, base);
    log(`remote mail "${base.subject || "(no subject)"}" ${base.fromAddr} -> ${addr} (${targets.length} mailbox(es), ${live} live)`);
    return { ok: true, live };
  },
});

// Session ids arrive on the wire from any local client and become both an
// object key (registry[id]) and a filename component (mailboxPath). Never
// trust them un-sanitized: reject anything that could escape MAIL_DIR via a
// path separator, or that could pollute Object.prototype as a bare key.
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);
const isValidSessionId = (id) =>
  typeof id === "string" && SAFE_SESSION_ID.test(id) && !RESERVED_IDS.has(id);

// --- server ---------------------------------------------------------------
const server = createServer((socket) => {
  let sessionId = null;
  let buffer = "";
  socket.setEncoding("utf8");

  function handle(frame) {
    switch (frame?.type) {
      case "register": {
        const id = frame.sessionId;
        if (!isValidSessionId(id)) {
          log(`register rejected: unsafe sessionId ${JSON.stringify(frame.sessionId)}`);
          return sendTo(socket, { type: "error", op: "register", message: "invalid sessionId", reqId: frame.reqId });
        }
        if (sessionId && sessionId !== id) {
          // session switched on this socket: retire the old registration
          clients.delete(sessionId);
          if (registry[sessionId]) { registry[sessionId].alive = false; }
        }
        sessionId = id;
        const prev = clients.get(id);
        if (prev && prev !== socket) { try { prev.destroy(); } catch {} }
        clients.set(id, socket);
        const existing = registry[id] ?? {};
        const title = frame.title ?? existing.title ?? id;
        registry[id] = {
          name: existing.name ?? null,
          title,
          slug: existing.slug || uniqueSlug(title, id),
          cwd: frame.cwd ?? existing.cwd ?? "",
          pid: frame.pid ?? existing.pid ?? 0,
          lastSeen: Date.now(),
          alive: true,
          cursor: existing.cursor ?? 0,
          intro: existing.intro ?? {},
        };
        // /new in the same omp process: the previous session hands its name over.
        // Only when the new session has none — a resumed session keeps its own name.
        const from = frame.inheritFrom;
        if (isValidSessionId(from) && from !== id && registry[from]?.name && registry[id].name === null) {
          registry[id].name = registry[from].name;
          registry[from].name = null;
          log(`inherit name ${registry[id].name} ${from} -> ${id}`);
        }
        saveRegistry();
        log(`register ${id} addr=${addrOf(registry[id])} title=${JSON.stringify(title)} pid=${registry[id].pid}`);
        fed.rosterChanged();
        // Replay undelivered mail
        const msgs = readMailbox(id).filter((m) => m.seq > registry[id].cursor);
        for (const m of msgs) sendTo(socket, { type: "mail", ...m });
        const max = msgs.reduce((a, m) => Math.max(a, m.seq), 0);
        registry[id].cursor = max;
        saveRegistry();
        sendTo(socket, {
          type: "ok", op: "register", sessionId: id,
          slug: registry[id].slug, name: registry[id].name, intro: registry[id].intro, reqId: frame.reqId,
        });
        break;
      }
      case "unregister": {
        if (sessionId && registry[sessionId]) {
          registry[sessionId].alive = false;
          registry[sessionId].lastSeen = Date.now();
          saveRegistry();
          fed.rosterChanged();
        }
        break;
      }
      case "meta": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "meta", message: "not registered", reqId: frame.reqId });
        const a = registry[sessionId];
        if (!a) return sendTo(socket, { type: "error", op: "meta", message: "unknown session", reqId: frame.reqId });
        if (frame.title && frame.title !== a.title) {
          a.title = frame.title; // display title tracks the session title
          // slug is a stable address — never re-rolled on title changes
          saveRegistry();
          log(`meta ${sessionId} title=${JSON.stringify(a.title)} slug=${a.slug}`);
          fed.rosterChanged();
        }
        sendTo(socket, { type: "ok", op: "meta", sessionId, slug: a.slug, reqId: frame.reqId });
        break;
      }
      case "name": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "name", message: "not registered", reqId: frame.reqId });
        const a = registry[sessionId];
        if (!a) return sendTo(socket, { type: "error", op: "name", message: "unknown session", reqId: frame.reqId });
        const want = frame.name == null || frame.name === "" ? null : String(frame.name);
        let takenFrom = null;
        if (want !== null) {
          if (!NAME_RE.test(want)) {
            return sendTo(socket, { type: "error", op: "name", message: "name must match [a-z][a-z0-9_-]{0,31}", reqId: frame.reqId });
          }
          for (const [id, other] of Object.entries(registry)) {
            if (id === sessionId || (other.name !== want && other.slug !== want)) continue;
            if (other.alive) {
              return sendTo(socket, { type: "error", op: "name", message: `name taken by ${addrOf(other)}`, reqId: frame.reqId });
            }
            if (other.name === want) { other.name = null; takenFrom = other.slug; } // offline holder loses it; keeps its slug
            // offline slug collision: leave the slug; name precedence in resolveTarget routes `want` to us
          }
        }
        a.name = want;
        saveRegistry();
        log(`name ${sessionId} ${want === null ? "cleared" : `= ${want}`}${takenFrom ? ` (taken from offline ${takenFrom})` : ""}`);
        fed.rosterChanged();
        sendTo(socket, { type: "ok", op: "name", sessionId, name: want, takenFrom, reqId: frame.reqId });
        break;
      }
      case "intro": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "intro", message: "not registered", reqId: frame.reqId });
        const a = registry[sessionId];
        if (!a) return sendTo(socket, { type: "error", op: "intro", message: "unknown session", reqId: frame.reqId });
        a.intro = mergeIntro(a.intro, frame.intro);
        saveRegistry();
        log(`intro ${sessionId} ${JSON.stringify(a.intro)}`);
        fed.rosterChanged();
        sendTo(socket, { type: "ok", op: "intro", sessionId, intro: a.intro, reqId: frame.reqId });
        break;
      }
      case "send": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "send", message: "not registered", reqId: frame.reqId });
        const me = registry[sessionId];
        const base = {
          id: `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
          from: sessionId,
          fromAddr: addrOf(me) ?? sessionId,
          fromTitle: me?.title ?? "",
          subject: frame.subject ?? "",
          body: frame.body ?? "",
          ts: Date.now(),
        };
        let to = typeof frame.to === "string" ? frame.to : "";
        const [addr, peer] = splitAddr(to);
        if (peer !== null && peer !== fed.ownLabel()) {
          // Remote: hand to federation; the reply is asynchronous.
          fed.send(to, { ...base, fromAddr: `${base.fromAddr}@${fed.ownLabel()}` }).then((r) => {
            if (r.ok) {
              log(`send "${base.subject || "(no subject)"}" ${base.from} -> ${to} (remote, ${r.live ?? 0} live)`);
              sendTo(socket, { type: "ok", op: "send", to, toId: null, delivered: 1, live: r.live ?? 0, remote: true, reqId: frame.reqId });
            } else {
              sendTo(socket, { type: "error", op: "send", message: `${to}: ${r.message}`, reqId: frame.reqId });
            }
          });
          break;
        }
        if (peer !== null) to = addr; // name@<own label> is just a local address
        const targets = resolveTarget(to, sessionId);
        if (!targets || !targets.length) {
          const message = to === "all" ? "no other sessions registered" : `unknown recipient: ${frame.to}`;
          return sendTo(socket, { type: "error", op: "send", message, reqId: frame.reqId });
        }
        if (targets.length === 1 && targets[0] === sessionId) {
          return sendTo(socket, {
            type: "error", op: "send",
            message: `self-send blocked: "${frame.to}" resolves to your own session`,
            reqId: frame.reqId,
          });
        }
        const live = deliverTo(targets, base);
        log(`send "${base.subject || "(no subject)"}" ${base.from} -> ${frame.to} (${targets.length} mailbox(es), ${live} live)`);
        sendTo(socket, { type: "ok", op: "send", to: frame.to, toId: targets.length === 1 ? targets[0] : null, delivered: targets.length, live, reqId: frame.reqId });
        break;
      }
      case "list": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "list", message: "not registered", reqId: frame.reqId });
        const agents = Object.entries(registry)
          .map(([sessionId, a]) => ({
            sessionId, name: a.name ?? null, slug: a.slug, title: a.title,
            cwd: a.cwd, pid: a.pid, lastSeen: a.lastSeen, alive: a.alive, intro: a.intro ?? {},
          }))
          .sort((a, b) => b.lastSeen - a.lastSeen);
        // Federated sessions: address already qualified `name@peer`; no id, no cwd.
        for (const s of fed.remoteSessions()) {
          agents.push({ sessionId: null, name: s.addr, slug: s.addr, title: s.title, cwd: "", pid: 0, lastSeen: 0, alive: true, intro: s.intro, remote: true, peer: s.peer });
        }
        sendTo(socket, { type: "agents", agents, reqId: frame.reqId });
        break;
      }
      case "inbox": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "inbox", message: "not registered", reqId: frame.reqId });
        sendTo(socket, { type: "inbox", messages: readMailbox(sessionId).slice(-50), reqId: frame.reqId });
        break;
      }
      case "prune": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "prune", message: "not registered", reqId: frame.reqId });
        const days = frame.days === undefined ? 7 : Number(frame.days);
        if (!Number.isFinite(days) || days < 0) return sendTo(socket, { type: "error", op: "prune", message: "days must be a number >= 0", reqId: frame.reqId });
        const cutoff = Date.now() - days * 86_400_000;
        const victims = Object.entries(registry)
          .filter(([id, a]) => id !== sessionId && !a.alive && !clients.has(id) && (a.lastSeen ?? 0) <= cutoff)
          .map(([id]) => id);
        for (const id of victims) removeSession(id);
        if (victims.length) { saveRegistry(); fed.rosterChanged(); }
        log(`prune days=${days} removed=${victims.length}`);
        sendTo(socket, { type: "ok", op: "prune", removed: victims.length, remaining: Object.keys(registry).length, reqId: frame.reqId });
        break;
      }
      case "forget": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "forget", message: "not registered", reqId: frame.reqId });
        const addr = typeof frame.addr === "string" ? frame.addr : "";
        const targets = addr === "all" ? null : resolveTarget(addr, sessionId);
        if (!targets || targets.length !== 1) return sendTo(socket, { type: "error", op: "forget", message: `unknown session: ${addr}`, reqId: frame.reqId });
        const [id] = targets;
        if (id === sessionId) return sendTo(socket, { type: "error", op: "forget", message: "cannot forget yourself", reqId: frame.reqId });
        const a = registry[id];
        if (a.alive || clients.has(id)) return sendTo(socket, { type: "error", op: "forget", message: `${addrOf(a)} is live — only offline sessions can be forgotten`, reqId: frame.reqId });
        const forgotten = addrOf(a);
        removeSession(id);
        saveRegistry();
        fed.rosterChanged();
        log(`forget ${id} (${forgotten})`);
        sendTo(socket, { type: "ok", op: "forget", sessionId: id, addr: forgotten, reqId: frame.reqId });
        break;
      }
      // --- federation management (any registered session may drive it) ---
      case "serve": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "serve", message: "not registered", reqId: frame.reqId });
        fed.serve({ port: frame.port, bind: frame.bind, as: frame.as })
          .then((r) => sendTo(socket, { type: "ok", op: "serve", ...r, note: "substitute a reachable IP/tailnet name for the host part if needed", reqId: frame.reqId }))
          .catch((e) => sendTo(socket, { type: "error", op: "serve", message: e.message, reqId: frame.reqId }));
        break;
      }
      case "connect": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "connect", message: "not registered", reqId: frame.reqId });
        fed.connectHub({ code: frame.code, as: frame.as }).then((r) => {
          if (r.ok) sendTo(socket, { type: "ok", op: "connect", label: r.label, hubLabel: r.hubLabel, sessions: r.sessions, reqId: frame.reqId });
          else sendTo(socket, { type: "error", op: "connect", message: r.message, reqId: frame.reqId });
        });
        break;
      }
      case "disconnect": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "disconnect", message: "not registered", reqId: frame.reqId });
        sendTo(socket, { type: "ok", op: "disconnect", had: fed.disconnect(), reqId: frame.reqId });
        break;
      }
      case "peers": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "peers", message: "not registered", reqId: frame.reqId });
        sendTo(socket, { type: "peers", label: fed.ownLabel(), peers: fed.peers(), reqId: frame.reqId });
        break;
      }
      case "revoke": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "revoke", message: "not registered", reqId: frame.reqId });
        if (!fed.revoke(frame.label)) return sendTo(socket, { type: "error", op: "revoke", message: `no such link: ${frame.label}`, reqId: frame.reqId });
        sendTo(socket, { type: "ok", op: "revoke", label: frame.label, reqId: frame.reqId });
        break;
      }
      case "rotate": {
        if (!sessionId) return sendTo(socket, { type: "error", op: "rotate", message: "not registered", reqId: frame.reqId });
        try { sendTo(socket, { type: "ok", op: "rotate", code: fed.rotate(), reqId: frame.reqId }); }
        catch (e) { sendTo(socket, { type: "error", op: "rotate", message: e.message, reqId: frame.reqId }); }
        break;
      }
      default:
        sendTo(socket, { type: "error", message: `unknown frame type: ${frame?.type}`, reqId: frame?.reqId });
    }
  }

  socket.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      try { handle(JSON.parse(line)); } catch (e) { log(`bad frame: ${e.message}`); }
    }
  });

  socket.on("close", () => {
    if (sessionId && clients.get(sessionId) === socket) {
      clients.delete(sessionId);
      if (registry[sessionId]) {
        registry[sessionId].alive = false;
        registry[sessionId].lastSeen = Date.now();
        saveRegistry();
      }
      log(`disconnect ${sessionId}`);
      fed.rosterChanged();
    }
  });

  socket.on("error", () => {});
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    const probe = netConnect(SOCK);
    probe.on("connect", () => { probe.destroy(); console.log("another daemon is live; exiting"); process.exit(0); });
    probe.on("error", () => {
      probe.destroy();
      try { unlinkSync(SOCK); } catch {}
      server.listen(SOCK, onListen);
    });
  } else {
    console.error(err);
    process.exit(1);
  }
});

function onListen() {
  writeFileSync(PID_PATH, String(process.pid));
  log(`omp-mail daemon listening on ${SOCK} (pid ${process.pid})`);
  fed.start();
}
server.listen(SOCK, onListen);
