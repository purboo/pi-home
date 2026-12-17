import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { createConnection } from "node:net";
import { once } from "node:events";
import { bin, paths, send } from "../src/ipc.mjs";

delete process.env.TMUX;
delete process.env.TMUX_PANE;
delete process.env.DBUS_SESSION_BUS_ADDRESS;
if (process.argv[2] === "attach") {
  const { SERVER, COLS, SESSION } = process.env;
  execFileSync("stty", ["rows", "37", "cols", COLS], { stdio: "inherit", timeout: 2000 });
  execFileSync("tmux", ["-L", SERVER, "attach", "-t", SESSION], { stdio: "inherit", timeout: 40000 });
  process.exit(0);
}
mkdirSync(".scratch", { recursive: true });
const tmp = mkdtempSync(`${process.cwd()}/.scratch/s-`);
const name = `pi-home-test-${process.pid}`;
Object.assign(process.env, { HOME: tmp, TMUX_TMPDIR: tmp, XDG_CONFIG_HOME: tmp, XDG_DATA_HOME: tmp,
  PI_CODING_AGENT_DIR: `${tmp}/agent`, PI_RECALL_SESSIONS_DIR: `${tmp}/agent/sessions`, PI_RECALL_DB: `${tmp}/agent/recall/index.sqlite`,
  PATH: `${tmp}:${process.env.PATH}`,
  XDG_CACHE_HOME: tmp, XDG_STATE_HOME: tmp, TERM: "xterm-256color" });
