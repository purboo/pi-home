import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters as plain } from "node:util";
import { controller, decoder } from "../src/tui.mjs";
import { render, width } from "../src/render.mjs";
import { snippet } from "../src/cli.mjs";

const turn = { group: "turn", kind: "stopped", name: "gate", at: "main:1", id: "%1", sessionId: "a", text: "Done", percent: 28 };
const error = { ...turn, id: "%2", sessionId: "b", name: "build", kind: "error", text: "未通过。".repeat(40) };
const work = { ...turn, id: "%3", name: "rewrite", group: "work", kind: "working", action: "editing gate.rs", since: 1000, percent: 58 };
const later = { ...turn, id: "%4", name: "bench", group: "later" };
function start(items = [turn, error, work, later], mode = "sidebar") {
  const sent = [];
  const app = controller(m => sent.push(m));
  const update = data => app.update({ type: "snapshot", mode, items, activePane: turn.id, ...data });
  update();
  const draw = () => app.draw(54, 36);
  draw();
  const keys = decoder(key => { app.input(key); draw(); });
  function tap(id, x = 4) {
    const frame = draw(), y = frame.positions.get(id).y - frame.scroll;
    keys(`\x1b[<0;${x + 1};${y + 1}M`);
  }
  return { ...app, update, draw, sent, keys, tap };
}

test("48–54 cells: CJK, controls, context, one-column rows, pinned hints and actual host", () => {
  assert.equal(width("门e\u0301👨‍👩‍👧‍👦"), 5);
  const { ui } = start([{ ...turn, name: "门".repeat(30), text: "\x1b[2J" }, error, work, later]);
  for (const cols of [48, 49, 50, 51, 52, 53, 54, 88, 114]) {
    const { ansi, positions } = render({ ...ui, expanded: true }, cols, 36, 43000);
    const text = plain(ansi);
    for (const label of ["▎", "28%", "editing gate.rs · 42s", "58%", "[ Later ]", "[ Restore ]", "Esc hide"]) {
      assert.ok(text.includes(label), label);
    }
    assert.doesNotMatch(text, /Reply|Send|Cancel/);
    assert.match(ansi, /38;2;243;139;168/);
    assert.ok(!ansi.includes("\x1b[2J"));
    assert.equal(positions.get("%2").h, 2);
    assert.equal(positions.get("%3").h, 2);
    // Desktop sidebar omits duplicate YOUR TURN body text (right pane is live) and keeps 2 empty lines + WORKING header.
    assert.ok(!text.includes("未提交修改"));
    assert.equal(positions.get("%3").y - (positions.get("%2").y + positions.get("%2").h), 3);
    for (const [, row, col, content] of ansi.matchAll(/\x1b\[(\d+);(\d+)H\x1b\[[;\d]+m([^\x1b]*)/g)) {
      assert.ok(+row <= 36 && +col + width(content) - 1 <= cols, `${cols} ${col} ${content}`);
    }
  }
  const unfocused = render({ ...ui, focused: false }, 52, 36, 43000);
  assert.match(plain(unfocused.ansi), /in Pi · M-0 or \^b Space back to list/);
  const replying = render({ ...ui, focused: false, replying: ui.activePane }, 52, 36, 43000);
  assert.match(plain(replying.ansi), /typing…/);
  assert.match(plain(replying.ansi), /typing · ↵ send & back · Esc cancel/);
});

test("keyboard peek debounces, cancels stale sessions, focus, quick reply and tuck are immediate", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { keys, sent, update, draw } = start();
  keys("j\x1b[B");
  t.mock.timers.tick(34);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [{ type: "peek", id: work.id, sessionId: work.sessionId }]);
  keys("k");
  update({ items: [turn, { ...error, sessionId: "replaced" }, work] });
  draw();
  t.mock.timers.tick(200);
  assert.equal(sent.length, 1);
  keys("jir\t\x1b[C\r\x1b");
  t.mock.timers.tick(200);
  assert.deepEqual(sent.slice(1).map(m => m.type), ["quick", "focus", "focus", "enter", "back"]);
});

