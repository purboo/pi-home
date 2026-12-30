import { randomUUID } from "node:crypto";
import { watch, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { basename } from "node:path";
import { hash, paths, receive, send, validPane, validText } from "./ipc.mjs";
import { home, host, shelved, tmux } from "./tmux.mjs";
import { oneLine } from "./state.mjs";
import { recallService } from "./recall/service.mjs";

const kinds = ["quiet", "working", "stopped", "asked", "prompt", "error"];
const priority = ["", "working", "turn", "error"];

export function trimPreview(raw) {
  const plain = line => line.replace(/\x1b\[[\d;:]*m/g, "").trimEnd();
  const lines = String(raw || "").split("\n").map(line => plain(line) ? line.trimEnd() : "");
  while (lines.length && !lines.at(-1)) lines.pop();
  // Strip Pi's trailing empty input box (even with a 1-line status footer below) so live output gets full height.
  let boxEnd = lines.length - 1;
  if (boxEnd >= 2 && !/^╰[─━].*╯$/u.test(plain(lines[boxEnd])) && /^╰[─━].*╯$/u.test(plain(lines[boxEnd - 1]))) {
    boxEnd--;
  }
  if (boxEnd >= 1 && /^╰[─━].*╯$/u.test(plain(lines[boxEnd]))) {
    let top = boxEnd - 1;
    while (top > 0 && /^│\s*│$/u.test(plain(lines[top]))) top--;
    if (/^╭[─━].*╮$/u.test(plain(lines[top]))) {
      lines.splice(top);
      while (lines.length && !lines.at(-1)) lines.pop();
    }
  }
  const out = [];
  for (const line of lines) {
    if (!line && (!out.length || !out.at(-1))) continue;
    out.push(line.slice(0, 800).replace(/\x1b(?:\[[\d;:]*)?$/, ""));
  }
  return out.slice(-40);
}

function title(p, probe) {
  const win = oneLine(p.winName ?? p.name);
  if (win && !/^(pi|node|bun|bash|zsh|fish|sh|tmux)$/i.test(win)) return win;
  if (probe && !/^aside:aside-\d+$/i.test(probe)) return probe;
  return basename(p.cwd || "") || win || p.session;
}

export function aggregate(panes, probes) {
  const items = [], tones = new Map(), visited = new Set();
  let count = 0;
  for (const p of panes) {
    if (p.sidebar || (home(p.session) && p.command !== "pi" && !probes.has(p.pane)) || visited.has(p.pane)) continue;
    visited.add(p.pane);
    if (!tones.has(p.win)) tones.set(p.win, "");
    const rich = probes.get(p.pane)?.state;
    if (!rich && p.command !== "pi") continue;
    const state = rich ?? { kind: "live", action: "live · /reload for rich status" };
    const later = p.session === "@later", parked = p.session === "@parked", muted = later || parked;
    const { kind, seen } = state;
    const turn = ["stopped", "asked", "error", "prompt"].includes(kind);
    const ready = !muted && turn && !(kind === "stopped" && seen);
    if (ready) count++;
    const tone = muted ? "" : kind === "error" ? "error" : turn ? "turn" : kind === "working" ? "working" : "";
    if (priority.indexOf(tone) > priority.indexOf(tones.get(p.win))) tones.set(p.win, tone);
    items.push({ ...state, id: p.pane, win: p.win, name: title(p, state.name), at: `${p.session}:${p.index}`,
      group: later ? "later" : parked ? "parked" : turn ? "turn" : kind === "quiet" ? "quiet" : "work", ready });
  }
  return { items, tones, ready: count ? `${count} ready` : "" };
}

function probeState(m) {
  if (!validPane(m.pane) || !kinds.includes(m.kind) || typeof m.sessionId !== "string" || !m.sessionId) {
    throw new Error("Invalid probe");
  }
  return { sessionId: m.sessionId.slice(0, 256), name: oneLine(m.name).slice(0, 128), kind: m.kind,
    text: oneLine(m.text).slice(0, 1024), seen: m.seen === true, canReturn: m.canReturn === true,
    action: oneLine(m.action).slice(0, 128),
    since: Number.isFinite(m.since) ? m.since : undefined,
    percent: Number.isFinite(m.percent) ? Math.round(m.percent) : undefined };
}

export function hub(mux, recall = recallService()) {
  const probes = new Map(), views = new Map(), pending = new Map();
  const searches = new Map(), queries = new Map();
  let liveVersion = 0;
  const liveFiles = () => [...probes.values()].map(p => p.sessionFile).filter(Boolean);
  // Keep at most one running and one (latest) pending lookup per view.
  async function history(socket, m) {
    if (!views.has(socket)) return;
    if (m.open) recall.sync();
    const busy = queries.has(socket);
    queries.set(socket, m);
    if (busy) return;
    while (queries.has(socket)) {
      const job = queries.get(socket), version = liveVersion;
      const query = oneLine(job.query).slice(0, 256);
      let items = [], error;
      try {
        items = await recall.query({ query, limit: query ? 50 : 8, hideNoise: true, live: liveFiles() });
      } catch {
        error = "History unavailable";
      }
      if (queries.get(socket) !== job) continue;
      queries.delete(socket);
      if (version === liveVersion) send(socket, { type: "history", seq: job.seq, items, error });
    }
  }
  let panes = [], previous, pendingFollow = null, oneshot = null, sidebarClient = null;
  function pickClient(list, preferred = sidebarClient) {
    if (list.length <= 1) return list[0];
    let best = list[0];
    for (let i = 1; i < list.length; i++) {
      const c = list[i];
      const ca = c.activity ?? 0, ba = best.activity ?? 0;
      if (ca > ba || (ca === ba && preferred && c.name === preferred && best.name !== preferred)) best = c;
    }
    return best;
  }
  let chain = Promise.resolve();
  function enqueue(fn) {
    const task = chain.then(fn);
    chain = task.catch(() => {}); // Keep subsequent work live; the caller handles its own failure.
    return task;
  }
  function disarm(notify = true) {
    if (!oneshot) return;
    const prev = oneshot;
    oneshot = null;
    if (notify) send(probes.get(prev.pane)?.socket, { type: "disarm_return" });
    if (prev.win && typeof mux.border === "function") Promise.resolve(mux.border(prev.win, "")).catch(() => {});
  }
  async function scan() { panes = await mux.panes(); }
  async function tuckDocked(win) {
    const docked = panes.find(row => row.sidebar && !home(row.session) && row.win === win);
    if (!docked || typeof mux.tuck !== "function") return;
    disarm();
    await mux.tuck(docked, panes);
    await scan();
  }
  // Keep an open desktop sidebar pinned to the left when the user switches windows or sessions
  // via tmux tabs/keys instead of leaving it stranded in the previous window — and auto-tuck
  // it whenever a narrow (mobile) client lands on the docked window so phones get 100% width.
  async function follow(prefer = {}) {
    if (typeof mux.slide !== "function") return false;
    const side = panes.find(p => p.sidebar && !home(p.session));
    if (!side) return false;
    const attached = await mux.clients();
    const narrowHere = attached.some(c => c.width < 115 && c.win === side.win);
    const wideHere = attached.some(c => c.width >= 115 && c.win === side.win);
    const narrowArrived = narrowHere && prefer.pane !== side.pane &&
      (prefer.client ? attached.some(c => c.name === prefer.client && c.width < 115 && c.win === side.win) : prefer.win === side.win);
    if (wideHere && !narrowArrived) return false;
    const wide = attached.filter(c => c.width >= 115 && !home(c.session) && c.win !== side.win);
    const by = fn => {
      const list = wide.filter(fn);
      return list.length ? pickClient(list) : undefined;
    };
    const client = !narrowHere ? (
      (prefer.client && by(c => c.name === prefer.client)) ||
      (prefer.pane && by(c => c.pane === prefer.pane)) ||
      (prefer.win && by(c => c.win === prefer.win)) ||
      pickClient(wide)
    ) : pickClient(wide);
    if (client) {
      const target = panes.find(p => p.pane === client.pane && !p.sidebar) ?? host(panes, client.win);
      if (!target) return false;
      disarm();
      try {
        await mux.slide(client, side, target, true, panes);
      } catch {
        return false;
      }
      await scan();
      send(probes.get(target.pane)?.socket, { type: "seen" });
      await publish(side.pane, target.pane);
      return true;
    }
    if (narrowHere && prefer.pane !== side.pane && typeof mux.tuck === "function") {
      disarm();
      try {
        await mux.tuck(side, panes);
      } catch {
        return false;
      }
      await scan();
      await publish();
      return true;
    }
    return false;
  }
  async function publish(focus, select) {
    const { items, tones, ready } = aggregate(panes, probes);
    const changes = new Map();
    for (const p of panes) if (tones.has(p.win) && tones.get(p.win) !== p.tone) changes.set(p.win, tones.get(p.win));
    await mux.options(changes, ready, previous);
    previous = ready;
    for (const p of panes) if (changes.has(p.win)) p.tone = changes.get(p.win);
    const snapshot = { type: "snapshot", items, ready };
    const attached = views.size ? await mux.clients() : [];
    for (const [socket, pane] of views) {
      const side = panes.find(p => p.pane === pane && p.sidebar && !home(p.session));
      send(socket, { ...snapshot, select: pane === focus ? select : undefined, liveVersion, search: searches.get(pane),
        mode: side ? "sidebar" : "fullscreen", hostWin: side?.win,
        activePane: side && host(panes, side.win)?.pane,
        replying: side && oneshot?.side === side.pane ? oneshot.pane : undefined,
        focused: side ? side.active : attached.some(c => c.pane === pane) });
      searches.delete(pane);
    }
    return snapshot;
  }
  function finish(id, ok, error) {
    const job = pending.get(id);
    pending.delete(id);
    clearTimeout(job.timer);
    send(job.view, { type: "reply_ack", ok, error: ok ? undefined : oneLine(error || "Reply failed").slice(0, 160) });
  }
  async function command(socket, m) {
    if (m.type === "history") { void history(socket, m); return; }
    await scan();
    if (m.type === "status") return send(socket, await publish());
    if (m.type === "hook") {
      if (m.event === "pane-focus-in" && oneshot && m.pane !== oneshot.pane) disarm();
      if (m.event === "pane-focus-in" && panes.some(p => p.pane === m.pane && p.active)) send(probes.get(m.pane)?.socket, { type: "seen" });
      if (m.event === "pane-focus-in" && await follow({ pane: m.pane })) return send(socket, { type: "ok" });
      await publish();
      return send(socket, { type: "ok" });
    }
    const clients = await mux.clients();
    const view = views.get(socket);
    if (m.type === "watch" && validPane(m.pane)) {
      views.set(socket, m.pane);
      const attached = clients.find(c => c.pane === m.pane);
      const side = panes.find(p => p.pane === m.pane && p.sidebar);
      return publish(m.pane, side ? host(panes, side.win)?.pane : attached && await mux.last(attached));
    }
    if (m.type === "open" || m.type === "toggle" || m.type === "search") {
      const client = m.client ? clients.find(c => c.name === m.client) :
        clients.length === 1 ? clients[0] : pickClient(clients.filter(c => c.pane === m.pane));
      if (!client) throw new Error("No matching tmux client");
      if (client.width >= 115) sidebarClient = client.name;
      disarm();
      const { view, select } = await mux.toggle(client, panes, m.type !== "toggle", clients);
      if (view && m.type === "search") searches.set(view, String(m.query ?? "").slice(0, 256));
      else if (view) searches.delete(view);
      await scan();
      await publish(view, select);
      return send(socket, { type: "ok" });
    }
    const side = panes.find(p => p.pane === view && p.sidebar && !home(p.session));
    const client = pickClient(clients.filter(c => c.pane === view && (side ? (m.type === "back" || c.width >= 115) : home(c.session))));
    if (!view || !client) throw new Error("Home is no longer active");
    if (side && client.width >= 115) sidebarClient = client.name;
    if (m.type === "back") {
      disarm();
      if (side) await mux.tuck(side, panes);
      else await mux.back(client, panes);
      await scan();
      return publish();
    }
    if (m.type === "revive") {
      if (!m.fork && liveFiles().includes(m.path)) throw new Error("Session is already live");
      const target = await mux.revive(client, panes, m);
      disarm();
      if (side) await mux.tuck(side, panes);
      await mux.jump(client, target);
      await scan();
      return publish();
    }
    const p = panes.find(row => row.pane === m.id);
    const probe = probes.get(m.id);
    if (!p || p.sidebar || home(p.session) || (!probe && p.command !== "pi") || probe?.state.sessionId !== m.sessionId) {
      await publish();
      throw new Error("Session changed");
    }
    switch (m.type) {
      case "preview":
        if (side) return;
        send(socket, { type: "preview", id: p.pane, lines: trimPreview(await mux.capture?.(p.pane)) });
        break;
      case "enter":
        disarm();
        if (side) {
          await mux.tuck(side, panes);
          if (client.win !== p.win || client.pane !== p.pane) await mux.jump(client, p.pane);
        } else {
          await tuckDocked(p.win);
          await mux.jump(client, p.pane);
        }
        send(probe?.socket, { type: "seen" });
        await scan();
        await publish();
        break;
      case "peek": case "focus": case "jump": case "quick":
        if (m.type === "peek" && !side) return;
        disarm();
        if (side) await mux.slide(client, side, p, m.type !== "peek", panes);
        else {
          await tuckDocked(p.win);
          await mux.jump(client, p.pane);
        }
        if (m.type !== "peek") send(probe?.socket, { type: "seen" });
        if (m.type === "quick" && side) {
          if (probe?.state.canReturn) {
            oneshot = { pane: p.pane, win: p.win, side: side.pane, client: client.name };
            send(probe.socket, { type: "arm_return" });
            if (typeof mux.border === "function") await Promise.resolve(mux.border(p.win, "fg=#f9e2af")).catch(() => {});
          } else {
            send(socket, { type: "error", error: "Run /reload in Pi once for auto-return" });
          }
        }
        await scan();
        await publish();
        break;
      case "later": case "parked": case "restore": {
        disarm();
        const restore = m.type === "restore";
        const index = panes.indexOf(p);
        const after = panes.slice(index + 1), before = panes.slice(0, index);
        const isPi = row => row.win !== p.win && !row.sidebar && !home(row.session) &&
          (probes.has(row.pane) || row.command === "pi");
        // When triaging inside Later/Parked (e.g. pressing p in Later), stay on the adjacent item
        // in that same shelf (preferring next, then previous) so the section stays open.
        const sameShelf = !restore && shelved(p.session)
          ? [...after, ...before.slice().reverse()].find(row => isPi(row) && row.session === p.session)
          : undefined;
        const next = sameShelf ?? [...after, ...before].find(row => isPi(row) && !shelved(row.session));
        const onMovedWin = side?.win === p.win;
        await mux.move(p, panes, m.type, next, client);
        await scan();
        if (restore && side) {
          await mux.slide((await mux.clients()).find(c => c.name === client.name), panes.find(row => row.pane === view),
            panes.find(row => row.pane === p.pane), false, panes);
          await scan();
        }
        await publish(view, restore ? p.pane : (sameShelf || onMovedWin) ? next?.pane : undefined);
        break;
      }
      case "reply": {
        if (!probe || !validText(m.text)) throw new Error("Invalid reply");
        const id = randomUUID();
        if (!send(probe.socket, { type: "reply", id, text: m.text })) throw new Error("Pi disconnected");
        const timer = setTimeout(() => enqueue(() => {
          if (pending.has(id)) finish(id, false, "No acknowledgement; check Pi before retrying");
        }), 10000);
        pending.set(id, { view: socket, target: probe.socket, timer });
        break;
      }
      default: throw new Error("Unknown action");
    }
  }

  function attach(socket) {
    let pane;
    socket.on("error", () => socket.destroy());
    receive(socket, m => enqueue(async () => {
      if (m.type === "probe") {
        const state = probeState(m);
        if (pane && (pane !== m.pane || probes.get(pane)?.socket !== socket)) return socket.destroy();
        if (!pane) {
          await scan();
          pane = m.pane;
          probes.get(pane)?.socket.destroy();
        }
        const sessionFile = typeof m.sessionFile === "string" ? m.sessionFile : "";
        if (sessionFile !== (probes.get(pane)?.sessionFile || "")) liveVersion++;
        probes.set(pane, { socket, state, sessionFile });
        await publish();
      } else if (pane) {
        if (m.type === "reply_ack" && pending.get(m.id)?.target === socket) finish(m.id, m.ok === true, m.error);
        if (m.type === "rename" && probes.get(pane)?.socket === socket) {
          probes.get(pane).state.name = oneLine(m.name).slice(0, 128);
          await publish();
        }
        if (m.type === "return_home" && probes.get(pane)?.socket === socket && oneshot?.pane === pane) {
          const prev = oneshot;
          disarm(false);
          await scan();
          const side = panes.find(row => row.pane === prev.side && row.sidebar && !home(row.session));
          const p = panes.find(row => row.pane === pane);
          const client = side && (await mux.clients()).find(c => c.name === prev.client && c.win === side.win && c.width >= 115);
          if (side && p && client && side.win === p.win) {
            await mux.slide(client, side, p, false, panes);
            await scan();
            await publish(side.pane, p.pane);
          } else await publish();
        }
      } else await command(socket, m);
    }).catch(error => send(socket, { type: "error", error: oneLine(error.message).slice(0, 180) })));
    socket.once("close", () => enqueue(async () => {
      const viewPane = views.get(socket);
      views.delete(socket);
      queries.delete(socket);
      if (oneshot && (oneshot.pane === pane || oneshot.side === viewPane)) disarm(false);
      for (const [id, job] of pending) {
        if (job.target === socket || job.view === socket) finish(id, false, "Disconnected; check Pi before retrying");
      }
      if (probes.get(pane)?.socket !== socket) return;
      if (probes.get(pane).sessionFile) liveVersion++;
      probes.delete(pane);
      await scan();
      await publish();
    }).catch(error => console.error(error.message)));
  }
  function notify(line = "") {
    const parts = line.split(" ");
    const prefer = parts[0] === "%client-session-changed" ? { client: parts[1] } :
      parts[0] === "%session-window-changed" ? { win: parts[2] } : {};
    if (pendingFollow) { Object.assign(pendingFollow, prefer); return; }
    pendingFollow = { ...prefer };
    enqueue(async () => {
      const hint = pendingFollow;
      pendingFollow = null;
      await scan();
      if (!await follow(hint)) await publish();
    }).catch(error => console.error(error.message));
  }
  const refresh = () => enqueue(async () => { await scan(); if (!await follow()) return publish(); });
  return { attach, notify, refresh, close: () => { disarm(); recall.close?.(); return mux.close?.(); } };
}

export async function daemon() {
  const { server, socket } = paths();
  // Linux abstract sockets disappear even on SIGKILL. Only the lock holder can
  // remove a stale filesystem socket left by a crashed daemon.
  const lock = createServer(peer => peer.destroy());
  try {
    lock.listen(`\0pi-home-${process.getuid()}-${hash(server)}`);
    await once(lock, "listening");
  } catch (error) {
    if (error.code === "EADDRINUSE") return;
    throw error;
  }
  let service;
  const recall = recallService();
  service = hub(tmux(server, line => service?.notify(line)), recall);
  process.once("exit", () => service.close());
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => process.exit(0));
  const listener = createServer(service.attach);
  // tmux may leave the inode behind. Observe EOF without attaching a client.
  const lifetime = createConnection(server);
  lifetime.once("data", () => lifetime.destroy()); // Shutdown notice precedes EOF.
  lifetime.once("error", () => lifetime.destroy());
  lifetime.once("close", () => process.exit(0));
  let watcher;
  try {
    watcher = watch(server, event => { if (event === "rename") process.exit(0); });
    await service.refresh();
    rmSync(socket, { force: true });
    listener.listen(socket);
    await once(listener, "listening");
    recall.start();
  } catch (error) {
    await service.close();
    watcher?.close();
    lifetime.destroy();
    lock.close();
    throw error;
  }
  process.once("exit", () => rmSync(socket, { force: true }));
}
