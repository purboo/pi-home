import * as fs from "node:fs";
import * as path from "node:path";
import { upsertSession } from "./db.mjs";
import { defaultSessionsRoot } from "./paths.mjs";
import { parseSessionFile } from "./parser.mjs";

export function listTopLevelSessionFiles(sessionsRoot = defaultSessionsRoot()) {
  const results = [];
  const dirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dirPath = path.join(sessionsRoot, d.name);
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      results.push(path.join(dirPath, e.name));
    }
  }
  return results;
}

export function syncAllSessions(db, opts = {}) {
  const sessionsRoot = path.resolve(opts.sessionsRoot || defaultSessionsRoot());
  const force = Boolean(opts.force);
  const t0 = Date.now();
  let indexed = 0;
  let skipped = 0;
  let failed = 0;

  // Scan and parse outside the write lock so cold sync never holds SQLite locked for seconds.
  const files = listTopLevelSessionFiles(sessionsRoot);
  const existingMap = new Map();
  for (const row of db.prepare("SELECT session_path, file_mtime_ms, file_size FROM sessions").iterate()) {
    existingMap.set(row.session_path, row);
  }
  const parsed = [];
  for (const filePath of files) {
    const prev = existingMap.get(filePath);
    existingMap.delete(filePath);
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      failed += 1;
      continue;
    }
    if (!st.isFile() || st.size === 0) continue;
    const mtimeMs = Math.floor(st.mtimeMs);
    if (!force && prev && prev.file_mtime_ms === mtimeMs && prev.file_size === st.size) {
      skipped += 1;
      continue;
    }
    let rec;
    try {
      rec = parseSessionFile(filePath, st);
    } catch {
      failed += 1;
      continue;
    }
    if (!rec) { failed += 1; continue; }
    parsed.push(rec);
  }
  const stale = [];
  for (const file of existingMap.keys()) {
    if (path.dirname(path.dirname(file)) === sessionsRoot && !fs.statSync(file, { throwIfNoEntry: false })) {
      stale.push(file);
    }
  }

  let pruned = 0;
  if (parsed.length || stale.length) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const rec of parsed) {
        upsertSession(db, rec);
        indexed += 1;
      }
      const delStmt = db.prepare("DELETE FROM sessions WHERE session_path = ?");
      for (const file of stale) {
        delStmt.run(file);
        pruned += 1;
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return {
    total: files.length,
    indexed,
    skipped,
    failed,
    pruned,
    durationMs: Date.now() - t0,
  };
}