test("split SGR, single tap peek, active tap focus, turn/work Later and header Restore", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { keys, sent, update, draw, tap, ui } = start();
  keys("\x1b[<0;5;");
  keys(`${draw().positions.get(work.id).y + 1}M\x1b[<0;5;9m`);
  assert.deepEqual(sent.map(m => m.type), ["peek"]);
  update({ activePane: work.id, focused: false });
  tap(work.id); // Clicking active row from Pi focuses sidebar without bouncing back to Pi
  assert.equal(sent.length, 1);
  update({ activePane: work.id, focused: true });
  tap(work.id);
  tap(work.id, 48);
  assert.equal(sent.at(-1).id, work.id);
  keys("kkl");
  assert.equal(sent.at(-1).id, turn.id);
  tap("later");
  assert.equal(ui.expanded, true);
  keys("llj");
  t.mock.timers.tick(35);
  assert.equal(draw().selected.id, later.id);
  tap(later.id, 48);
  keys("\r");
  assert.deepEqual(sent.map(m => m.type), ["peek", "focus", "later", "later", "peek", "restore", "enter"]);
});

test("fullscreen mobile live peek: 1st tap peeks, 2nd tap or preview tap opens, search keeps live preview", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { draw, update, keys, sent, ui, tap } = start([work, later], "fullscreen");
  assert.match(plain(draw().ansi), /tap box to open/);
  assert.match(plain(draw().ansi), /Open ↗/);
  update({ type: "preview", id: work.id, lines: ["⠙ worker-1 running", "测试实时输出自动换行".repeat(6)] });
  const mobileFrame = render(ui, 53, 26, 43000);
  assert.match(plain(mobileFrame.ansi), /⠙ worker-1 running/);
  for (const [, row, col, content] of mobileFrame.ansi.matchAll(/\x1b\[(\d+);(\d+)H\x1b\[[;\d]+m([^\x1b]*)/g)) {
    assert.ok(+row <= 26 && +col + width(content) - 1 <= 53, `${row}:${col} ${content}`);
  }
  update({ type: "snapshot", mode: "fullscreen", items: [error, turn, work, later], activePane: turn.id });
  assert.equal(draw().selected.id, work.id);
  keys("/\x1b[200~bld\x1b[201~");
  assert.equal(draw().hasPreview, true);
  assert.equal(draw().selected.id, error.id);
  keys("\x1b");
  t.mock.timers.tick(45);
  tap(turn.id); // 1st tap on unselected row -> live preview
  assert.equal(sent.at(-1).type, "preview");
  tap(turn.id); // 2nd tap on already-selected row -> focus full-screen Pi
  assert.equal(sent.at(-1).type, "focus");
  // Tapping anywhere in the bottom live-peek panel also opens Pi directly
  keys("\x1b[<0;10;30M");
  assert.equal(sent.at(-1).type, "focus");
  update({ type: "snapshot", mode: "fullscreen", items: [error, turn, work, later], select: later.id });
  assert.equal(draw().selected.id, later.id);
  assert.equal(ui.expanded, true);
  keys("lq ");
  assert.deepEqual(sent.slice(-3).map(m => m.type), ["restore", "back", "back"]);
});

test("53-column mobile: compact groups, truecolor wrapped box and exact touch regions", () => {
  const quiet = { ...turn, id: "%5", kind: "quiet", group: "quiet", name: "超长".repeat(40) };
  for (const [rows, height] of [[40, 24], [26, 15]]) {
    const sent = [], app = controller(m => sent.push(m));
    const items = [turn, error, work, quiet, later];
    const snapshot = select => app.update({ type: "snapshot", mode: "fullscreen", items, select });
    snapshot(turn.id);
    app.update({ type: "preview", id: turn.id, lines: [
      "\x1b[1;38;2;13;25;39;48;2;4;5;6m" + "中文👨‍👩‍👧‍👦e\u0301".repeat(18) + "\x1b[0m",
      "\x1b[2;38;5;172m256\x1b[39m default\x1b[31m red\x1b[94m blue\x1b[0m",
      "\x1b]0;hidden\x07\x1b[2J\x1b[5;8H\x1b[7m\x00\u202e\u2067safe",
      "⠙ running", "failed!", "\x1b[38;2;44;55;66mstart", "continued",
    ] });
    const frame = app.draw(53, rows), { ansi, positions, locate } = frame;
    for (const item of items.slice(0, 4)) assert.equal(positions.get(item.id).h, 1);
    assert.equal(positions.get(error.id).y - positions.get(turn.id).y, 1);
    assert.equal(positions.get(work.id).y - positions.get(error.id).y, 3);
    assert.equal(positions.get(quiet.id).y - positions.get(work.id).y, 3);
    assert.doesNotMatch(plain(ansi), /Done|editing gate|未通过/);
    assert.doesNotMatch(ansi, /hidden|\x1b\]|\x1b\[2J|\x1b\[5;8H|\x1b\[7m|\x00|\p{Bidi_Control}|48;2;4;5;6/u);
    assert.match(ansi, /1;38;2;13;25;39;48;2;24;24;37m/);
    assert.match(ansi, /2;38;5;172;48;2;24;24;37m256/);
    assert.match(ansi, /38;2;243;139;168;48;2;24;24;37mfailed!/);
    assert.match(ansi, /38;2;137;180;250;48;2;24;24;37m⠙/);
    assert.match(ansi, /38;2;44;55;66;48;2;24;24;37mcontinued/);
    const box = [];
    for (const [, row, col, code] of ansi.matchAll(/\x1b\[(\d+);(\d+)H(.*?)(?=\x1b\[\d+;\d+H|$)/g)) {
      const line = plain(code);
      assert.ok(+col - 1 + width(line) <= 53, `${row}:${col} ${line}`);
      if (+row > rows - height && line) { assert.equal(width(line), 53); box.push(line); }
    }
    assert.equal(box.length, height);
    assert.match(box[0], /^╭─ ● gate · main:1 ─+ Open ↗ ─╮$/);
    for (const line of box.slice(1, -1)) assert.match(line, /^│ .* │$/);
    assert.match(box.at(-1), /^╰─ tap box to open ─+ \[ Later \] ─╯$/);
    for (const y of [rows - height, rows - 2, rows - 1]) assert.equal(locate(0, y).type, "focus");
    const tap = x => app.input({ mouse: true, button: 0, x, y: rows - 1 });
    tap(40); tap(41); tap(49); tap(50);
    snapshot(later.id);
    const restored = app.draw(53, rows);
    assert.equal(restored.positions.get(later.id).h, 1);
    assert.match(plain(restored.ansi), /\[ Restore \] ─╯/);
    tap(39); tap(49);
    assert.deepEqual(sent.map(m => m.type), ["focus", "later", "later", "focus", "restore", "restore"]);
    app.update({ type: "error", error: "Sidebar changed" });
    const failed = app.draw(53, rows);
    assert.match(plain(failed.ansi), /╰─ Sidebar changed ─+╯/);
    assert.equal(failed.locate(45, rows - 1).type, "focus");
  }
});

test("mobile fits nine sessions across three groups at 40 rows and pins Later when scrolling", () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ ...work, id: `%${i}`, group: ["turn", "work", "quiet"][i % 3] }));
  const ui = { mode: "fullscreen", items, query: "", scroll: 0 };
  const tall = render(ui, 53, 40);
  assert.equal(tall.maxScroll, 0);
  assert.equal(tall.locate(5, 15).type, "expand");
  for (const scroll of [0, 3, Infinity]) {
    const short = render({ ...ui, scroll }, 53, 26);
    assert.equal(short.locate(5, 10).type, "expand");
    assert.match(plain(short.ansi), /Later \(0\)/);
  }
});

test("expanding Later in a long list reveals the first restore action", () => {
  const items = Array.from({ length: 18 }, (_, i) => ({ ...work, id: `%${i + 10}` }));
  const { keys, draw } = start([...items, later]);
  keys("j".repeat(items.length));
  assert.equal(draw().selected.id, "later");
  keys("l");
  assert.match(plain(draw().ansi), /\[ Restore \]/);
  keys("l");
  assert.doesNotMatch(plain(draw().ansi), /\[ Restore \]/);
});

test("scroll remaps hit targets, pins collapsed Later on short screens, and leaves the footer inert", () => {
  const { keys, draw, sent } = start(Array.from({ length: 20 }, (_, i) => ({ ...turn, id: `%${i}` })));
  assert.match(plain(draw().ansi), /Later \(0\)/);
  keys("\x1b[<65;8;12M");
  assert.equal(draw().scroll, 3);
  keys("\x1b[<0;10;10M\x1b[<0;10;36M");
  assert.deepEqual(sent.map(m => m.id), ["%4"]);
});

test("snippet reserves Space, P and the two status targets", () => {
  const text = snippet();
  assert.match(text, /^bind-key P run-shell -b "'.+' search '#\{client_name\}'"$/m);
  assert.deepEqual(text.match(/^bind (?:-n )?\w+/gm), ["bind Space", "bind -n MouseDown1StatusLeft", "bind -n MouseDown1StatusRight"]);
  assert.match(text, /#\[fg=#1e1e2e,bg=#89b4fa,bold\] Home #\[default\] #\[fg=#b4befe,bold\]#S #\[fg=#585b70\]› #\[default\]/);
  assert.match(text, /#\{e\|<:#\{client_width\},115\}/);
});

const closed = { path: "/sessions/closed.jsonl", title: "History test", cwd: "/work/editor", project: "editor",
  updated: Date.now() - 172800000, turns: 8, snippet: "fix 测试", preview: Array.from({ length: 14 }, (_, i) => `Pi: fix 测试 ${i}`) };

test("search debounces, rejects stale replies, selects and scrolls 48-col history without sliding", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { draw, sent, keys, update, ui, tap } = start([turn, work]);
  const home = draw().ansi;
  keys("/");
  assert.match(plain(draw().ansi), /LIVE.*RECENT/);
  t.mock.timers.tick(60);
  assert.deepEqual(sent[0], { type: "history", query: "", open: true, seq: 1 });
  update({ type: "history", seq: 1, items: [closed] });
  keys("\x1b[B\x1b[B");
  t.mock.timers.tick(100);
  assert.equal(sent.length, 1);
  assert.equal(draw().selected.path, closed.path);
  assert.match(plain(draw().ansi), /editor · 2d ago.*╭.*测试 13.*╰/);
  keys("\x15");
  assert.doesNotMatch(plain(draw().ansi), /测试 13/);
  keys("\x04");
  assert.match(plain(draw().ansi), /测试 13/);
  keys("fix");
  t.mock.timers.tick(59);
  assert.equal(sent.length, 1);
  update({ type: "history", seq: 1, items: [closed] });
  assert.equal(draw().visible.length, 0);
  t.mock.timers.tick(1);
  assert.equal(sent.at(-1).query, "fix");
  update({ type: "history", seq: sent.at(-1).seq, items: [closed] });
  draw();
  const { ansi } = render(ui, 48, 26);
  assert.match(plain(ansi), /HISTORY · 1.*\[ Revive \].*╭.*测试 0.*\^f fork · \^u\/\^d · Esc.*╯/);
  assert.match(ansi, /38;2;249;226;175;[^m]+mfix/);
  for (const [, code] of ansi.matchAll(/\x1b\[\d+;1H(.*?)(?=\x1b\[\d+;\d+H|$)/g)) assert.ok(width(plain(code)) <= 48);
  keys("\x04");
  assert.doesNotMatch(plain(draw().ansi), /测试 0/);
  keys("\x06\r");
  tap(ui.selected, 47);
  const { path, title, cwd } = closed;
  assert.deepEqual(sent.slice(2), [true, false, false].map(fork => ({ type: "revive", path, title, cwd, fork })));
  keys("\x1b");
  t.mock.timers.tick(45);
  assert.equal(ui.search, null);
  assert.equal(draw().ansi, home);
});

test("mobile direct search: live capture, history second tap and preview tap, no stale live output", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { draw, sent, update, ui, tap, requestPreview, keys } = start([turn], "fullscreen");
  update({ search: "", select: turn.id });
  t.mock.timers.tick(60);
  update({ type: "history", seq: sent[0].seq, items: [closed] });
  update({ type: "preview", id: turn.id, lines: ["Live output"] });
  assert.match(plain(draw().ansi), /Live output/);
  tap(`history:${closed.path}`);
  requestPreview();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(plain(draw().ansi), /Live output/);
  tap(ui.selected);
  keys("\x1b[<0;10;30M");
  assert.deepEqual(sent.slice(1).map(m => m.type), ["revive", "revive"]);
  update({ liveVersion: 2 });
  assert.equal(draw().visible.length, 1);
  keys("\r");
  assert.equal(sent.at(-1).type, "enter");
});

test("pinned collapsed Later never duplicates when scrolling to bottom on short sidebar", () => {
  const items = [
    ...Array.from({ length: 12 }, (_, i) => ({ ...turn, id: `%${i}`, name: `win-${i}`, at: `wais:${i}` })),
    { ...turn, id: "%90", group: "later", name: "4pr", at: "@later:1" },
    { ...turn, id: "%91", group: "later", name: "dsa", at: "@later:2" },
  ];
  const frame = render({ items, selected: "later", expanded: false, reveal: true, mode: "sidebar", focused: true, search: null, history: [], scroll: 99 }, 50, 14);
  const text = plain(frame.ansi);
  assert.equal((text.match(/Later \(2\)/g) || []).length, 1);
  assert.equal(frame.locate(4, 12)?.id, "later");
});

test("mobile preview reflows desktop-wide rules, right-aligned lines, table padding, and word boundaries", () => {
  const previewLines = [
    "┌" + "─".repeat(160) + "┐",
    "│  colA                │  colB                │",
    " ".repeat(140) + "\x1b[38;2;147;153;178m+4 more · 7 working\x1b[0m",
    "mole-hunt · 5 done · 7 in progress · 1 planned",
  ];
  const frame = render({
    items: [turn], selected: turn.id, expanded: false, mode: "fullscreen", focused: true,
    search: null, history: [], scroll: 0, preview: { id: turn.id, lines: previewLines },
  }, 49, 28);
  const rows = Array.from({ length: 28 }, () => "");
  const stripped = frame.ansi.replace(/\x1b\[\?2026[hl]|\x1b\[2K|\x1b\[[\d;]*m/g, "");
  for (const m of stripped.matchAll(/\x1b\[(\d+);(\d+)H([^\x1b]*)/g)) {
    const r = +m[1] - 1, c = +m[2] - 1;
    rows[r] = rows[r].padEnd(c, " ").slice(0, c) + m[3] + rows[r].slice(c + m[3].length);
  }
  const body = rows.slice(12, 27).filter(r => r.startsWith("│"));
  const used = body.filter(r => !/^│\s+│$/.test(r));
  // Desktop 160-col divider collapses into 1 rule row, never wraps into 4+ rows.
  assert.equal(used.filter(r => /^│ ─+ │$/.test(r)).length, 1);
  // Desktop 140-space right-aligned text produces zero blank rows above it and stays right-aligned on 1 row.
  const moreIdx = body.findIndex(r => r.includes("+4 more · 7 working"));
  assert.ok(moreIdx > 0);
  assert.ok(!/^│\s+│$/.test(body[moreIdx - 1]));
  assert.ok(/^│\s{10,}\+4 more · 7 working │$/.test(body[moreIdx]));
  // Word-aware wrap never splits "planned" into "planne" + "d".
  assert.ok(used.some(r => r.includes("planned")));
  assert.ok(!used.some(r => r.includes("planne ")));
});

test("Parked section hides when empty, pins below Later when non-empty, and maps p/l keys cleanly", () => {
  const parked = { ...turn, id: "%5", sessionId: "e", name: "long-term", group: "parked", at: "@parked:1" };
  // 1) Hidden when empty.
  const emptyText = plain(render({ items: [turn, later], selected: turn.id, mode: "sidebar", focused: true, search: null, history: [], scroll: 0 }, 50, 20).ansi);
  assert.doesNotMatch(emptyText, /Parked/);

  // 2) Visible & pinned below Later when non-empty, never duplicates on short scroll.
  const { keys, draw, sent, ui } = start([turn, later, parked], "sidebar");
  const first = draw();
  const text = plain(first.ansi);
  assert.equal((text.match(/Later \(1\)/g) || []).length, 1);
  assert.equal((text.match(/Parked \(1\)/g) || []).length, 1);
  // Collapsed shelves sit directly adjacent; expanded shelves leave 2 blank lines between Later and Parked.
  assert.equal(first.positions.get("parked").y - first.positions.get("later").y, 1);
  const open = render({ items: [turn, later, parked], selected: "later", expanded: true, expandedParked: false, mode: "sidebar", focused: true, search: null, history: [], scroll: 0 }, 50, 30);
  const laterEnd = open.positions.get(later.id).y + open.positions.get(later.id).h;
  assert.equal(open.positions.get("parked").y - laterEnd, 2);

  // 3) 'p' on active sends parked; expand Later -> 'p' sends parked; expand Parked -> 'l' sends later, 'p' sends restore.
  keys("p");
  assert.deepEqual(sent.at(-1), { type: "parked", id: turn.id, sessionId: turn.sessionId });
  ui.selected = "later"; draw(); keys("\r");
  ui.selected = later.id; draw(); keys("p");
  assert.deepEqual(sent.at(-1), { type: "parked", id: later.id, sessionId: later.sessionId });
  ui.selected = "parked"; draw(); keys("\r");
  ui.selected = parked.id; draw(); keys("l");
  assert.deepEqual(sent.at(-1), { type: "later", id: parked.id, sessionId: parked.sessionId });
  keys("p");
  assert.deepEqual(sent.at(-1), { type: "restore", id: parked.id, sessionId: parked.sessionId });

  // 4) Search finds Parked items under LIVE.
  keys("/long");
  assert.ok(draw().visible.some(t => t.id === parked.id));
});
