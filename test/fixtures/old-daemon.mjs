// Stand-in for a pre-0.2 omp-mail daemon: same socket/pid-file contract, but
// the register ack has no `name` field and nothing else is understood.
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.OMP_MAIL_HOME;
const sock = join(home, "mail-daemon.sock");
createServer((socket) => {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const f = JSON.parse(line);
      if (f.type === "register") socket.write(JSON.stringify({ type: "ok", op: "register", sessionId: f.sessionId, slug: "old-slug", reqId: f.reqId }) + "\n");
      else socket.write(JSON.stringify({ type: "error", message: `unknown frame type: ${f.type}`, reqId: f.reqId }) + "\n");
    }
  });
  socket.on("error", () => {});
}).listen(sock, () => {
  writeFileSync(join(home, "mail-daemon.pid"), String(process.pid));
  console.log(`old daemon listening on ${sock}`);
});
