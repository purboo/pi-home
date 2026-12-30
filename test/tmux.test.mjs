import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { test } from "node:test";
import { host, tmux } from "../src/tmux.mjs";

function isolated(t) {
  mkdirSync(".scratch", { recursive: true });
  const home = mkdtempSync(resolve(".scratch/m-"));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, TMUX_TMPDIR: home };
  env.PATH = `${home}:${env.PATH}`;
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
  return { mux, run, home, env };
}

test("revive passes literal argv, validates paths and chooses regular caller, remembered, first or new main", async t => {
  const { mux, run, home } = isolated(t);
  const root = resolve(home, "sessions");
  mkdirSync(root);
  const tmuxDir = dirname(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
  const minPath = [tmuxDir, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter);
  for (const [key, value] of Object.entries({ HOME: home, PATH: minPath, PI_RECALL_SESSIONS_DIR: root })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const bunBin = resolve(home, ".bun", "bin");
  mkdirSync(bunBin, { recursive: true });
  writeFileSync(resolve(bunBin, "pi"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "$HOME/$TMUX_PANE"\nexec sleep 20\n`, { mode: 0o700 });
  const path = resolve(root, "it's $(false); #{pane_id}.jsonl");
  writeFileSync(path, "{}");
  const outside = resolve(home, "bad.jsonl");
  writeFileSync(outside, "{}");
  symlinkSync(outside, resolve(root, "link.jsonl"));
  mkdirSync(resolve(root, "directory.jsonl"));
  for (const invalid of [outside, resolve(root, "link.jsonl"), resolve(root, "directory.jsonl"), `${path}.txt`, "missing.jsonl"]) {
    await assert.rejects(mux.revive({}, [], { path: invalid }), /Invalid session/);
  }
  run("new-session", "-d", "-s", "work", "sleep", "20");
  run("new-session", "-d", "-s", "@later", "sleep", "20");
  run("new-session", "-d", "-s", "@pi-home-extra", "sleep", "20");
  const key = "@pi_home_last_test";
  run("set-option", "-g", key, "%1");
  async function launch(session, expected, fork = false) {
    const target = await mux.revive({ session, key }, await mux.panes(), { path, title: "$$ '测试 / safe name!".repeat(3), cwd: fork ? path : root, fork });
    const row = (await mux.panes()).find(p => p.pane === target);
    assert.equal(row.session, expected);
    assert.match(row.winName, /^[\p{L}\p{N}._-]{1,22}$/u);
    await t.waitFor(() => assert.deepEqual(readFileSync(resolve(home, target), "utf8").trim().split("\n"),
      [fork ? home : root, fork ? "--fork" : "--session", path]));
  }
  await launch("desk", "desk");
  await launch("@later", "work", true);
  run("set-option", "-g", key, "%2");
  await launch("@pi-home-extra", "desk");
  run("kill-session", "-t", "=desk");
  run("kill-session", "-t", "=work");
  await launch("@later", "main");
});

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

test("slide resizes to the active smaller client height and does not snap back to a larger idle client", async t => {
  const { mux, run, env } = isolated(t);
  const srv = `pi-home-test-${process.pid}`;
  run("new-session", "-d", "-s", "@pi-home", "sleep", "20");
  run("set-option", "-p", "-t", "%1", "@pi_home_sidebar", "1");
  const attach = (cols, rows) => {
    const child = spawn("python3", ["-c",
      `import os, pty, fcntl, struct, termios, time
pid, fd = pty.fork()
if pid == 0: os.execvp("tmux", ["tmux", "-L", "${srv}", "attach", "-t", "desk"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ${rows}, ${cols}, 0, 0))
time.sleep(20)`], { env: { ...env, TERM: "xterm-256color" }, stdio: "ignore" });
    t.after(() => child.kill());
    return child;
  };
  attach(174, 41);
  await t.waitFor(async () => assert.equal((await mux.clients()).length, 1));
  attach(222, 47);
  await t.waitFor(async () => assert.equal((await mux.clients()).length, 2));
  // Large client attached last -> @0 is 222x46 (6 rows taller than the 174x41 client).
  await t.waitFor(async () => {
    const row = (await mux.panes()).find(p => p.win === "@0");
    assert.deepEqual([row.winWidth, row.winHeight], [222, 46]);
  });
  const small = (await mux.clients()).find(c => c.width === 174);
  assert.equal(small.winHeight, 40);
  // 1) Cross-window dock from the smaller client resizes @0 to 174x40 without snapping back to 222x46.
  const list = await mux.panes();
  await mux.slide(small, list.find(p => p.sidebar), list.find(p => p.win === "@0"), false, list);
  let win0 = (await mux.panes()).find(p => p.win === "@0" && !p.sidebar);
  assert.deepEqual([win0.winWidth, win0.winHeight], [174, 40]);
  // 2) Same-window focus after large client stretches @0 again also snaps @0 back to 174x40 and keeps window-size=latest.
  run("resize-window", "-t", "@0", "-x", "222", "-y", "46");
  const stretched = await mux.panes();
  await mux.slide(small, stretched.find(p => p.sidebar), stretched.find(p => p.win === "@0" && !p.sidebar), false, stretched);
  win0 = (await mux.panes()).find(p => p.win === "@0" && !p.sidebar);
  assert.deepEqual([win0.winWidth, win0.winHeight], [174, 40]);
  assert.equal(run("display-message", "-p", "-t", "@0", "#{window-size}"), "latest");
  // 3) Mobile jump clears any manual window-size lock and immediately fits the mobile client.
  run("resize-window", "-t", "@0", "-x", "222", "-y", "46");
  attach(49, 30);
  await t.waitFor(async () => assert.ok((await mux.clients()).some(c => c.width === 49)));
  const phone = (await mux.clients()).find(c => c.width === 49);
  await mux.jump(phone, win0.pane);
  win0 = (await mux.panes()).find(p => p.win === "@0" && !p.sidebar);
  assert.deepEqual([win0.winWidth, win0.winHeight], [49, 29]);
  assert.equal(run("display-message", "-p", "-t", "@0", "#{window-size}"), "latest");
});

test("parked tier preserves origin across active <-> later <-> parked transitions and restores cleanly", async t => {
  const { mux, run } = isolated(t);
  run("new-window", "-d", "-t", "=desk:", "-n", "worker", "sleep", "20");
  const find = id => mux.panes().then(list => [list, list.find(p => p.pane === id)]);
  // 1) desk -> @later -> @parked keeps origin=desk (never overwritten with @later).
  let [list, target] = await find("%1");
  await mux.move(target, list, "later");
  [list, target] = await find("%1");
  assert.equal(target.session, "@later");
  assert.equal(target.origin, "desk");
  await mux.move(target, list, "parked");
  [list, target] = await find("%1");
  assert.equal(target.session, "@parked");
  assert.equal(target.origin, "desk");
  // 2) @parked -> @later also keeps origin=desk.
  await mux.move(target, list, "later");
  [list, target] = await find("%1");
  assert.equal(target.session, "@later");
  assert.equal(target.origin, "desk");
  // 3) @later -> @parked -> restore returns to desk and unsets origin.
  await mux.move(target, list, "parked");
  [list, target] = await find("%1");
  await mux.move(target, list, "restore");
  [list, target] = await find("%1");
  assert.equal(target.session, "desk");
  assert.equal(target.origin, "");
});
