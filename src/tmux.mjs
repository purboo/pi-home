import { execFile, spawn } from "node:child_process";
import { access, constants, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { bin, hash } from "./ipc.mjs";
import { defaultSessionsRoot } from "./recall/paths.mjs";

export const home = name => /^@pi-home(?:-[\da-f]+)?$/.test(name);
export const shelved = name => name === "@later" || name === "@parked";
const format = fields => fields.map(field => `#{${field}}`).join("\t");
const lines = text => text ? text.split("\n").map(row => row.split("\t")) : [];
const tui = [process.execPath, bin, "tui"];
const exec = promisify(execFile);
const readOnly = new Set(["list-panes", "list-clients", "show-options", "capture-pane"]);
const quote = arg => arg === ";" ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
class Disconnected extends Error {}

function control(server, onChange) {
  let proc = null, opening = null, session, closed = false;
  const timeout = 2500, maxBuffer = 4 << 20;
  async function once(args) {
    const { stdout } = await exec("tmux", ["-S", server, ...args], { timeout, maxBuffer });
    return stdout.replace(/\n$/, "");
  }
  function start() {
    const child = spawn("tmux", ["-S", server, "-C", "attach", "-f", "ignore-size,no-output"],
      { stdio: ["pipe", "pipe", "ignore"] });
    const queue = [];
    let rest = "", tag, output, size;
    function reset() {
      if (proc !== channel) return;
      proc = opening = session = null;
      child.kill();
      for (const job of queue.splice(0)) {
        clearTimeout(job.timer);
        job.reject(new Disconnected("tmux control disconnected"));
      }
    }
    function enqueue(count) {
      return new Promise((resolve, reject) => {
        queue.push({ count, resolve, reject, timer: setTimeout(reset, timeout) });
      });
    }
    const channel = proc = { reset, enqueue, stdin: child.stdin };
    for (const source of [child, child.stdin, child.stdout]) source.on("error", reset);
    child.once("close", reset);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (proc !== channel) return;
      const rows = (rest + chunk).split("\n");
      rest = rows.pop();
      if (rest.length > maxBuffer) return reset();
      for (const line of rows) {
        if (!tag) {
          if (/^%exit(?: |$)/.test(line)) return reset();
          if (line.startsWith("%session-changed ")) session = line.split(" ")[1];
          if (onChange && (line.startsWith("%session-window-changed ") || line.startsWith("%client-session-changed "))) {
            onChange(line);
          }
          if (!line.startsWith("%begin ")) continue;
          tag = line.slice(7);
          output = [];
          size = 0;
          continue;
        }
        const failed = line === `%error ${tag}`;
        if (!failed && line !== `%end ${tag}`) {
          if ((size += line.length + 1) > maxBuffer) return reset();
          output.push(line);
          continue;
        }
        tag = null;
        // Each ';' adds a frame, but tmux skips the rest of a batch on error.
        const job = queue[0];
        if (!job) return reset();
        if (!failed && --job.count) continue;
        queue.shift();
        clearTimeout(job.timer);
        if (failed) job.reject(new Error(output.join("\n")));
        else job.resolve(output.join("\n"));
      }
    });
    return enqueue(1).then(() => channel, error => { reset(); throw error; }); // attach handshake
  }
  async function run(...args) {
    if (closed) throw new Error("tmux control closed");
    if (args.some(arg => /[\r\n]/.test(arg))) return once(args);
    let channel;
    try { channel = await (opening ??= start()); }
    catch (error) {
      if (closed) throw error;
      return once(args); // attach failed before we sent anything
    }
    if (closed) throw new Error("tmux control closed");
    if (channel !== proc) return once(args);
    const command = args.map(quote).join(" ");
    const response = channel.enqueue(1 + args.filter(arg => arg === ";").length);
    channel.stdin.write(command + "\n");
    try { return await response; }
    catch (error) {
      if (!closed && error instanceof Disconnected && readOnly.has(args[0]) && !args.includes(";")) return once(args);
      throw error;
    }
  }
  // %exit can arrive a chunk later than the last successful move-window frame.
  function moved(p) { if (p.windows === 1 && session === p.sid) proc?.reset(); }
  async function close() { closed = true; proc?.reset(); }
  return { run, moved, close };
}

// When Home has focus, pane_last is the actual input pane to its right.
export function host(list, win) {
  const right = list.filter(p => p.win === win && !p.sidebar);
  return right.find(p => p.active) ?? right.find(p => p.last) ?? right[0];
}

