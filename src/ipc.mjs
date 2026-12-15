import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const bin = fileURLToPath(new URL("../bin/pi-home", import.meta.url));
export const hash = value => createHash("sha256").update(value).digest("hex").slice(0, 16);
export const validPane = pane => typeof pane === "string" && /^%\d+$/.test(pane);
export const validText = text => typeof text === "string" && text.length <= 4096 && Boolean(text.trim()) && !/\p{Cc}/u.test(text);

export function paths(tmux = process.env.TMUX, home = homedir()) {
  const server = tmux?.replace(/,\d+,\d+$/, "");
  if (!server?.startsWith("/")) throw new Error("Run inside tmux (TMUX socket required)");
  const dir = join(home, ".pi/agent/home");
  const socket = join(dir, `${hash(server)}.sock`);
  if (Buffer.byteLength(socket) > 103) throw new Error("Pi Home socket path too long");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error("Unsafe Pi Home directory");
  if (stat.mode & 0o077) chmodSync(dir, 0o700);
  return { server, socket };
}

const limit = 4 * 1024 * 1024;
export function send(socket, message) {
  if (!socket?.writable) return false;
  const line = JSON.stringify(message) + "\n";
  if (socket.writableLength + Buffer.byteLength(line) > limit) {
    socket.destroy();
    return false;
  }
  socket.write(line);
  return true;
}

export function receive(socket, handle) {
  let rest = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    if (rest.length > limit) return socket.destroy();
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { return socket.destroy(); }
      if (typeof message?.type !== "string") return socket.destroy();
      handle(message);
      if (socket.destroyed) break;
    }
  });
}

// Replay the current subscription/snapshot, never an outstanding user action.
export function connect(hello, handle, disconnected = () => {}, background = false) {
  const { socket: path } = paths();
  let socket, timer, ended = false, online = false, delay = 50, launched = 0;
  function dial() {
    const peer = socket = createConnection(path);
    if (background) peer.unref();
    peer.once("connect", () => {
      delay = 50;
      online = true;
      send(peer, hello());
    });
    receive(peer, message => handle(message, peer));
    peer.on("error", error => {
      if (ended || !["ECONNREFUSED", "ENOENT"].includes(error.code) || Date.now() - launched < 5000) return;
      launched = Date.now();
      const daemon = spawn("node", [bin, "daemon"], { detached: true, stdio: "ignore", cwd: "/" });
      daemon.on("error", () => {}); // Dial retry handles an unavailable runtime.
      daemon.unref();
    });
    peer.once("close", () => {
      if (ended) return;
      if (online) disconnected();
      online = false;
      timer = setTimeout(dial, delay);
      if (background) timer.unref();
      delay = Math.min(delay * 2, 5000);
    });
  }
  dial();
  return {
    send: message => online && send(socket, message),
    close() { ended = true; clearTimeout(timer); socket.destroy(); },
  };
}

export function request(command) {
  return new Promise((resolve, reject) => {
    const link = connect(() => command, finish, () => finish({ error: "Daemon disconnected" }));
    const timer = setTimeout(() => finish({ error: "Daemon timed out" }), 8000);
    function finish(response) {
      clearTimeout(timer);
      link.close();
      if (response.error) reject(new Error(response.error));
      else resolve(response);
    }
  });
}
