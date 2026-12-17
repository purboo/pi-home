import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultDbPath } from "./paths.mjs";

export function openDb(dbPath = defaultDbPath()) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    initialize(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initialize(db) {
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS sessions (
      session_path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      project TEXT NOT NULL,
      parent_session TEXT NOT NULL DEFAULT '',
      is_fork INTEGER NOT NULL DEFAULT 0,
      session_name TEXT NOT NULL DEFAULT '',
      auto_title TEXT NOT NULL DEFAULT '',
      title_source TEXT NOT NULL DEFAULT 'heuristic',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      file_mtime_ms INTEGER NOT NULL,
      file_size INTEGER NOT NULL,
      user_turns INTEGER NOT NULL DEFAULT 0,
      first_user_msg TEXT NOT NULL DEFAULT '',
      last_user_msg TEXT NOT NULL DEFAULT '',
      anchors TEXT NOT NULL DEFAULT '',
      preview_json TEXT NOT NULL DEFAULT '[]',
      delta_text TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
  `);
  // Preserve v1 rows (including curated titles) and follow writes by standalone pi-recall.
  const installed = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='home_fts'").get();
  if (installed()) return;
  const fields = 'auto_title session_name project cwd anchors first_user_msg last_user_msg delta_text'.split(' ');
  const values = prefix => fields.map(field => prefix + field).join(', ');
  const insert = `INSERT INTO home_fts(rowid, ${values('')}) VALUES(new.rowid, ${values('new.')});`;
  const remove = `INSERT INTO home_fts(home_fts, rowid, ${values('')}) VALUES('delete', old.rowid, ${values('old.')});`;
  db.exec('BEGIN IMMEDIATE');
  if (!installed()) db.exec(`
    CREATE VIRTUAL TABLE home_fts USING fts5(${values('')}, content='sessions', tokenize='trigram');
    CREATE TRIGGER home_insert AFTER INSERT ON sessions BEGIN ${insert} END;
    CREATE TRIGGER home_delete AFTER DELETE ON sessions BEGIN ${remove} END;
    CREATE TRIGGER home_update AFTER UPDATE ON sessions BEGIN ${remove} ${insert} END;
    INSERT INTO home_fts(home_fts) VALUES('rebuild');
  `);
  db.exec('COMMIT');
}

export function upsertSession(db, rec) {
  const stmt = db.prepare(`
    INSERT INTO sessions (
      session_path, session_id, cwd, project, parent_session, is_fork,
      session_name, auto_title, title_source, created_at, updated_at,
      file_mtime_ms, file_size, user_turns, first_user_msg, last_user_msg,
      anchors, preview_json, delta_text
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(session_path) DO UPDATE SET
      session_id = excluded.session_id,
      cwd = excluded.cwd,
      project = excluded.project,
      parent_session = excluded.parent_session,
      is_fork = excluded.is_fork,
      session_name = excluded.session_name,
      auto_title = CASE
        WHEN sessions.title_source = 'llm' AND sessions.auto_title != '' AND excluded.title_source != 'llm'
        THEN sessions.auto_title
        ELSE excluded.auto_title
      END,
      title_source = CASE
        WHEN sessions.title_source = 'llm' AND sessions.auto_title != '' AND excluded.title_source != 'llm'
        THEN sessions.title_source
        ELSE excluded.title_source
      END,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      file_mtime_ms = excluded.file_mtime_ms,
      file_size = excluded.file_size,
      user_turns = excluded.user_turns,
      first_user_msg = excluded.first_user_msg,
      last_user_msg = excluded.last_user_msg,
      anchors = excluded.anchors,
      preview_json = excluded.preview_json,
      delta_text = excluded.delta_text
  `);
  stmt.run(
    rec.session_path,
    rec.session_id,
    rec.cwd,
    rec.project,
    rec.parent_session || "",
    rec.is_fork ? 1 : 0,
    rec.session_name || "",
    rec.auto_title || "",
    rec.title_source || "heuristic",
    rec.created_at,
    rec.updated_at,
    rec.file_mtime_ms,
    rec.file_size,
    rec.user_turns,
    rec.first_user_msg || "",
    rec.last_user_msg || "",
    rec.anchors || "",
    rec.preview_json || "[]",
    rec.delta_text || ""
  );
}