export function tmux(server, onChange) {
  const { run, moved: sessionMoved, close } = control(server, onChange);
  async function panes() {
    const fields = ["session_id", "session_name", "session_windows", "window_id", "window_index", "window_width",
      "window_height", "pane_id", "pane_active", "pane_last", "@pi_home_sidebar", "pane_current_command",
      "@pi_home_tone", "@pi_home_origin", "pane_current_path", "window_name"];
    return lines(await run("list-panes", "-a", "-F", format(fields))).map(
      ([sid, session, windows, win, index, winWidth, winHeight, pane, active, last, sidebar, command, tone, origin, cwd, winName]) =>
        ({ sid, session, windows: +windows, win, index, winWidth: +winWidth, winHeight: +winHeight, pane,
          active: active === "1", last: last === "1", sidebar: sidebar === "1", command, tone, origin, cwd, winName }));
  }
  async function clients() {
    const statusRows = "#{?#{==:#{status},off},0,#{?#{==:#{status},on},1,#{status}}}";
    const fields = ["client_name", "session_name", "window_id", "pane_id", "client_width", "client_height", "client_pid", "client_control_mode", "client_activity"];
    return lines(await run("list-clients", "-F", `${format(fields)}\t${statusRows}`)).map(
      ([name, session, win, pane, width, height, pid, controlMode, activity, status]) => {
        const id = hash(name + ":" + pid);
        const h = +height, s = +status || 0;
        return { name, session, win, pane, width: +width, height: h, winHeight: h ? Math.max(1, h - s) : 0,
          activity: +activity || 0, id, key: `@pi_home_last_${id}`, controlMode };
      }).filter(c => c.controlMode !== "1");
  }
  async function options(tones, ready, previous) {
    const args = [];
    for (const [win, tone] of tones) args.push("set-option", "-w", "-t", win, "@pi_home_tone", tone, ";");
    if (ready !== previous) args.push("set-option", "-g", "@pi_home_ready", ready, ";");
    if (!args.length) return;
    for (const client of await clients()) args.push("refresh-client", "-S", "-t", client.name, ";");
    await run(...args.slice(0, -1));
  }
  async function border(win, style) {
    if (!win) return;
    await run("set-option", style ? "-w" : "-wu", "-t", win, "pane-active-border-style", ...(style ? [style] : []));
  }
  const last = async client => run("show-options", "-gqv", client.key);
  const jump = async (client, target) => client?.winHeight && !String(target).startsWith("$")
    ? run("set-option", "-wu", "-t", target, "window-size", ";", "switch-client", "-c", client.name, "-t", target)
    : run("switch-client", "-c", client.name, "-t", target);
  const capture = async pane => run("capture-pane", "-p", "-e", "-J", "-t", pane, "-S", "-60");
  async function back(client, list) {
    const target = await last(client);
    const regular = list.filter(p => !home(p.session) && !p.sidebar);
    const dest = regular.find(p => p.pane === target) ?? regular.find(p => !shelved(p.session)) ?? regular[0];
    if (!dest) throw new Error("Previous window closed");
    if (client.width < 115) {
      const docked = list.find(p => p.sidebar && !home(p.session) && p.win === dest.win);
      if (docked) await tuck(docked, list);
    }
    await jump(client, dest.pane);
    return dest;
  }
  async function create(name, list) {
    const sid = list.find(p => p.session === name)?.sid;
    const args = sid ? ["new-window", "-t", `${sid}:`] : ["new-session", "-s", name];
    return run(...args, "-d", "-n", "home", "-P", "-F", "#{pane_id}", ...tui);
  }
  async function destination(name, list) {
    const sid = list.find(p => p.session === name)?.sid;
    return sid ? [sid] : (await run("new-session", "-d", "-s", name, "-P", "-F", "#{session_id} #{pane_id}",
      "sleep", "30")).split(" ");
  }
  // Never trust a view's claimed ID or an inherited window/session option as a move source.
  async function source(side) {
    if (!side?.sidebar || await run("show-options", "-pqv", "-t", side.pane, "@pi_home_sidebar") !== "1") {
      throw new Error("Sidebar changed");
    }
    return side.pane;
  }
  async function tuck(side, list) {
    const pane = await source(side), right = host(list, side.win);
    const [sid, temp] = await destination("@pi-home", list);
    const moved = [];
    let committed = false;
    try {
      if (!right && side.windows === 1) {
        const regular = list.filter(p => !home(p.session) && !p.sidebar && p.win !== side.win);
        const dest = regular.find(p => !shelved(p.session))?.pane ?? regular[0]?.pane ?? sid;
        for (const c of (await clients()).filter(c => c.session === side.session)) {
          await jump(c, dest);
          moved.push(c);
        }
      }
      if (right) {
        await run("break-pane", "-d", "-s", pane, "-t", `${sid}:`, "-n", "home", ";", "select-pane", "-t", right.pane);
      } else if (side.sid !== sid) {
        await run("move-window", "-d", "-s", `${side.sid}:${side.win}`, "-t", `${sid}:`, ";",
          "rename-window", "-t", side.win, "home");
        sessionMoved(side);
      }
      committed = true;
    } finally {
      if (!committed) for (const c of moved) await jump(c, side.sid);
      if (temp && (committed || !(await clients()).some(c => c.session === "@pi-home"))) await run("kill-pane", "-t", temp);
    }
    return right?.pane;
  }
  async function slide(client, side, target, focus = false, list) {
    const pane = await source(side), args = [];
    const winHeight = client.winHeight || (client.height ? Math.max(1, client.height - 1) : list?.find(p => p.win === client.win)?.winHeight || 0);
    const needsResize = Boolean(target.winWidth && winHeight && (target.winWidth !== client.width || target.winHeight !== winHeight));
    // Keep window-size at `latest` (never `manual`) by clearing any manual override before
    // switch-client, which immediately resizes target.win to client's dimensions without blocking
    // other devices (e.g. mobile clients) from auto-resizing when they take over later.
    if (side.win !== target.win) {
      if (list && side.windows === 1 && !host(list, side.win)) {
        for (const c of (await clients()).filter(c => c.session === side.session && c.name !== client.name)) {
          await jump(c, target.pane);
        }
      }
      if (needsResize) {
        args.push("resize-window", "-t", target.win, "-x", String(client.width), "-y", String(winHeight), ";");
      }
      const width = Math.min(54, Math.max(48, Math.floor(client.width * .30)), client.width - 66);
      args.push("join-pane", "-d", "-f", "-hb", "-l", String(width), "-s", pane, "-t", target.win, ";");
      if (!focus && target.pane) args.push("select-pane", "-t", target.pane, ";");
      args.push("select-pane", "-t", focus ? target.pane : pane);
      if ((needsResize && client.winHeight) || client.win !== target.win) {
        args.push(";", "set-option", "-wu", "-t", target.win, "window-size", ";",
          "switch-client", "-c", client.name, "-t", target.win);
      }
      await run(...args);
      if (list && !host(list, side.win)) sessionMoved(side);
      return;
    }
    if ((needsResize && client.winHeight) || client.win !== target.win) {
      args.push("set-option", "-wu", "-t", target.win, "window-size", ";",
        "switch-client", "-c", client.name, "-t", target.win, ";");
    }
    if (!focus && !target.last && target.pane) args.push("select-pane", "-t", target.pane, ";");
    await run(...args, "select-pane", "-t", focus ? target.pane : pane);
  }
  async function toggle(client, list, open, attached = []) {
    const inHome = home(client.session);
    if (client.width < 115) {
      if (inHome) {
        if (!open) await back(client, list);
        return open ? { view: client.pane } : {};
      }
      const docked = list.find(p => p.sidebar && p.win === client.win);
      if (docked && !attached.some(c => c.name !== client.name && c.win === client.win && c.width >= 115)) {
        await tuck(docked, list);
        if (!open) return {};
      }
      const select = host(list, client.win)?.pane ?? (!docked ? client.pane : undefined);
      const name = `@pi-home-${client.id}`;
      // Reuse orphaned mobile views without borrowing another connected client's Home.
      const mobile = list.filter(p => /^@pi-home-[\da-f]{16}$/.test(p.session) && !p.sidebar);
      const spare = mobile.find(p => !attached.some(c => c.session === p.session || `@pi-home-${c.id}` === p.session));
      const view = mobile.find(p => p.session === name)?.pane ?? spare?.pane ?? await create(name, list);
      if (select) await run("set-option", "-g", client.key, select);
      await jump(client, view);
      return { view, select };
    }
    let side = list.find(p => p.sidebar);
    // If sidebar is already visible AND focused, toggle hides it; if focus is in the right
    // Pi pane, toggle returns focus to the sidebar instead of unexpectedly closing it.
    if (!inHome && !open && side?.win === client.win && client.pane === side.pane) {
      await tuck(side, list);
      return {};
    }
    const target = inHome ? await back(client, list) : host(list, client.win) ?? (side?.win === client.win ?
      list.filter(p => !home(p.session) && !p.sidebar).find(p => !shelved(p.session)) ??
      list.find(p => !home(p.session) && !p.sidebar) : undefined);
    if (!target) {
      if (!inHome && side?.win === client.win) {
        await tuck(side, list);
        return { view: side.pane };
      }
      throw new Error("Host window closed");
    }
    if (!side) {
      const pane = await create("@pi-home", list);
      await run("set-option", "-p", "-t", pane, "@pi_home_sidebar", "1");
      side = { pane, sidebar: true };
    }
    await slide(client, side, target, false, list);
    return { view: side.pane, select: target.pane };
  }

  const regular = name => Boolean(name) && !name.startsWith("@pi-home") && !shelved(name);
  async function resolvePi() {
    const dirs = [
      ...(process.env.PATH || "").split(delimiter),
      join(homedir(), ".bun", "bin"),
      join(homedir(), ".local", "bin"),
      "/usr/local/bin",
      "/usr/bin",
    ].filter(Boolean);
    const seen = new Set();
    for (const dir of dirs) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      const candidate = join(dir, "pi");
      if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
    }
    throw new Error("Could not find executable 'pi' in PATH, ~/.bun/bin, or ~/.local/bin");
  }
  async function revive(client, list, { path, title, cwd, fork }) {
    if (typeof path !== "string" || !path.endsWith(".jsonl") || !isAbsolute(path)) throw new Error("Invalid session path");
    const [root, file] = await Promise.all([realpath(defaultSessionsRoot()), realpath(path)]);
    if (relative(root, file).startsWith("../") || !file.endsWith(".jsonl") || !(await stat(file)).isFile()) {
      throw new Error("Invalid session file");
    }
    await access(file, constants.R_OK);
    const piBin = await resolvePi();
    const panePath = [...new Set([
      dirname(piBin), dirname(process.execPath),
      ...(process.env.PATH || "").split(delimiter),
      join(homedir(), ".bun", "bin"), join(homedir(), ".local", "bin"),
      "/usr/local/bin", "/usr/bin", "/bin",
    ].filter(Boolean))].join(delimiter);
    if (typeof cwd !== "string" || !isAbsolute(cwd) || !await stat(cwd).then(s => s.isDirectory(), () => false)) cwd = homedir();
    const clean = String(title || "").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "pi";
    const name = [...(fork ? "fork-" : "") + clean].slice(0, 22).join("");
    const candidates = list.filter(p => regular(p.session));
    let dest = candidates.find(p => p.session === client.session);
    if (!dest && client.key) {
      const remembered = await last(client);
      dest = candidates.find(p => p.pane === remembered);
    }
    dest ??= candidates[0];
    const args = dest ? ["new-window", "-t", `${dest.sid}:`] : ["new-session", "-s", "main"];
    // Multiple argv entries use tmux's direct execvp (no shell interpolation); -e ensures PATH finds node/pi.
    return run(...args, "-d", "-P", "-F", "#{pane_id}", "-n", name, "-c", cwd.replaceAll("#", "##"),
      "-e", `PATH=${panePath}`, piBin, fork ? "--fork" : "--session", file);
  }
  async function move(p, list, dest, next, caller) {
    const kind = dest === true ? "restore" : dest === false ? "later" : dest;
    const restore = kind === "restore";
    const targetSession = kind === "parked" ? "@parked" : "@later";
    if (home(p.session) || (restore ? !shelved(p.session) : p.session === targetSession) || !["later", "parked", "restore"].includes(kind)) {
      throw new Error("Window changed; refresh Home");
    }
    let name = restore ? p.origin : targetSession;
    if (restore && !regular(name)) {
      const remembered = caller ? await last(caller) : "";
      const fromCaller = regular(caller?.session) ? caller.session :
        list.find(row => row.pane === remembered && regular(row.session))?.session;
      name = fromCaller || (regular(next?.session) ? next.session : "") ||
        list.find(row => regular(row.session))?.session || "main";
    }
    if (!name || home(name) || name === p.session) throw new Error("Missing or invalid origin");
    if (list.some(row => row.win === p.win && row.sid !== p.sid)) throw new Error("Window linked to several sessions");
    const side = list.find(row => row.sidebar && row.win === p.win);
    if (side) {
      const attached = await clients();
      const owner = (caller && caller.win === side.win && caller.width >= 115 ? caller : null) ??
        attached.find(c => c.win === side.win && c.width >= 115);
      if (owner && next) await slide(owner, side, next);
      else await tuck(side, list);
    }
    const [destSid, temp] = await destination(name, list);
    const saveOrigin = !restore && !shelved(p.session);
    const moved = [];
    let committed = false;
    try {
      if (saveOrigin) await run("set-option", "-w", "-t", p.win, "@pi_home_origin", p.session);
      // Move ALL attached clients off a disappearing session before moving its last window.
      if (p.windows === 1) {
        for (const c of (await clients()).filter(c => c.session === p.session)) {
          await jump(c, destSid);
          moved.push(c);
        }
      }
      await run("move-window", "-d", "-s", `${p.sid}:${p.win}`, "-t", `${destSid}:`);
      committed = true;
      sessionMoved(p);
      if (restore) await run("set-option", "-wu", "-t", p.win, "@pi_home_origin");
    } finally {
      if (!committed) {
        for (const c of moved) await jump(c, p.sid);
        if (saveOrigin) await run("set-option", "-wu", "-t", p.win, "@pi_home_origin");
      }
      if (temp && (committed || !(await clients()).some(c => c.session === name))) await run("kill-pane", "-t", temp);
    }
  }
  return { panes, clients, options, border, last, toggle, back, jump, tuck, slide, move, revive, capture, close };
}
