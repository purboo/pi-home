import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { bin } from "../src/ipc.mjs";
import { openDb } from "../src/recall/db.mjs";
import { parseSessionFile, findForkOffset } from "../src/recall/parser.mjs";
import { querySessions } from "../src/recall/query.mjs";
import { syncAllSessions } from "../src/recall/sync.mjs";

const timestamp = "2025-03-01T00:00:00Z";
const header = { type: "session", timestamp, id: "a", cwd: "/work/editor/.wt/layout" };
const msg = (content, role = "user", time = timestamp) => ({ type: "message", timestamp: time, message: { role, content } });
const text = rows => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const conversation = [msg("Fix pi-layout 中文排版测试"), msg("好的"), msg("Ready to ship", "assistant")];

function fixture(t) {
  mkdirSync(".scratch", { recursive: true });
  const dir = mkdtempSync(resolve(".scratch/recall-"));
  const root = resolve(dir, "sessions"), project = resolve(root, "editor"), file = resolve(project, "a.jsonl");
  mkdirSync(project, { recursive: true });
  const path = resolve(dir, "index.sqlite");
  let db = openDb(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, root, project, file, db, path,
    reopen() { db.close(); return db = openDb(path); },
    sync: force => syncAllSessions(db, { sessionsRoot: root, force }),
    query: (query = "", opts) => querySessions(db, { query, ...opts }),
  };
}

test("large forks seek near the boundary; title, anchors and conversation exclude inherited turns and tools", t => {
  const { file } = fixture(t);
  const old = msg("inherited " + "文".repeat(300), "user", "2025-02-28T00:00:00Z");
  writeFileSync(file, text([{ ...header, parentSession: "parent.jsonl" }, ...Array(6200).fill(old),
    { type: "session_info", name: "aside:aside-1", timestamp }, ...conversation,
    msg([{ type: "toolCall", arguments: { path: "/work/pi-things/pi-layout/entry.mjs", command: "serve :9999" } },
      { type: "thinking", thinking: "private" }, { type: "text", text: "Done ```code```" }], "assistant")]));
  const fd = openSync(file, "r"), size = statSync(file).size;
  try { assert.ok(findForkOffset(fd, size, Date.parse(timestamp)) > size - 250000); }
  finally { closeSync(fd); }
  const parsed = parseSessionFile(file);
  assert.equal(parsed.project, "editor/layout");
  assert.equal(parsed.user_turns, 2);
  assert.equal(parsed.is_fork, true);
  assert.match(parsed.auto_title, /中文排版/);
  assert.doesNotMatch(parsed.delta_text, /private|inherited|```/);
  for (const term of ["pi-layout", "entry.mjs", ":9999"]) assert.ok(parsed.anchors.includes(term));
});

test("incremental sync preserves v1 titles, backfills and maintains FTS, skips nested files and rolls back errors", t => {
  const f = fixture(t);
  writeFileSync(f.file, text([header, ...conversation]));
  writeFileSync(resolve(f.project, "bad.jsonl"), "not json");
  mkdirSync(resolve(f.project, "nested"));
  writeFileSync(resolve(f.project, "nested", "hidden.jsonl"), text([header, ...conversation]));
  const first = f.sync();
  assert.equal(first.total, 2);
  assert.equal(first.indexed, 1);
  assert.equal(first.failed, 1);
  assert.equal(f.sync().skipped, 1);
  f.db.exec(`DROP TRIGGER home_insert; DROP TRIGGER home_update; DROP TRIGGER home_delete; DROP TABLE home_fts;
    UPDATE sessions SET title_source='llm', auto_title='Curated topic'; PRAGMA user_version=1;`);
  const db = f.reopen();
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.equal(f.query("curated")[0].title, "Curated topic");
  assert.equal(f.sync(true).indexed, 1);
  writeFileSync(f.file, text([header, msg("Replace the cached text"), msg("next task")]));
  assert.equal(f.sync().indexed, 1);
  assert.equal(f.query("cached")[0].title, "Curated topic");
  assert.equal(f.query("pi-layout").length, 0);
  assert.throws(() => syncAllSessions(db, { sessionsRoot: resolve(f.dir, "missing") }), /ENOENT/);
  assert.equal(f.query().length, 1);
  rmSync(f.file);
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'blocked'); END");
  assert.throws(() => f.sync(), /blocked/);
  assert.equal(f.query("cached").length, 1);
  db.exec("DROP TRIGGER fail");
  assert.equal(f.sync().pruned, 1);
  assert.deepEqual(f.query("cached"), []);
});

test("literal multi-token FTS, short CJK fallback, relevance, noise and live exclusion before limiting", t => {
  const f = fixture(t);
  writeFileSync(f.file, text([header, ...conversation]));
  writeFileSync(resolve(f.project, "b.jsonl"), text([header, msg("ok"), msg("很好"), msg("pi-layout 中文排版测试", "assistant")]));
  writeFileSync(resolve(f.project, "c.jsonl"), text([header, msg('One "quoted" [thing] only')]));
  f.sync();
  assert.equal(f.query().length, 1);
  assert.equal(f.query("", { hideNoise: false }).length, 3);
  assert.deepEqual(f.query("", { live: [f.file] }), []);
  assert.equal(f.query("中文").length, 2);
  assert.equal(f.query('"quoted" [thing]').length, 1);
  assert.equal(f.query("排版测试 Pi-LAYOUT")[0].path, f.file);
  assert.equal(f.query("pi-layout", { live: [f.file], limit: 1 }).length, 1);
  const [row] = f.query("SHIP 排版");
  assert.match(row.snippet, /排版/);
  assert.doesNotMatch(row.preview.join(" "), /好的/);
  assert.deepEqual(f.query("中文 missing"), []);
});

test("headless CLI uses configured sessions and index without tmux", t => {
  const f = fixture(t);
  writeFileSync(f.file, text([header, ...conversation]));
  const env = { PATH: process.env.PATH, HOME: f.dir, XDG_CONFIG_HOME: f.dir, PI_RECALL_DB: f.path, PI_RECALL_SESSIONS_DIR: f.root };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [bin, "recall", ...args], { env, timeout: 3000 }));
  assert.equal(cli("sync").indexed, 1);
  assert.equal(cli("sync", "--force").indexed, 1);
  assert.equal(cli("stats").sessions, 1);
  assert.equal(cli("search", "排版", "ship")[0].path, f.file);
});
