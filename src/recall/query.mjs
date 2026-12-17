import { isSubstantiveUserMsg } from "./parser.mjs";
import { oneLine } from "../state.mjs";

function relevance(row, tokens, now) {
  const title = `${row.auto_title} ${row.session_name}`.toLowerCase();
  const project = `${row.project} ${row.cwd}`.toLowerCase();
  const anchors = row.anchors.toLowerCase();
  const users = `${row.first_user_msg} ${row.last_user_msg}`.toLowerCase();
  const delta = row.delta_text.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    let points = 0;
    if (title.includes(token)) points += 60;
    if (anchors.includes(token)) points += 45;
    if (project.includes(token)) points += 35;
    if (users.includes(token)) points += 30;
    let count = 0, i = 0;
    while (count < 5 && (i = delta.indexOf(token, i)) >= 0) {
      count++;
      i += token.length;
    }
    if (count) points += 12 + count * 3;
    if (!points) return 0;
    score += points;
  }
  return score + 25 / (1 + Math.log1p(Math.max(0, now - row.updated_at) / 21600000));
}

function result(row, tokens) {
  let turns;
  try { turns = JSON.parse(row.preview_json); } catch { turns = []; }
  const recent = (Array.isArray(turns) ? turns : []).slice(-10)
    .filter(t => t?.role === "assistant" || (t?.role === "user" && isSubstantiveUserMsg(t.text)))
    .map(t => `${t.role === "user" ? "You" : "Pi"}: ${oneLine(t.text).slice(0, 500)}`);
  const matches = [];
  for (const line of tokens.length ? row.delta_text.split("\n") : []) {
    const lower = line.toLowerCase();
    const index = Math.min(...tokens.map(t => lower.indexOf(t)).filter(i => i >= 0));
    if (!Number.isFinite(index)) continue;
    const start = Math.max(0, index - 10);
    matches.push((start ? "…" : "") + oneLine(line.slice(start, start + 200)));
    if (matches.length === 3) break;
  }
  const title = oneLine(row.auto_title || row.session_name || row.first_user_msg || row.session_id).slice(0, 160);
  const snippet = matches[0] || recent.at(-1) || oneLine(row.anchors || row.last_user_msg || title).slice(0, 240);
  return { path: row.session_path, title, cwd: row.cwd, project: oneLine(row.project).slice(0, 100),
    updated: row.updated_at, turns: row.user_turns, snippet, preview: [...matches, ...recent] };
}

export function querySessions(db, { query = "", live = [], now = Date.now(), limit = 50, hideNoise = true } = {}) {
  const tokens = [...new Set(query.toLowerCase().trim().split(/\s+/).filter(Boolean))];
  // FTS5 trigrams work across word boundaries and unsegmented CJK. Verify all terms
  // literally, including shorter terms which have no trigram postings.
  const match = tokens.filter(t => [...t].length >= 3).map(t => `"${t.replaceAll('"', '""')}"`).join(" AND ");
  const sql = match ? "SELECT s.* FROM home_fts JOIN sessions s ON s.rowid=home_fts.rowid WHERE home_fts MATCH ?"
    : "SELECT * FROM sessions ORDER BY updated_at DESC";
  const excluded = new Set(live), best = [];
  for (const row of db.prepare(sql).iterate(...(match ? [match] : []))) {
    if (excluded.has(row.session_path)) continue;
    if (!tokens.length) {
      if (hideNoise && (row.user_turns < 2 || !row.delta_text.split("\n").some(line =>
        line.startsWith("U: ") && isSubstantiveUserMsg(line.slice(3))))) continue;
      best.push({ row });
      if (best.length >= limit) break;
      continue;
    }
    const score = relevance(row, tokens, now);
    if (!score || (best.length === limit && score < best.at(-1).score)) continue;
    best.push({ row, score });
    best.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at);
    if (best.length > limit) best.pop();
  }
  return best.map(({ row }) => result(row, tokens));
}
