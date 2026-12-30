import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import { setImmediate as settle } from "node:timers/promises";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { aggregate, hub, trimPreview } from "../src/daemon.mjs";
import { paths, send } from "../src/ipc.mjs";
import extension from "../src/extension.ts";

const pane = { pane: "%7", session: "work", win: "@1", index: "2", name: "app", command: "node", tone: "" };
const probe = { type: "probe", pane: "%7", sessionId: "abc", kind: "stopped" };
function temp(t) {
  mkdirSync(".scratch", { recursive: true });
  const dir = mkdtempSync(resolve(".scratch/d-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("server socket identity ignores tmux PID/index; secure directory", t => {
  const home = temp(t);
  const a = paths("/x/a,123,0", home);
  assert.equal(a.socket, paths("/x/a,233,2", home).socket);
  assert.notEqual(a.socket, paths("/x/b,123,0", home).socket);
  assert.equal(statSync(dirname(a.socket)).mode & 0o777, 0o700);
  assert.throws(() => paths("", home), /tmux/);
});

test("tmux title beats aside and probe names, generic names use probe or directory; sidebar excluded", () => {
  for (const [winName, name, expected] of [
    ["4pr", "aside:aside-3", "4pr"], ["4pr", "other", "4pr"], ["pi", "gate", "gate"],
    ["BASH", "aside:aside-3", "checkout"], ["", "", "checkout"], ["π", "other", "π"],
  ]) {
    const probes = new Map([[pane.pane, { state: { ...probe, name } }]]);
    const { items } = aggregate([{ ...pane, winName, cwd: "/work/checkout" },
      { ...pane, pane: "%8", command: "pi", sidebar: true }], probes);
    assert.deepEqual(items.map(t => t.name), [expected]);
  }
});

test("tone precedence, Day-0, Later, quiet and read watermark", () => {
  const states = ["working", "stopped", "asked", "error", "prompt", "error", "quiet"];
  const panes = states.map((_, i) => ({ ...pane, pane: `%${i}`, session: i === 5 ? "@later" : "desk", win: i >= 5 ? "@2" : "@1" }));
  panes.push({ ...pane, command: "pi" });
  const probes = new Map(states.map((kind, i) => [`%${i}`, { state: { kind, seen: true } }]));
  const { items, ready, tones } = aggregate(panes, probes);
  assert.equal(ready, "3 ready");
  assert.equal(tones.get("@1"), "error");
  assert.equal(tones.get("@2"), "");
  assert.equal(items[1].group, "turn");
  assert.equal(items[5].group, "later");
  assert.equal(items[6].group, "quiet");
  assert.equal(items[7].action, "live · /reload for rich status");
});

class Peer extends EventEmitter {
  writable = true;
  messages = [];
  setEncoding() {}
  write(data) { this.messages.push(JSON.parse(data)); }
  post(data) { this.emit("data", JSON.stringify(data) + "\n"); }
  destroy() { this.writable = false; this.destroyed = true; }
  get last() { return this.messages.at(-1); }
}

test("trimPreview strips only empty input boxes and keeps 40 ANSI lines of up to 800 characters", () => {
  const color = text => `\x1b[38;2;42;61;77m${text}\x1b[0m`;
  const lines = ["╭─ main ─╮", "│        │", "╰━━━━━━━━╯", "   "];
  for (const tail of [lines, lines.map(color)]) {
    assert.deepEqual(trimPreview([color("Hi"), color("  "), "", "there", "", ...tail].join("\n")), [color("Hi"), "", "there"]);
  }
  const many = trimPreview(Array.from({ length: 50 }, (_, i) => i + "x".repeat(805)).join("\n"));
  assert.equal(many.length, 40);
  assert.equal(many[0], "10" + "x".repeat(798));
});

test("independent sidebar and fullscreen snapshots, peek previews Later and rejects after focus", async () => {
  const rows = [{ ...pane, last: true, command: "pi" }, { ...pane, pane: "%8", active: true, sidebar: true },
    { ...pane, pane: "%9", win: "@2", session: "@later", command: "pi" }];
  const clients = [{ name: "desk", pane: "%8", session: "work", width: 174 },
    { name: "phone", pane: "%10", session: "@pi-home-123abc", width: 54 }];
  const actions = [];
  const service = hub({ panes: () => rows, options() {}, clients: () => clients, last: () => "%7",
    capture: async pane => `line 1 for ${pane}\n╭─ main ─╮\n│        │\n╰━━━━━━━━╯\n`,
    slide(c, side, p, focus) { actions.push([c.name, side.pane, p.pane, focus]); },
    jump(c, p) { actions.push([c.name, p]); } });
  const watch = pane => {
    const view = new Peer();
    service.attach(view);
    view.post({ type: "watch", pane });
    return view;
  };
  const desk = watch("%8"), phone = watch("%10");
  await settle();
  assert.equal(desk.last.mode, "sidebar");
  assert.equal(desk.last.hostWin, "@1");
  assert.equal(desk.last.activePane, "%7");
  assert.equal(phone.last.mode, "fullscreen");
  assert.equal(phone.last.activePane, undefined);
  phone.post({ type: "preview", id: "%7" });
  await settle();
  assert.deepEqual(phone.last, { type: "preview", id: "%7", lines: ["line 1 for %7"] });
  assert.deepEqual(trimPreview("a\n\n\nb\n╭─ x ─╮\n│ hi │\n╰━━━╯\n").at(-2), "│ hi │");
  desk.post({ type: "peek", id: "%9" });
  phone.post({ type: "peek", id: "%7" });
  desk.post({ type: "peek", id: "%7" });
  phone.post({ type: "focus", id: "%7" });
  desk.post({ type: "focus", id: "%9" });
  await settle();
  clients[0].pane = "%9";
  desk.post({ type: "peek", id: "%7" });
  await settle();
  assert.match(desk.last.error, /no longer active/);
  assert.deepEqual(actions, [["desk", "%8", "%9", false], ["desk", "%8", "%7", false], ["phone", "%7"], ["desk", "%8", "%9", true]]);
});

test("queued refresh, probes and EOF wait for a pending slide and survive rejection", async () => {
  const gate = Promise.withResolvers(), events = [];
  const service = hub({
    async panes() { events.push("scan"); return [{ ...pane, command: "pi" }, { ...pane, pane: "%8", sidebar: true }]; },
    async clients() { return [{ pane: "%8", width: 130 }]; }, async options() {},
    async slide() { events.push("slide"); await gate.promise; }, close() { events.push("closed"); },
  });
  const view = new Peer(), source = new Peer();
  service.attach(view); service.attach(source);
  view.post({ type: "watch", pane: "%8" });
  view.post({ type: "peek", id: "%7" });
  source.post(probe);
  const ready = service.refresh();
  source.emit("close");
  await settle();
  assert.deepEqual(events, ["scan", "scan", "slide"]);
  gate.reject(new Error("Sidebar changed"));
  assert.equal((await ready).ready, "1 ready");
  assert.equal((await service.refresh()).ready, "");
  assert.deepEqual(view.messages[1], { type: "error", error: "Sidebar changed" });
  await service.close();
  assert.equal(events.at(-1), "closed");
});

test("replacement EOF cannot delete new probe, reply targets exact session/connection", async () => {
  const service = hub({ panes: () => [{ ...pane }], options() {}, clients: () => [{ pane: "%8", session: "@pi-home" }], last: () => "%7" });
  const [old, fresh, view, other] = Array.from({ length: 4 }, () => {
    const p = new Peer(); service.attach(p); return p;
  });
  old.post(probe);
  view.post({ type: "watch", pane: "%8" });
  await settle();
  assert.equal(view.last.select, "%7");
  fresh.post(probe);
  old.emit("close");
  assert.equal((await service.refresh()).ready, "1 ready");
  const reply = { type: "reply", text: "hello", id: "%7", sessionId: "abc" };
  view.post({ ...reply, sessionId: "wrong" });
  await settle();
  assert.match(view.last.error, /changed/);
  view.post({ ...reply, text: "bad\ntext" });
  await settle();
  assert.match(view.last.error, /Invalid/);
  view.post(reply);
  await settle();
  assert.equal(fresh.last.text, "hello");
  const ack = { type: "reply_ack", id: fresh.last.id, ok: true };
  other.post({ ...probe, pane: "%9" });
  other.post(ack);
  await settle();
  assert.notEqual(view.last.type, "reply_ack");
  fresh.post(ack);
  await settle();
  assert.deepEqual(view.last, { type: "reply_ack", ok: true });
  view.post(reply);
  fresh.emit("close");
  await settle();
  assert.match(view.messages.at(-2).error, /Disconnected/);
  assert.equal(view.last.ready, "");
  assert.deepEqual(view.last.items, []);
});

test("real extension socket, main activity filter, keyboard, busy delivery, reconnect", { timeout: 4000 }, async t => {
  const home = temp(t), original = process.env;
  process.env = Object.fromEntries(Object.entries(original).filter(([key]) => !key.startsWith("DSA_")));
  Object.assign(process.env, { HOME: home, TMUX: "/example,3,0", TMUX_PANE: "%7" });
  const server = createServer();
  const pi = new EventEmitter(), calls = [];
  let input, pending = false, recall;
  pi.registerCommand = (name, command) => { if (name === "recall") recall = command; };
  pi.events = new EventEmitter();
  const ctx = { hasUI: true, hasPendingMessages: () => pending,
    ui: { onTerminalInput(fn) { input = fn; return () => { input = null; }; } },
    sessionManager: { getSessionId: () => "abc", getSessionFile: () => "/sessions/live.jsonl",
      getBranch: () => [{ message: { role: "assistant", content: "done" } }] } };
  pi.sendUserMessage = (...args) => {
    calls.push(args);
    if (args[1]?.deliverAs === "followUp") pending = true;
    else queueMicrotask(() => pi.emit("before_agent_start", {}, ctx));
  };
  const peers = [];
  t.after(() => {
    pi.emit("session_shutdown");
    for (const peer of peers) peer.destroy();
    server.close();
    process.env = original;
  });
  server.listen(paths().socket);
  await once(server, "listening");
  extension(pi);
  async function accept() {
    const [peer] = await once(server, "connection");
    peers.push(peer);
    return peer;
  }
  async function next(peer) { return JSON.parse(String((await once(peer, "data"))[0])); }
  const initial = accept();
  pi.emit("session_start", {}, ctx);
  const a = await initial;
  const initialProbe = await next(a);
  assert.equal(initialProbe.kind, "stopped");
  assert.equal(initialProbe.sessionFile, "/sessions/live.jsonl");
  const commandPeer = accept();
  const request = recall.handler("  find this  ", ctx);
  const command = await commandPeer;
  assert.deepEqual(await next(command), { type: "search", pane: "%7", query: "find this" });
  send(command, { type: "ok" });
  await request;
  pi.events.emit("durable-subagents:activity", { sessionId: "other", working: 5 });
  input("x");
  assert.equal((await next(a)).seen, true);
  send(a, { type: "reply", text: "go", id: "one" });
  assert.equal((await next(a)).ok, true);
  pi.emit("agent_start", {}, ctx);
  assert.equal((await next(a)).kind, "working");
  const reconnect = accept();
  a.destroy();
  const b = await reconnect;
  assert.equal((await next(b)).action, "thinking");
  send(b, { type: "reply", text: "go on", id: "two" });
  assert.equal((await next(b)).ok, true);
  send(b, { type: "reply", text: "\x1b", id: "three" });
  assert.equal((await next(b)).ok, false);
  assert.deepEqual(calls, [["go", undefined], ["go on", { deliverAs: "followUp" }]]);
  pi.emit("session_shutdown");
  assert.equal(input, null);
  await once(b, "close");
  delete process.env.TMUX;
  let notice;
  await recall.handler("", { ui: { notify: text => { notice = text; } } });
  assert.match(notice, /inside tmux/);
});

test("search reaches a newly attached view once; pending and failed history never block Live or race probe replacement", async () => {
  const rows = [pane, { ...pane, pane: "%8", active: true, sidebar: true }];
  const clients = [{ name: "desk", pane: "%8", session: "work", width: 150 }];
  const gate = Promise.withResolvers(), calls = [], actions = [];
  const service = hub({ panes: () => rows, options() {}, clients: () => clients,
    toggle(client, list, open) { assert.equal(open, true); return { view: "%8", select: "%7" }; },
    slide() { actions.push("slide"); },
    revive(c, list, m) { actions.push([m.path, m.fork]); return "%11"; },
    tuck() { actions.push("tuck"); }, jump(c, target) { actions.push([c.name, target]); },
  }, {
    sync() { actions.push("sync"); },
    query(opts) {
      calls.push(opts);
      if (calls.length === 1) return gate.promise;
      if (opts.query === "bad") throw Error("sqlite failure");
      return [];
    },
  });
  const cli = new Peer(), view = new Peer(), source = new Peer();
  for (const peer of [cli, view, source]) service.attach(peer);
  source.post({ ...probe, sessionFile: "first.jsonl" });
  cli.post({ type: "search", client: "desk", query: "needle" });
  view.post({ type: "watch", pane: "%8" });
  await settle();
  assert.equal(cli.last.type, "ok");
  assert.equal(view.last.search, "needle");
  view.post({ type: "history", seq: 1, query: "", open: true });
  view.post({ type: "peek", id: "%7", sessionId: probe.sessionId });
  source.post({ ...probe, sessionFile: "second.jsonl" });
  await settle();
  assert.deepEqual(calls[0], { query: "", live: ["first.jsonl"], hideNoise: true, limit: 8 });
  assert.deepEqual(actions, ["sync", "slide"]);
  assert.equal(view.last.search, undefined);
  assert.equal(view.last.liveVersion, 2);
  gate.resolve([{ path: "second.jsonl" }]);
  await settle();
  assert.equal(view.last.type, "snapshot");
  view.post({ type: "history", seq: 2, query: "bad" });
  await settle();
  assert.deepEqual(calls[1].live, ["second.jsonl"]);
  assert.match(view.last.error, /History unavailable/);
  view.post({ type: "revive", path: "second.jsonl", fork: false });
  await settle();
  assert.match(view.last.error, /already live/);
  view.post({ type: "revive", path: "other.jsonl", fork: true });
  await settle();
  assert.deepEqual(actions.slice(2), [["other.jsonl", true], "tuck", ["desk", "%11"]]);
  clients[0].pane = "%7";
  view.post({ type: "revive", path: "other.jsonl", fork: false });
  await settle();
  assert.match(view.last.error, /no longer active/);
});

test("reply ack returns ok:false during compaction or when void sendUserMessage silently rejects", { timeout: 6000 }, async t => {
  const home = temp(t), original = process.env;
  process.env = Object.fromEntries(Object.entries(original).filter(([key]) => !key.startsWith("DSA_")));
  Object.assign(process.env, { HOME: home, TMUX: "/example-reject,3,0", TMUX_PANE: "%9" });
  const server = createServer();
  const pi = new EventEmitter();
  pi.events = new EventEmitter();
  // Mimic real Pi loader: returns void and swallows rejection internally without starting a run.
  pi.sendUserMessage = () => { Promise.reject(new Error("rejected")).catch(() => {}); };
  const ctx = { hasUI: true, hasPendingMessages: () => false,
    ui: { onTerminalInput: () => () => {} },
    sessionManager: { getSessionId: () => "rej", getBranch: () => [] } };
  const peers = [];
  t.after(() => {
    pi.emit("session_shutdown");
    for (const peer of peers) peer.destroy();
    server.close();
    process.env = original;
  });
  server.listen(paths().socket);
  await once(server, "listening");
  extension(pi);
  const accepted = once(server, "connection");
  pi.emit("session_start", {}, ctx);
  const [peer] = await accepted;
  peers.push(peer);
  async function next() { return JSON.parse(String((await once(peer, "data"))[0])); }
  await next(); // initial probe
  // 1) Compaction active -> immediate ok:false
  pi.emit("session_before_compact", {}, ctx);
  send(peer, { type: "reply", id: "c1", text: "wait" });
  const compactAck = await next();
  assert.equal(compactAck.ok, false);
  assert.match(compactAck.error, /Compaction/);
  pi.emit("session_compact", {}, ctx);
  // 2) Void sendUserMessage silently fails -> timeout -> ok:false
  send(peer, { type: "reply", id: "r1", text: "ship it" });
  const rejectAck = await next();
  assert.equal(rejectAck.ok, false);
  assert.match(rejectAck.error, /did not accept/i);
});

test("docked desktop sidebar follows manual window/session switch, ignores tucked, mobile, and busy desktop", async () => {
  const rows = [
    { ...pane, pane: "%1", win: "@1", session: "work", command: "pi" },
    { ...pane, pane: "%2", win: "@2", session: "work", command: "pi" },
    { ...pane, pane: "%8", win: "@1", session: "work", sidebar: true, active: true },
  ];
  const clients = [
    { name: "desk", session: "work", win: "@2", pane: "%2", width: 174 },
    { name: "phone", session: "work", win: "@2", pane: "%2", width: 53 },
  ];
  const slides = [];
  const service = hub({
    panes: () => rows,
    clients: () => clients,
    options() {},
    slide(c, side, target, focus) {
      slides.push([c.name, side.pane, target.pane, focus]);
      side.win = target.win;
      side.session = target.session;
    },
  });
  const view = new Peer(), hookPeer = new Peer();
  service.attach(view); service.attach(hookPeer);
  view.post({ type: "watch", pane: "%8" });
  await settle();

  // 1) Coalesced control-mode events follow desktop client to @2 keeping focus on %2.
  service.notify("%session-window-changed $0 @2");
  service.notify("%client-session-changed desk $0 work");
  await settle();
  assert.deepEqual(slides, [["desk", "%8", "%2", true]]);
  assert.equal(view.last.hostWin, "@2");
  assert.equal(view.last.select, "%2");

  // 2) If another desktop client is still viewing side.win (@2), do not steal sidebar.
  clients.push({ name: "desk2", session: "work", win: "@1", pane: "%1", width: 174 });
  service.notify("%session-window-changed $0 @1");
  await settle();
  assert.equal(slides.length, 1);

  // 3) Once no desktop client remains on @2, pane-focus-in hook also follows to @1.
  clients[0].win = "@1"; clients[0].pane = "%1";
  hookPeer.post({ type: "hook", event: "pane-focus-in", pane: "%1" });
  await settle();
  assert.deepEqual(slides, [["desk", "%8", "%2", true], ["desk", "%8", "%1", true]]);

  // 4) Tucked sidebar (@pi-home) never auto-reopens when switching windows.
  rows[2].session = "@pi-home"; rows[2].win = "@9";
  clients[0].win = "@2"; clients[0].pane = "%2"; clients.pop();
  service.notify("%session-window-changed $0 @2");
  await settle();
  assert.equal(slides.length, 2);

  // 5) Only mobile client (< 115 cols) switching windows never drags desktop sidebar.
  rows[2].session = "work"; rows[2].win = "@1";
  clients.shift(); // remove desktop client, leaving only 53-col phone on @2
  service.notify("%session-window-changed $0 @2");
  await settle();
  assert.equal(slides.length, 2);
});

test("quick reply arms probe, returns to sidebar on input or empty-editor Esc, disarms on focus change", async t => {
  // Part A: extension.ts arm_return / input / Esc handling
  const dir = temp(t), original = process.env;
  process.env = Object.fromEntries(Object.entries(original).filter(([k]) => !k.startsWith("DSA_")));
  Object.assign(process.env, { HOME: dir, TMUX: "/example-quick,3,0", TMUX_PANE: "%7" });
  const server = createServer();
  const pi = new EventEmitter();
  pi.events = new EventEmitter();
  let onInput, editorText = "";
  const statuses = [];
  const ctx = { hasUI: true,
    ui: { onTerminalInput: fn => { onInput = fn; return () => { onInput = null; }; },
      getEditorText: () => editorText, setStatus: (k, v) => statuses.push([k, v]) },
    sessionManager: { getSessionId: () => "q1", getBranch: () => [] } };
  const peers = [];
  t.after(() => {
    pi.emit("session_shutdown");
    for (const peer of peers) peer.destroy();
    server.close();
    process.env = original;
  });
  server.listen(paths().socket);
  await once(server, "listening");
  extension(pi);
  const accepted = once(server, "connection");
  pi.emit("session_start", {}, ctx);
  const [peer] = await accepted;
  peers.push(peer);
  const next = async () => JSON.parse(String((await once(peer, "data"))[0]));
  const firstProbe = await next();
  assert.equal(firstProbe.canReturn, true);
  const tick = () => new Promise(r => setTimeout(r, 20));
  // Arm -> sets Pi status; non-empty editor Esc is NOT consumed; empty editor CSI-u Esc IS consumed and clears status.
  send(peer, { type: "arm_return" });
  await tick();
  assert.deepEqual(statuses.at(-1), ["pi-home", "↵ back to Home · Esc cancel"]);
  editorText = "draft";
  assert.equal(onInput("\x1b"), undefined);
  editorText = "";
  const retEsc = next();
  assert.deepEqual(onInput("\x1b[27u"), { consume: true });
  assert.equal((await retEsc).type, "return_home");
  assert.deepEqual(statuses.at(-1), ["pi-home", undefined]);
  // Now disarmed: subsequent empty Esc is NOT consumed.
  assert.equal(onInput("\x1b"), undefined);
  // Arm -> interactive input returns home and clears status; disarm_return clears status.
  send(peer, { type: "arm_return" });
  await tick();
  const retSend = next();
  pi.emit("input", { source: "interactive", text: "ship it" }, ctx);
  assert.equal((await retSend).type, "return_home");
  assert.deepEqual(statuses.at(-1), ["pi-home", undefined]);
  send(peer, { type: "arm_return" });
  send(peer, { type: "disarm_return" });
  await tick();
  assert.equal(onInput("\x1b"), undefined);
  assert.deepEqual(statuses.at(-1), ["pi-home", undefined]);

  // Part B: hub quick -> amber border + return_home restores border; enter -> tucks sidebar full-width
  const rows = [
    { ...pane, pane: "%7", win: "@1", session: "work", command: "pi" },
    { ...pane, pane: "%9", win: "@2", session: "work", command: "pi" },
    { ...pane, pane: "%8", win: "@1", session: "work", sidebar: true, active: true },
  ];
  const clients = [{ name: "desk", session: "work", win: "@1", pane: "%8", width: 174 }];
  const slides = [], borders = [], tucks = [], jumps = [];
  const service = hub({
    panes: () => rows, clients: () => clients, options() {}, last() {},
    border(win, style) { borders.push([win, style]); },
    tuck(side) { tucks.push(side.pane); side.session = "@pi-home"; side.win = "@0"; },
    jump(c, target) { jumps.push([c.name, target]); },
    slide(c, side, target, focus) {
      slides.push([target.pane, focus]);
      side.active = !focus;
      target.active = focus;
      clients[0].pane = focus ? target.pane : side.pane;
    },
  });
  const view = new Peer(), pSock = new Peer(), hookPeer = new Peer();
  service.attach(view); service.attach(pSock); service.attach(hookPeer);
  pSock.post({ ...probe, canReturn: true });
  view.post({ type: "watch", pane: "%8" });
  await settle();
  view.post({ type: "quick", id: "%7", sessionId: "abc" });
  await settle();
  assert.deepEqual(slides, [["%7", true]]);
  assert.deepEqual(borders, [["@1", "fg=#f9e2af"]]);
  assert.equal(pSock.last.type, "arm_return");
  assert.equal(view.last.replying, "%7");
  // pane-focus-in on the target Pi itself must NOT disarm oneshot.
  hookPeer.post({ type: "hook", event: "pane-focus-in", pane: "%7" });
  await settle();
  assert.equal(view.last.replying, "%7");
  // Probe sends return_home -> slides focus back to sidebar, restores border, clears replying.
  pSock.post({ type: "return_home" });
  await settle();
  assert.deepEqual(slides, [["%7", true], ["%7", false]]);
  assert.deepEqual(borders, [["@1", "fg=#f9e2af"], ["@1", ""]]);
  assert.equal(view.last.replying, undefined);
  assert.equal(view.last.focused, true);
  // Focusing sidebar via hook disarms a pending quick reply and restores border.
  view.post({ type: "quick", id: "%7", sessionId: "abc" });
  await settle();
  clients[0].pane = "%8";
  hookPeer.post({ type: "hook", event: "pane-focus-in", pane: "%8" });
  await settle();
  assert.equal(pSock.last.type, "disarm_return");
  assert.deepEqual(borders.at(-1), ["@1", ""]);
  assert.equal(view.last.replying, undefined);
  // Enter -> tucks sidebar and jumps full-width to chosen target window.
  view.post({ type: "enter", id: "%9" });
  await settle();
  assert.deepEqual(tucks, ["%8"]);
  assert.deepEqual(jumps, [["desk", "%9"]]);

  // Mobile fullscreen Enter into a window with a docked desktop sidebar tucks it first!
  rows[2].session = "work"; rows[2].win = "@2";
  rows.push({ ...pane, pane: "%10", win: "@9", session: "@pi-home-0123456789abcdef", active: true });
  clients.length = 0;
  clients.push({ name: "phone", session: "@pi-home-0123456789abcdef", win: "@9", pane: "%10", width: 53 });
  const mView = new Peer();
  service.attach(mView);
  mView.post({ type: "watch", pane: "%10" });
  await settle();
  mView.post({ type: "enter", id: "%9" });
  await settle();
  assert.deepEqual(tucks, ["%8", "%8"]);
  assert.deepEqual(jumps.at(-1), ["phone", "%9"]);

  // Direct narrow attach/switch onto a window with a docked sidebar auto-tucks it via follow().
  rows[2].session = "work"; rows[2].win = "@2";
  clients[0] = { name: "phone", session: "work", win: "@2", pane: "%9", width: 53 };
  service.notify("%client-session-changed phone $0 work");
  await settle();
  assert.deepEqual(tucks, ["%8", "%8", "%8"]);
});

test("multi-desktop clients pick the active/opening smaller client instead of the first listed large client", async () => {
  const rows = [
    { ...pane, pane: "%1", win: "@1", session: "work", command: "pi", active: false, last: true },
    { ...pane, pane: "%2", win: "@2", session: "work", command: "pi", active: true },
    { ...pane, pane: "%8", win: "@1", session: "work", sidebar: true, active: true },
  ];
  // Large monitor listed FIRST (older activity); small MacBook Pro listed SECOND (newer activity / opener).
  const clients = [
    { name: "big", session: "work", win: "@1", pane: "%8", width: 222, height: 47, winHeight: 46, activity: 100 },
    { name: "small", session: "work", win: "@1", pane: "%8", width: 174, height: 41, winHeight: 40, activity: 100 },
  ];
  const slides = [], toggles = [];
  const service = hub({
    panes: () => rows,
    clients: () => clients,
    options() {},
    toggle(c) { toggles.push(c.name); return { view: "%8", select: "%1" }; },
    slide(c, side, target, focus) {
      slides.push([c.name, c.width, c.winHeight, target.pane, focus]);
      side.win = target.win;
      for (const cl of clients) { cl.win = target.win; cl.pane = focus ? target.pane : side.pane; }
    },
  });
  const view = new Peer(), cli = new Peer();
  service.attach(view); service.attach(cli);
  view.post({ type: "watch", pane: "%8" });
  await settle();

  // 1) Small opens Home (same-second activity tie -> sidebarClient tiebreaker picks "small").
  cli.post({ type: "toggle", client: "small" });
  await settle();
  view.post({ type: "peek", id: "%2" });
  await settle();
  assert.deepEqual(slides.at(-1), ["small", 174, 40, "%2", false]);

  // 2) Later, big becomes strictly more recently active -> peek switches to "big" (222x46).
  clients[0].activity = 200;
  view.post({ type: "peek", id: "%1" });
  await settle();
  assert.deepEqual(slides.at(-1), ["big", 222, 46, "%1", false]);

  // 3) Small becomes active again + manual window switch follow() & /recall without client name pick "small".
  clients[1].activity = 300;
  for (const cl of clients) { cl.win = "@2"; cl.pane = "%2"; }
  service.notify("%session-window-changed $0 @2");
  await settle();
  assert.deepEqual(slides.at(-1), ["small", 174, 40, "%2", true]);

  cli.post({ type: "search", pane: "%2", query: "hi" });
  await settle();
  assert.equal(toggles.at(-1), "small");
});

test("parked sessions are muted from ready count and support park/later/restore moves", async () => {
  const probes = new Map([
    ["%1", { state: { kind: "stopped", seen: false, sessionId: "s1" } }],
    ["%2", { state: { kind: "stopped", seen: false, sessionId: "s2" } }],
    ["%3", { state: { kind: "error", seen: false, sessionId: "s3" } }],
  ]);
  const rows = [
    { ...pane, pane: "%1", win: "@1", session: "work", command: "pi" },
    { ...pane, pane: "%2", win: "@2", session: "@later", command: "pi" },
    { ...pane, pane: "%3", win: "@3", session: "@parked", command: "pi" },
  ];
  const { items, tones, ready } = aggregate(rows, probes);
  assert.equal(ready, "1 ready");
  assert.equal(tones.get("@1"), "turn");
  assert.equal(tones.get("@2"), "");
  assert.equal(tones.get("@3"), "");
  assert.deepEqual(items.map(i => [i.id, i.group, i.ready]), [
    ["%1", "turn", true],
    ["%2", "later", false],
    ["%3", "parked", false],
  ]);

  // Parking from Later stays on the adjacent Later item instead of jumping back to main and collapsing Later.
  const live = [
    { ...pane, pane: "%1", win: "@1", session: "work", command: "pi" },
    { ...pane, pane: "%2", win: "@2", session: "@later", command: "pi" },
    { ...pane, pane: "%3", win: "@3", session: "@later", command: "pi" },
    { ...pane, pane: "%4", win: "@4", session: "@later", command: "pi" },
    { ...pane, pane: "%8", win: "@4", session: "@later", sidebar: true, active: true },
  ];
  const clients = [{ name: "desk", session: "@later", win: "@4", pane: "%8", width: 174, height: 41, winHeight: 40, activity: 100 }];
  const moved = [];
  const service = hub({
    panes: () => live,
    clients: () => clients,
    options() {},
    move(target, _list, kind, next) {
      moved.push([target.pane, kind, next?.pane]);
      target.session = kind === "parked" ? "@parked" : "@later";
      if (next) {
        live[4].win = next.win; live[4].session = next.session;
        clients[0].win = next.win; clients[0].session = next.session;
      }
    },
  });
  const view = new Peer();
  service.attach(view);
  view.post({ type: "watch", pane: "%8" });
  await settle();
  // Park last Later item (%4) -> lands on previous Later item (%3), keeping Later open.
  view.post({ type: "parked", id: "%4" });
  await settle();
  assert.deepEqual(moved.at(-1), ["%4", "parked", "%3"]);
  assert.equal(view.last.select, "%3");
  // Park first Later item (%2) -> lands on next Later item (%3).
  live[4].win = "@2"; clients[0].win = "@2";
  view.post({ type: "parked", id: "%2" });
  await settle();
  assert.deepEqual(moved.at(-1), ["%2", "parked", "%3"]);
  assert.equal(view.last.select, "%3");
  // Park final remaining Later item (%3) -> falls back to regular session (%1).
  view.post({ type: "parked", id: "%3" });
  await settle();
  assert.deepEqual(moved.at(-1), ["%3", "parked", "%1"]);
  assert.equal(view.last.select, "%1");
});
