// omp-mail federation — hub-and-spoke daemon linking over TLS.
//
// One daemon serves (`/mail serve`) and hands out a pairing code
// `host:port/<cert-fingerprint>.<token>`; other daemons connect to it
// (`/mail connect <code>`). Spokes only dial out, so they work behind any NAT;
// the hub needs inbound reachability (LAN, tailnet, SSH reverse tunnel, …).
// Trust = possession of the code: the spoke pins the hub certificate by
// fingerprint, the hub checks the bearer token. Sessions on a peer are
// addressed `name@peer`. `"all"` never crosses a link.
//
// Frames (NDJSON over TLS):
//   spoke→hub  fed-hello {token, label, sessions}
//   hub→spoke  fed-ok {label, hubLabel, sessions} | fed-error {message}
//   both       fed-roster {sessions} · fed-ping {} · fed-pong {}
//              fed-send {reqId, toAddr, msg} → fed-ack {reqId} | fed-error {reqId, message}
import { createServer as createTlsServer, connect as tlsConnect } from "node:tls";
import { X509Certificate, randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 7887;
const PING_MS = Number(process.env.OMP_MAIL_FED_PING_MS) || 60_000;
const RECONNECT_MS = Number(process.env.OMP_MAIL_FED_RECONNECT_MS) || 5_000;
const RECONNECT_MAX_MS = RECONNECT_MS * 12;
const HELLO_TIMEOUT_MS = 8_000;
const SEND_TIMEOUT_MS = 8_000;
const MAX_ROSTER = 500;

const slugify = (s) =>
  String(s ?? "").toLowerCase().normalize("NFKD")
    .replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-").slice(0, 32);

export function parseCode(code) {
  const m = /^(.+):(\d{1,5})\/([0-9a-f]{32})\.([A-Za-z0-9_-]{16,})$/.exec(String(code ?? "").trim());
  return m ? { host: m[1], port: Number(m[2]), fp: m[3], token: m[4] } : null;
}

export function splitAddr(to) {
  const i = String(to).lastIndexOf("@");
  return i < 0 ? [String(to), null] : [to.slice(0, i), to.slice(i + 1)];
}

const fp32 = (fingerprint256) => String(fingerprint256 ?? "").replace(/:/g, "").toLowerCase().slice(0, 32);

const write = (socket, obj) => { try { if (socket && !socket.destroyed) socket.write(JSON.stringify(obj) + "\n"); } catch {} };

function ndjson(socket, onFrame) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 4_000_000) { socket.destroy(); return; }
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      let f;
      try { f = JSON.parse(line); } catch { continue; }
      if (f && typeof f === "object") onFrame(f);
    }
  });
}

// Roster entries are peer-supplied: keep only the advertised shape.
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
function sanitizeSessions(list, qualifyWith) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list.slice(0, MAX_ROSTER)) {
    if (!s || typeof s !== "object") continue;
    const addr = str(s.addr, 80);
    if (!addr || addr.includes("\n")) continue;
    const intro = {};
    if (s.intro && typeof s.intro === "object") {
      for (const k of ["repo", "branch", "worktree", "purpose"]) if (typeof s.intro[k] === "string") intro[k] = s.intro[k].slice(0, 200);
    }
    const [, existingPeer] = splitAddr(addr);
    const peer = qualifyWith ?? existingPeer;
    out.push({ addr: qualifyWith ? `${addr}@${qualifyWith}` : addr, title: str(s.title, 200), intro, peer });
  }
  return out;
}