const exec = (file, args, input) => execFileSync(file, args, { input, timeout: 5000, encoding: "utf8" }).trim();
const tm = (...args) => exec("tmux", ["-L", name, "-f", "/dev/null", ...args]);
const terminals = [], probes = [];
const clients = () => tm("list-clients", "-f", "#{==:#{client_control_mode},0}", "-F", "#{client_name} #{client_session} #{pane_id} #{client_width}");
const view = client => clients().split("\n").find(row => row.startsWith(client + " "))?.split(" ")[2];
const info = (pane, format) => tm("display-message", "-pt", pane, format);
const capture = pane => tm("capture-pane", "-pt", pane);
const location = pane => info(pane, "#S:#{window_id}:#{@pi_home_origin}");
async function until(test, label) {
  for (let i = 0; i < 60; ++i) {
    if (test()) return;
    await wait(50);
  }
  throw new Error(`${label}: ${clients()}\n${tm("list-panes", "-a", "-F", "#S #W #{pane_id} #{pane_width} #{@pi_home_origin} #{@pi_home_sidebar}")}`);
}
async function attach(session, cols) {
  const term = spawn("script", ["-qefc", "exec node test/smoke.mjs attach", "/dev/null"], {
    stdio: ["pipe", "ignore", "inherit"], env: { ...process.env, SERVER: name, SESSION: session, COLS: cols },
  });
  terminals.push(term);
  await until(() => clients().includes(` ${session} `), "attach");
  return clients().split("\n").find(row => row.includes(` ${session} `)).split(" ")[0];
}
let socket;
try {
  const dir = `${process.env.PI_RECALL_SESSIONS_DIR}/test`;
  mkdirSync(dir, { recursive: true });
  const archive = [{ type: "session", id: "closed", cwd: tmp }, ...["Find archivedneedle", "Solve the rendering issue"].map(content =>
    ({ type: "message", message: { role: "user", content } }))];
  for (const file of ["live", "closed"]) writeFileSync(`${dir}/${file}.jsonl`, archive.map(row => JSON.stringify(row)).join("\n"));
  writeFileSync(`${tmp}/pi`, '#!/bin/sh\nprintf "reopened %s %s\\n" "$1" "$2"\nexec sleep 60\n', { mode: 0o700 });
  tm("new-session", "-d", "-s", "main", "-n", "4pr", "sleep", "60");
  tm("new-session", "-d", "-s", "exp", "-n", "build", "sleep", "60");
  tm("new-session", "-d", "-s", "phone", process.execPath, "-e",
    'process.title="pi"; console.log("\\x1b[38;2;13;25;39m手机预览\\x1b[0m"); setTimeout(()=>{},60000)');
  tm("set", "-g", "renumber-windows", "on");
  tm("set", "-g", "base-index", "1");
  const env = tm("display-message", "-p", "#{socket_path},#{pid},0");
  const cli = (...args) => exec("env", [`TMUX=${env}`, bin, ...args]);
  socket = paths(env, tmp).socket;
  const picker = `bind g display-popup -E -w 50% -h 50% "tmux list-sessions -F '#S' | fzf --reverse --prompt='session> ' | xargs -r tmux switch-client -t"`;
  exec("tmux", ["-L", name, "source-file", "-"], exec(bin, ["tmux-snippet", "--with-config"], picker) + "\n");
  assert.match(tm("list-keys", "-T", "prefix"), /\bprefix\s+g\s+.*grep -Ev/);
  const desk = await attach("main", 174), phone = await attach("phone", 53);
  console.log(name, clients());
  assert.match(cli("status"), /reload for rich status/);
  async function probe(pane, state) {
    const peer = createConnection(socket);
    probes.push(peer);
    await once(peer, "connect");
    send(peer, { type: "probe", pane, sessionId: pane, ...state });
    return peer;
  }
  const reply = await probe("%0", { sessionFile: `${dir}/live.jsonl`, name: "aside:aside-3", kind: "stopped", text: "完成了。", percent: 42, canReturn: true });
  await probe("%1", { kind: "working", action: "running bash" });
  const status = () => info("%0", "#{E:window-status-format} #{@pi_home_ready}");
  await until(() => status().includes("1 ready"), "ready");
  assert.match(status(), /#f9e2af/);
  const seen = once(reply, "data");
  cli("hook", "pane-focus-in", "%0");
  assert.match(String((await seen)[0]), /seen/);
  terminals[0].stdin.write("\x02 ");
  await until(() => view(desk) !== "%0", "prefix+Space");
  const side = view(desk);
  const key = (...keys) => tm("send-keys", "-t", side, ...keys);
  await until(() => capture(side).includes("Esc hide"), "sidebar");
  assert.equal(info(side, "#S #{pane_left} #{pane_width} #{@pi_home_sidebar}"), "main 0 52 1");
  assert.match(capture(side), /▎ +4pr/);
  assert.doesNotMatch(capture(side), /aside|Reply/);
  // Quick-type (i): stays split with warm amber border, arms auto-return, and restores border on return.
  const armed = once(reply, "data");
  key("i");
  await until(() => view(desk) === "%0", "quick reply focuses Pi");
  await until(() => capture(side).includes("typing · ↵ send & back") && capture(side).includes("typing…"), "quick reply indicator");
  assert.equal(tm("show-options", "-wqv", "-t", "@0", "pane-active-border-style"), "fg=#f9e2af");
  assert.match(String((await armed)[0]), /arm_return/);
  send(reply, { type: "return_home" });
  await until(() => view(desk) === side, "quick reply returns to Home");
  assert.equal(tm("show-options", "-wqv", "-t", "@0", "pane-active-border-style"), "");
  assert.equal(info(side, "#S"), "main");
  cli("toggle", phone);
  const mobile = view(phone);
  await until(() => /╭─ .*Open ↗ ─╮[^]*╰─ tap box to open .*\[ Later \] ─╯/.test(capture(mobile)), "fullscreen live peek");
  await until(() => /38;2;13;25;39[^m]*m手机预览/.test(tm("capture-pane", "-ept", mobile)), "truecolor mobile capture");
  assert.equal(info(mobile, "#{pane_width}"), "53");
  assert.notEqual(side, mobile);
  console.log(clients(), "\n", capture(side).replace(/\n{3,}/g, "\n\n"));
  key("j");
  await until(() => info(side, "#S") === "exp" && view(desk) === side, "peek exp");
  assert.equal(info(side, "#{pane_width}"), "52");
  assert.equal(location("%0"), "main:@0:");
  assert.equal(location("%1"), "exp:@1:");
  key("Right");
  await until(() => view(desk) === "%1", "focus right");
  // First toggle while typing in Pi returns focus to the sidebar; second toggle tucks it.
  cli("toggle", desk);
  await until(() => view(desk) === side, "toggle returns focus to sidebar");
  assert.equal(info(side, "#S"), "exp");
  // Manual tmux tab/session switch while sidebar is open: sidebar follows and keeps focus on the clicked window.
  tm("new-window", "-d", "-t", "=exp:", "-n", "shell", "sleep", "60");
  tm("select-window", "-t", "=exp:shell");
  await until(() => info(side, "#S:#W") === "exp:shell", "sidebar follows same-session window switch");
  assert.notEqual(view(desk), side);
  tm("switch-client", "-c", desk, "-t", "=main:");
  await until(() => info(side, "#S") === "main", "sidebar follows cross-session switch");
  assert.equal(view(desk), "%0");
  assert.equal(view(phone), mobile);
  // Enter tucks sidebar and opens the selected Pi session at 100% full width.
  tm("switch-client", "-c", desk, "-t", "=exp:build");
  await until(() => info(side, "#S:#W") === "exp:build", "sidebar follows back to exp:build");
  cli("toggle", desk);
  await until(() => view(desk) === side, "re-focus sidebar before Enter");
  key("Enter");
  await until(() => info(side, "#S") === "@pi-home" && view(desk) === "%1", "Enter tucks sidebar full-width");
  assert.equal(info("%1", "#{pane_width}"), "174");
  tm("select-window", "-t", "=exp:shell");
  await wait(200);
  assert.equal(info(side, "#S"), "@pi-home");
  tm("kill-window", "-t", "=exp:shell");
  assert.equal(view(phone), mobile);
  tm("send-keys", "-t", mobile, "Escape");
  await until(() => view(phone) === "%2", "phone back");
  cli("toggle", phone);
  assert.equal(view(phone), mobile);
  // Mobile entering a window where the desktop sidebar is docked must tuck it so the phone gets 100% width.
  tm("switch-client", "-c", desk, "-t", "=main");
  cli("toggle", desk);
  await until(() => info(side, "#S") === "main", "re-dock sidebar in main for mobile enter check");
  tm("send-keys", "-t", mobile, "Up", "Up", "Enter");
  await until(() => view(phone) === "%0" && info(side, "#S") === "@pi-home", "mobile Enter tucks docked sidebar");
  assert.equal(info("%0", "#{pane_width}"), info("%0", "#{window_width}"));
  tm("switch-client", "-c", phone, "-t", "=phone");
  cli("toggle", phone);
  await until(() => view(phone) === mobile, "re-open mobile Home");
  tm("switch-client", "-c", desk, "-t", "=exp");
  console.log("174 sidebar → exp → focus → tuck, independent 53 fullscreen: OK");
  cli("open", desk);
  await until(() => /▎ +build .*\[ Later \]/.test(capture(side)), "selected WORKING");
  key("l");
  await until(() => location("%1") === "@later:@1:exp", "park docked WORKING");
  assert.equal(view(desk), side);
  assert.equal(view(phone), mobile);
  await until(() => capture(side).includes("Later (1)"), "Later counter");
  const restore = async (pane, origin) => {
    key("j", "j", "l", "j");
    await until(() => capture(side).includes("[ Restore ]"), "expand Later");
    await until(() => info(side, "#S") === "@later", "peek Later in right pane");
    key("l");
    await until(() => location(pane) === origin && info(side, "#S") === origin.split(":")[0], "restore and follow");
    await until(() => /▎ .*\[ Later \]/.test(capture(side)) && capture(side).includes("Later (0)"),
      "restored selection rendered");
    assert.equal(view(desk), side);
  };
  await restore("%1", "exp:@1:");
  key("k");
  await until(() => info(side, "#S") === "main", "peek main");
  await until(() => /▎ +4pr .*\[ Later \]/.test(capture(side)), "selected YOUR TURN");
  key("l");
  await until(() => location("%0") === "@later:@0:main", "park docked YOUR TURN");
  assert.equal(JSON.parse(cli("status")).ready, "");
  await restore("%0", "main:@0:");
  key("Escape");
  await until(() => info(side, "#S") === "@pi-home", "tuck via Escape");
  assert.equal(view(desk), "%0");
  assert.equal(info("%0", "#{pane_width}"), "174");
  tm("send-keys", "-t", mobile, "Enter");
  await until(() => view(phone) === "%2", "phone focus");
  console.log("WORKING + YOUR TURN → Later → restore, unchanged Pi window IDs:", clients());
  // Act before the keyboard peek debounce: park an attached, non-host, last window.
  cli("open", desk);
  await until(() => /▎ +4pr .*\[ Later \]/.test(capture(side)), "reopened sidebar");
  key("j", "j", "l");
  await until(() => location("%2") === "@later:@2:phone", "park attached phone");
  assert.equal(view(phone), "%2");
  assert.equal(info(side, "#S"), "main");
  await until(() => capture(side).includes("Later (1)"), "parked phone counter");
  tm("send-keys", "-t", side, "j", "j", "l", "j", "l");
  await until(() => location("%2") === "phone:@2:", "restore attached phone");
  await until(() => info(side, "#S") === "phone", "follow restore");
  cli("toggle", desk);
  assert.equal(view(phone), "%2");
  assert.equal(view(desk), "%2");
  console.log("attached final window survived both moves:", clients());
  tm("switch-client", "-c", desk, "-t", "=main");
  terminals[0].stdin.write("\x02P");
  await until(() => view(desk) === side && capture(side).includes("RECENT"), "prefix P opens recent");
  cli("search", desk, "--query", "archivedneedle");
  await until(() => /HISTORY · 1[^]*\[ Revive \][^]*╭[^]*Solve the rendering issue/.test(capture(side)), "history excludes live probe");
  assert.equal(info(side, "#S:#{window_id}"), "main:@0");
  key("Enter");
  await until(() => info(side, "#S") === "@pi-home" && capture(view(desk)).includes("reopened --session"), "revive enters full width");
  assert.equal(info(view(desk), "#S:#{pane_width}"), "main:174");
  cli("search", phone, "--query", "archivedneedle");
  await until(() => /\[ Revive \][^]*╭[^]*Solve the rendering issue/.test(capture(mobile)), "mobile history preview");
  tm("send-keys", "-t", mobile, "C-f");
  await until(() => view(phone) !== mobile && capture(view(phone)).includes("reopened --fork"), "mobile fork");
  assert.equal(info(view(phone), "#S"), "phone");
  console.log("Live dedup, desktop revive and mobile fork: OK");
} finally {
  for (const peer of probes) peer.destroy();
  try { tm("kill-server"); } finally {
    for (const term of terminals) term.stdin.end();
    for (let i = 0; i < 40 && socket && existsSync(socket); i++) await wait(50);
    const leaked = socket && existsSync(socket);
    rmSync(tmp, { recursive: true, force: true });
    assert.ok(!leaked, "daemon should exit with server");
  }
}
