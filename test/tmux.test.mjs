import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { host, tmux } from "../src/tmux.mjs";

function isolated(t) {
  mkdirSync(".scratch", { recursive: true });
  const home = mkdtempSync(resolve(".scratch/m-"));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, TMUX_TMPDIR: home };
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  const run = (...args) => execFileSync("tmux", ["-L", `pi-home-test-${process.pid}`, "-f", "/dev/null", ...args],
    { env, timeout: 3000, encoding: "utf8" }).trim();
  run("new-session", "-d", "-s", "desk", "-x", "115", "sleep", "20");
  t.after(async () => {
    await mux.close();
    try { run("kill-server"); } finally { rmSync(home, { recursive: true, force: true }); }
  });
  const mux = tmux(run("display-message", "-p", "#{socket_path}"));
  return { mux, run };
}

test("control client stays hidden, preserves literal frame markers and quotes, and reconnects after a move", async t => {
  const { mux, run } = isolated(t);
  const controls = () => run("list-clients", "-F", "#{client_control_mode}:#{client_pid}:#{session_name}");
  assert.equal(controls(), "");
  const [list, attached] = await Promise.all([mux.panes(), mux.clients()]);
  assert.deepEqual(attached, []);
  const first = controls();
  assert.match(first, /^1:\d+:desk$/);
  const key = "@pi_home_ready";
  const literal = "O'Brien\twith spaces";
  await mux.options(new Map([["@0", "turn"]]), literal, "");
  assert.equal(await mux.last({ key }), literal);
  const markers = "%end 1 2 3\n%error 1 2 3\n%exit\n%begin 1 2 3\nstill data";
  await mux.options([], markers, literal);
  assert.deepEqual(await Promise.all([mux.last({ key }), mux.clients()]), [markers, []]);
  await assert.rejects(mux.capture("%12345"), /^Error: can't find pane: %12345$/);
  assert.equal(controls(), first);
  await mux.move(list[0], list, false);
  assert.equal((await mux.panes())[0].session, "@later");
  assert.match(controls(), /^1:\d+:@later$/);
  assert.deepEqual(await mux.clients(), []);
  await mux.close();
  assert.equal(controls(), "");
});

test("fallback before handshake or on broken reads, never replay dispatched writes or tmux errors", async t => {
  mkdirSync(".scratch", { recursive: true });
  const dir = mkdtempSync(resolve(".scratch/fallback-"));
  const path = process.env.PATH;
  const mux = tmux(dir);
  t.after(async () => {
    await mux.close();
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(resolve(dir, "tmux"), `#!/bin/sh
if [ "$3" != -C ]; then
  echo "$3" >> "$2/log"
  echo fallback
  exit 0
fi
if [ ! -e "$2/log" ]; then exit 1; fi
echo '%begin 1 1 0'
echo '%end 1 1 0'
while IFS= read -r line; do
  case "$line" in
    *%404*) echo '%begin 1 2 1'; echo 'missing'; echo '%error 1 2 1' ;;
    *) echo '%exit'; exit 1 ;;
  esac
done
`, { mode: 0o700 });
  process.env.PATH = `${dir}:${path}`;
  assert.equal(await mux.jump({ name: "desk" }, "%1"), "fallback");
  assert.equal(await mux.capture("%1"), "fallback");
  await assert.rejects(mux.capture("%404"), /^Error: missing$/);
  await assert.rejects(mux.jump({ name: "desk" }, "%1"), /disconnected/);
  assert.equal(readFileSync(resolve(dir, "log"), "utf8"), "switch-client\ncapture-pane\n");
});

test("115 columns: dock, focus, tuck and rejoin only the locally marked pane", async t => {
  const { mux, run } = isolated(t);
  run("new-session", "-d", "-s", "@pi-home", "sleep", "20");
  run("set-option", "-p", "-t", "%1", "@pi_home_sidebar", "1");
  const desk = { session: "desk", win: "@0", width: 115, pane: "%0" };
  const side = async () => (await mux.panes()).find(p => p.sidebar);
  assert.deepEqual(await mux.toggle(desk, await mux.panes()), { view: "%1", select: "%0" });
  assert.ok((await side()).active);
  assert.equal(host(await mux.panes(), "@0").pane, "%0");
  assert.equal(run("display-message", "-pt", "%1", "#{pane_left}:#{pane_width}"), "0:48");
  await mux.slide(desk, await side(), host(await mux.panes(), "@0"), true);
  assert.ok(host(await mux.panes(), "@0").active);
  // Toggling from the right Pi pane focuses back to the visible sidebar instead of hiding it.
  await mux.toggle(desk, await mux.panes());
  assert.ok((await side()).active);
  assert.equal((await side()).win, "@0");
  // Toggling again while focused on the sidebar tucks it away cleanly.
  await mux.toggle({ ...desk, pane: (await side()).pane }, await mux.panes());
  assert.equal((await side()).session, "@pi-home");
  assert.equal(run("display-message", "-pt", "%0", "#S:#{window_id}:#{pane_width}"), "desk:@0:115");
  await mux.toggle(desk, await mux.panes());
  const stale = await side();
  run("set-option", "-pu", "-t", "%1", "@pi_home_sidebar");
  run("set-option", "-w", "-t", "@0", "@pi_home_sidebar", "1");
  await assert.rejects(async () => mux.tuck(stale, await mux.panes()), /Sidebar changed/);
  await assert.rejects(mux.slide(desk, stale, { win: "@0" }), /Sidebar changed/);
  assert.equal(run("display-message", "-pt", "%0", "#S:#{window_id}:#{window_panes}"), "desk:@0:2");
});

test("last live host tucks before parking, restores all panes, linked windows stay put", async t => {
  const { mux, run } = isolated(t);
  run("split-window", "-dh", "-t", "%0", "sleep", "20");
  run("split-window", "-dh", "-t", "%0", "sleep", "20");
  run("set-option", "-p", "-t", "%2", "@pi_home_sidebar", "1");
  const pi = async () => (await mux.panes()).find(p => p.pane === "%0");
  await mux.move(await pi(), await mux.panes(), false);
  assert.equal((await pi()).origin, "desk");
  assert.equal((await pi()).session, "@later");
  assert.equal((await mux.panes()).find(p => p.sidebar).session, "@pi-home");
  await mux.move(await pi(), await mux.panes(), true);
  assert.equal((await pi()).origin, "");
  assert.equal((await pi()).session, "desk");
  assert.deepEqual((await mux.panes()).filter(p => !p.sidebar).map(p => p.win), ["@0", "@0"]);
  // A window parked in @later without @pi_home_origin still restores cleanly instead of trapping.
  await mux.move(await pi(), await mux.panes(), false);
  run("set-option", "-wu", "-t", "@0", "@pi_home_origin");
  assert.equal((await pi()).origin, "");
  await mux.move(await pi(), await mux.panes(), true, undefined, { session: "desk", key: "@pi_home_last_x" });
  assert.equal((await pi()).session, "desk");
  // When no regular session exists at all and origin is empty, restore falls back to "main".
  await mux.move(await pi(), await mux.panes(), false);
  run("set-option", "-wu", "-t", "@0", "@pi_home_origin");
  await mux.move(await pi(), await mux.panes(), true);
  assert.equal((await pi()).session, "main");
  run("rename-session", "-t", "=main", "desk");
  run("new-session", "-d", "-s", "other", "sleep", "20");
  run("link-window", "-s", "@0", "-t", "=other:");
  await assert.rejects(async () => mux.move(await pi(), await mux.panes(), false), /linked/);
  assert.equal((await pi()).origin, "");
});

test("orphaned sidebar after host exit recovers cleanly on tuck, toggle, and narrow resize", async t => {
  const { mux, run } = isolated(t);
  run("new-window", "-d", "-t", "=desk:", "-n", "shell", "sleep", "20");
  run("new-session", "-d", "-s", "@pi-home", "sleep", "20");
  run("set-option", "-p", "-t", "%2", "@pi_home_sidebar", "1");
  const desk = { name: "c1", session: "desk", win: "@0", width: 174, pane: "%0", id: "1111111111111111", key: "@pi_home_last_1" };
  const side = async () => (await mux.panes()).find(p => p.sidebar);
  await mux.toggle(desk, await mux.panes());
  assert.equal((await side()).win, "@0");
  // Host Pi exits while sidebar is docked in @0; @1 (shell) remains in desk.
  run("kill-pane", "-t", "%0");
  assert.equal(host(await mux.panes(), "@0"), undefined);
  await mux.toggle({ ...desk, pane: (await side()).pane }, await mux.panes(), false, [desk]);
  assert.equal((await side()).session, "@pi-home");
  assert.deepEqual((await mux.panes()).filter(p => p.session === "desk").map(p => p.win), ["@1"]);
  // Re-dock on @1, then narrow the sole desktop client below 115 cols -> toggle tucks cleanly.
  const onShell = { ...desk, win: "@1", pane: "%1" };
  await mux.toggle(onShell, await mux.panes(), false, [onShell]);
  assert.equal((await side()).win, "@1");
  const shrunk = { ...onShell, width: 100, pane: (await side()).pane };
  await mux.toggle(shrunk, await mux.panes(), false, [shrunk]);
  assert.equal((await side()).session, "@pi-home");
  // Re-dock on @1 (now sole window in desk), exit host -> tuck moves sidebar to @pi-home cleanly.
  await mux.toggle(onShell, await mux.panes(), false, [onShell]);
  run("kill-pane", "-t", "%1");
  await mux.tuck(await side(), await mux.panes());
  assert.equal((await side()).session, "@pi-home");
  assert.equal((await mux.panes()).filter(p => p.session === "desk").length, 0);
});