export function createFederation({ home, log, localSessions, deliverLocal }) {
  const dir = join(home, "mail-federation");
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, "tls-key.pem");
  const certPath = join(dir, "tls-cert.pem");
  const tokenPath = join(dir, "token");
  const statePath = join(dir, "peers.json");

  let state = { label: null, hub: null, serve: null };
  try { state = { ...state, ...JSON.parse(readFileSync(statePath, "utf8")) }; } catch {}
  const save = () => { try { writeFileSync(statePath, JSON.stringify(state, null, 2)); } catch {} };
  const ownLabel = () => state.label || slugify(hostname().split(".")[0]) || "local";

  // hub side
  let server = null;
  let token = null;
  const links = new Map(); // label -> { label, socket, sessions, host, port }
  // spoke side
  let hub = null; // { socket, host, port, code, label, assigned, sessions, state, missed, pingTimer }
  let reconnectTimer = null;
  let reconnectDelay = RECONNECT_MS;
  // in-flight fed-send acks (both roles)
  const pendingSends = new Map(); // reqId -> resolve

  // --- identity ------------------------------------------------------------
  function ensureCert() {
    if (existsSync(keyPath) && existsSync(certPath)) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers();
    execFile("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath, "-days", "3650", "-nodes", "-subj", "/CN=omp-mail",
    ], { timeout: 20_000 }, (err, _out, stderr) => {
      if (!err) return resolve();
      reject(new Error(err.code === "ENOENT" ? "openssl required for /mail serve" : `openssl failed: ${String(stderr).trim().split("\n").pop() || err.message}`));
    });
    return promise;
  }
  function loadToken() {
    if (token) return token;
    try { token = readFileSync(tokenPath, "utf8").trim(); } catch {}
    if (!token) { token = randomBytes(16).toString("base64url"); writeFileSync(tokenPath, token, { mode: 0o600 }); }
    return token;
  }
  const certFp = () => fp32(new X509Certificate(readFileSync(certPath)).fingerprint256);
  const codeFor = (port) => `${hostname()}:${port}/${certFp()}.${loadToken()}`;
  function tokenOk(presented) {
    if (typeof presented !== "string") return false;
    const a = Buffer.from(presented), b = Buffer.from(loadToken());
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // --- rosters ---------------------------------------------------------------
  const localQualified = () => sanitizeSessions(localSessions(), ownLabel());
  const rosterFor = (link) => [
    ...localQualified(),
    ...[...links.values()].filter((l) => l !== link).flatMap((l) => l.sessions),
  ];
  function broadcastRoster() {
    for (const l of links.values()) write(l.socket, { type: "fed-roster", sessions: rosterFor(l) });
    if (hub?.state === "connected") write(hub.socket, { type: "fed-roster", sessions: localSessions() });
  }
  function remoteSessions() {
    const out = [...links.values()].flatMap((l) => l.sessions);
    if (hub?.state === "connected") out.push(...hub.sessions);
    return out;
  }

  // --- sending ----------------------------------------------------------------
  function sendOver(socket, toAddr, msg) {
    const { promise, resolve } = Promise.withResolvers();
    const reqId = randomBytes(6).toString("hex");
    let timer;
    const settle = (r) => { clearTimeout(timer); pendingSends.delete(reqId); resolve(r); };
    timer = setTimeout(() => settle({ ok: false, message: "peer timeout" }), SEND_TIMEOUT_MS);
    pendingSends.set(reqId, settle);
    write(socket, { type: "fed-send", reqId, toAddr, msg });
    return promise;
  }
  const settleAck = (f) => pendingSends.get(f.reqId)?.(f.type === "fed-ack" ? { ok: true, live: f.live ?? 0 } : { ok: false, message: String(f.message ?? "peer error") });

  async function onFedSend(socket, f) {
    const [addr, peer] = splitAddr(String(f.toAddr ?? ""));
    let r;
    if (addr === "all") r = { ok: false, message: "broadcast is local only" };
    else if (peer === ownLabel()) r = deliverLocal(addr, f.msg ?? {});
    else if (links.has(peer)) r = await sendOver(links.get(peer).socket, f.toAddr, f.msg); // hub forwards spoke→spoke
    else r = { ok: false, message: `unknown peer: ${peer}` };
    write(socket, r.ok ? { type: "fed-ack", reqId: f.reqId, live: r.live ?? 0 } : { type: "fed-error", reqId: f.reqId, message: r.message });
  }

  function send(to, msg) {
    const [addr, peer] = splitAddr(to);
    if (addr === "all") return Promise.resolve({ ok: false, message: "broadcast is local only" });
    if (links.has(peer)) return sendOver(links.get(peer).socket, to, msg);
    if (hub?.state === "connected") return sendOver(hub.socket, to, msg);
    return Promise.resolve({ ok: false, message: hub ? `hub link ${hub.state}` : `unknown peer: ${peer}` });
  }

  // --- hub ----------------------------------------------------------------------
  function onHubConnection(socket) {
    socket.setKeepAlive(true, 30_000);
    let link = null;
    const helloTimer = setTimeout(() => { if (!link) socket.destroy(); }, HELLO_TIMEOUT_MS);
    ndjson(socket, (f) => {
      if (!link) {
        if (f.type !== "fed-hello") return socket.destroy();
        clearTimeout(helloTimer);
        if (!tokenOk(f.token)) {
          log(`fed: rejected ${socket.remoteAddress} (bad token)`);
          write(socket, { type: "fed-error", message: "bad token" });
          socket.end();
          return;
        }
        let label = slugify(f.label) || "peer";
        if (label === ownLabel() || links.has(label)) {
          let n = 2;
          while (links.has(`${label}-${n}`) || `${label}-${n}` === ownLabel()) n++;
          label = `${label}-${n}`;
        }
        link = { label, socket, sessions: sanitizeSessions(f.sessions, label), host: socket.remoteAddress, port: socket.remotePort };
        links.set(label, link);
        write(socket, { type: "fed-ok", label, hubLabel: ownLabel(), sessions: rosterFor(link) });
        log(`fed: link up ${label} from ${link.host} (${link.sessions.length} sessions)`);
        broadcastRoster();
        return;
      }
      switch (f.type) {
        case "fed-roster": link.sessions = sanitizeSessions(f.sessions, link.label); broadcastRoster(); break;
        case "fed-ping": write(socket, { type: "fed-pong" }); break;
        case "fed-send": void onFedSend(socket, f); break;
        case "fed-ack": case "fed-error": settleAck(f); break;
      }
    });
    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (link && links.get(link.label) === link) {
        links.delete(link.label);
        log(`fed: link down ${link.label}`);
        broadcastRoster();
      }
    });
    socket.on("error", () => {});
  }

  async function serve({ port, bind, as } = {}) {
    if (as) { state.label = slugify(as) || state.label; save(); }
    await ensureCert();
    loadToken();
    const wantPort = Number.isInteger(port) && port >= 0 ? port : DEFAULT_PORT;
    const host = bind || "0.0.0.0";
    if (server) {
      const cur = server.address();
      if (cur && cur.port === wantPort && state.serve?.bind === host) {
        return { code: codeFor(cur.port), port: cur.port, label: ownLabel() };
      }
      await stopServer();
    }
    const srv = createTlsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, onHubConnection);
    const { promise, resolve, reject } = Promise.withResolvers();
    srv.once("error", (e) => reject(new Error(e.code === "EADDRINUSE" ? `port ${wantPort} in use` : e.message)));
    srv.listen(wantPort, host, () => resolve());
    await promise;
    server = srv;
    const actual = srv.address().port;
    state.serve = { port: actual, bind: host };
    save();
    log(`fed: serving on ${host}:${actual} as ${ownLabel()}`);
    return { code: codeFor(actual), port: actual, label: ownLabel() };
  }

  function stopServer() {
    const srv = server;
    server = null;
    for (const l of links.values()) l.socket.destroy();
    links.clear();
    if (!srv) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers();
    srv.close(() => resolve());
    return promise;
  }

  function revoke(label) {
    const l = links.get(label);
    if (!l) return false;
    l.socket.destroy();
    return true;
  }

  function rotate() {
    if (!server) throw new Error("not serving");
    token = randomBytes(16).toString("base64url");
    writeFileSync(tokenPath, token, { mode: 0o600 });
    for (const l of links.values()) { write(l.socket, { type: "fed-error", message: "token rotated" }); l.socket.end(); }
    log("fed: token rotated, links dropped");
    return codeFor(server.address().port);
  }

  // --- spoke --------------------------------------------------------------------
  function stopPing() { if (hub?.pingTimer) { clearInterval(hub.pingTimer); hub.pingTimer = null; } }
  function startPing(h) {
    h.missed = 0;
    h.pingTimer = setInterval(() => {
      if (h.missed >= 2) { log("fed: hub unresponsive (2 pings unanswered)"); h.socket.destroy(); return; }
      h.missed++;
      write(h.socket, { type: "fed-ping" });
    }, PING_MS);
  }
  function closeHub() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    stopPing();
    const prev = hub;
    hub = null;
    if (prev?.socket) prev.socket.destroy();
  }
  function scheduleReconnect() {
    if (reconnectTimer || !state.hub) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (state.hub) void connectHub({ code: state.hub.code });
    }, delay);
  }

  function connectHub({ code, as } = {}) {
    const parsed = parseCode(code);
    if (!parsed) return Promise.resolve({ ok: false, message: "bad code (expected host:port/fingerprint.token)" });
    if (as) { state.label = slugify(as) || state.label; save(); }
    closeHub();
    const { promise, resolve } = Promise.withResolvers();
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    // No SNI/CA validation: the hub cert is self-signed and pinned by fingerprint below.
    let socket;
    try { socket = tlsConnect({ host: parsed.host, port: parsed.port, rejectUnauthorized: false }); }
    catch (e) { return Promise.resolve({ ok: false, message: e.message }); }
    const h = { socket, host: parsed.host, port: parsed.port, code, label: null, assigned: null, sessions: [], state: "connecting", missed: 0, pingTimer: null };
    hub = h;
    const timer = setTimeout(() => socket.destroy(new Error("connect timeout")), HELLO_TIMEOUT_MS);
    socket.setKeepAlive(true, 30_000);
    const reject = (message) => {
      h.state = "rejected";
      state.hub = null; // do not hammer a hub that will keep refusing us
      save();
      log(`fed: hub ${parsed.host}:${parsed.port} rejected us: ${message}`);
      done({ ok: false, message });
      socket.destroy();
    };
    socket.on("secureConnect", () => {
      const fp = fp32(socket.getPeerCertificate()?.fingerprint256);
      if (fp !== parsed.fp) return reject("fingerprint mismatch");
      write(socket, { type: "fed-hello", token: parsed.token, label: ownLabel(), sessions: localSessions() });
    });
    ndjson(socket, (f) => {
      switch (f.type) {
        case "fed-ok":
          clearTimeout(timer);
          h.state = "connected";
          h.label = str(f.hubLabel, 32) || "hub";
          h.assigned = str(f.label, 32);
          h.sessions = sanitizeSessions(f.sessions);
          reconnectDelay = RECONNECT_MS;
          state.hub = { code };
          save();
          startPing(h);
          log(`fed: connected to hub ${h.label} at ${h.host}:${h.port} as ${h.assigned} (${h.sessions.length} remote sessions)`);
          done({ ok: true, label: h.assigned, hubLabel: h.label, sessions: h.sessions.length });
          break;
        case "fed-roster": h.sessions = sanitizeSessions(f.sessions); break;
        case "fed-pong": h.missed = 0; break;
        case "fed-ping": write(socket, { type: "fed-pong" }); break;
        case "fed-send": void onFedSend(socket, f); break;
        case "fed-ack": settleAck(f); break;
        case "fed-error":
          if (f.reqId) settleAck(f);
          else reject(String(f.message ?? "rejected"));
          break;
      }
    });
    socket.on("error", (e) => { log(`fed: hub socket error ${e.code ?? e.message}`); done({ ok: false, message: e.code ?? e.message }); });
    socket.on("close", () => {
      clearTimeout(timer);
      if (hub !== h) return; // superseded by a newer connect/disconnect
      stopPing();
      h.sessions = [];
      if (h.state !== "rejected") h.state = state.hub ? "reconnecting" : "closed";
      done({ ok: false, message: "connection closed" });
      if (state.hub) { log(`fed: hub link lost, reconnecting in ${reconnectDelay}ms`); scheduleReconnect(); }
    });
    return promise;
  }

  function disconnect() {
    const had = !!(hub || state.hub);
    state.hub = null;
    save();
    closeHub();
    return had;
  }

  // --- introspection ---------------------------------------------------------------
  function peers() {
    const rows = [];
    if (server) rows.push({ label: ownLabel(), role: "hub", host: state.serve?.bind ?? "0.0.0.0", port: server.address().port, state: "serving", sessions: localSessions().length });
    for (const l of links.values()) rows.push({ label: l.label, role: "spoke", host: l.host, port: l.port, state: "connected", sessions: l.sessions.length });
    if (hub) rows.push({ label: hub.label ?? "hub", role: "hub", host: hub.host, port: hub.port, state: hub.state, sessions: hub.sessions.length, as: hub.assigned ?? ownLabel() });
    return rows;
  }

  // Resume persisted roles after a daemon restart.
  function start() {
    if (state.serve) serve(state.serve).catch((e) => log(`fed: resume serve failed: ${e.message}`));
    if (state.hub) void connectHub({ code: state.hub.code });
  }

  return {
    ownLabel, start, serve, connectHub, disconnect, revoke, rotate, peers,
    send, remoteSessions, rosterChanged: broadcastRoster,
  };
}
