import * as fs from "node:fs";
import * as path from "node:path";

const SMALL_FILE_LIMIT = 1.5 * 1024 * 1024;
const HEAD_SLICE_BYTES = 256 * 1024;
const TAIL_SLICE_BYTES = 2 * 1024 * 1024;
const MAX_DELTA_TEXT = 24 * 1024;
const MAX_PREVIEW_ITEMS = 10;

const GENERIC_ASIDE_RE = /^aside:(aside-\d+|\d+)$/i;
const IGNORED_ANCHORS = new Set(["pi-things", "pi-coding-agent", "pi-tui", "pi-agent"]);
const RANDOM_MCP_RE = /^pi-mcp-[0-9a-f]{8,}$/i;
const TRIVIAL_MSG_RE =
  /^(好|好的|好呀|好吧|好，?试试看?|好，?我们试试|可以|行|行吧|嗯|嗯\?|嗯？|哦|ok|okay|yes|yep|y|no|继续|继续啊|开干|开始|开始吧|干|试下|试试|试试看|试一下|看看|看下|聊一下这个|聊聊这个|谢谢|谢了|收到|了解|明白|对|是的|没问题|搞定|好了|done|go|continue|lgtm|👍|\?+|？+|。+|\.+)[。！!？?~]*$/i;

const TS_RE = /"timestamp"\s*:\s*"(\d{4}-\d{2}-\d{2}T[^"]+)"/;

function parseIsoMs(ts) {
  if (!ts || typeof ts !== "string") return 0;
  const v = Date.parse(ts);
  return Number.isFinite(v) ? v : 0;
}

function readSlice(fd, offset, length) {
  if (length <= 0) return "";
  const buf = Buffer.allocUnsafe(length);
  const n = fs.readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, n).toString("utf8");
}

/**
 * Extract the first timestamp >= offset by scanning forward to the next newline.
 * Returns { tsMs, lineStart } or null if none found in window.
 */
function probeTimestampAt(fd, fileSize, offset) {
  const win = Math.min(64 * 1024, fileSize - offset);
  if (win <= 0) return null;
  const chunk = readSlice(fd, offset, win);
  let pos = 0;
  if (offset > 0) {
    const nl = chunk.indexOf("\n");
    if (nl === -1) return null;
    pos = nl + 1;
  }
  while (pos < chunk.length) {
    const nextNl = chunk.indexOf("\n", pos);
    const lineEnd = nextNl === -1 ? chunk.length : nextNl;
    const head = chunk.slice(pos, Math.min(lineEnd, pos + 600));
    const m = TS_RE.exec(head);
    if (m) {
      const tsMs = parseIsoMs(m[1]);
      if (tsMs > 0) return { tsMs, lineStart: offset + pos };
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return null;
}

/**
 * Binary search byte offset where entry.timestamp >= targetMs in a large forked jsonl file.
 * Falls back safely to a slightly earlier offset so no delta lines are missed.
 */
export function findForkOffset(fd, fileSize, targetMs) {
  if (fileSize <= SMALL_FILE_LIMIT || !targetMs) return 0;
  let lo = 0;
  let hi = fileSize;
  for (let i = 0; i < 20 && hi - lo > 64 * 1024; i++) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = probeTimestampAt(fd, fileSize, mid);
    if (!probe) {
      // Very long line at mid; nudge window backward to avoid skipping past fork
      hi = Math.max(lo, mid - 32 * 1024);
      continue;
    }
    if (probe.tsMs < targetMs) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Math.max(0, lo - 64 * 1024);
}

function projectNameFromCwd(cwd) {
  if (!cwd) return "unknown";
  const norm = cwd.replace(/\/+$/, "");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length === 0) return "/";
  const last = parts[parts.length - 1];
  if (last === ".wt" && parts.length >= 2) return parts[parts.length - 2];
  if (parts.includes(".wt")) {
    const idx = parts.indexOf(".wt");
    if (idx > 0) return `${parts[idx - 1]}/${parts[idx + 1] || ""}`.replace(/\/$/, "");
  }
  return last;
}

function cleanText(text) {
  if (!text) return "";
  return String(text)
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function extractAnchorsFromText(text, anchorCounts) {
  if (!text) return;
  const add = (key, weight = 1) => {
    if (!key || key.length < 2 || key.length > 60) return;
    const low = key.toLowerCase();
    if (IGNORED_ANCHORS.has(low) || RANDOM_MCP_RE.test(low)) return;
    anchorCounts.set(key, (anchorCounts.get(key) || 0) + weight);
  };

  for (const m of text.matchAll(/(?:pi-things|projects?|repos?)\/([a-zA-Z0-9._-]{2,40})/g)) {
    add(m[1], 3);
  }
  // Named pi-* packages mentioned directly
  for (const m of text.matchAll(/\b(pi-[a-z0-9][a-z0-9-]{1,30})\b/gi)) {
    add(m[1].toLowerCase(), 3);
  }
  // Host and repository / document anchors
  for (const m of text.matchAll(/https?:\/\/([a-zA-Z0-9.-]+(?:\/[a-zA-Z0-9._/-]{1,40})?)/g)) {
    const raw = m[1].replace(/\/+$/, "");
    add(raw.split("/").slice(0, 3).join("/").slice(0, 48), 2);
  }
  // Ports like 17799 / 15900 / 17788
  for (const m of text.matchAll(/(?:localhost|127\.0\.0\.1|:)(\d{4,5})\b/g)) {
    add(`:${m[1]}`, 1);
  }
}

function extractToolPaths(content, anchorCounts) {
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (!item || item.type !== "toolCall") continue;
    const args = item.arguments;
    if (!args || typeof args !== "object") continue;
    const p = args.path || args.file || args.cwd;
    if (typeof p === "string") {
      extractAnchorsFromText(p, anchorCounts);
      const base = path.basename(p);
      if (base && base.length >= 4 && base.length <= 36 && !base.endsWith(".jsonl")) {
        anchorCounts.set(base, (anchorCounts.get(base) || 0) + 1);
      }
    }
    if (typeof args.command === "string") {
      extractAnchorsFromText(args.command, anchorCounts);
    }
  }
}

export function isSubstantiveUserMsg(text) {
  const s = cleanText(text);
  if (!s || s.length < 4) return false;
  if (TRIVIAL_MSG_RE.test(s)) return false;
  // Filter noisy internal system/handoff wrapper prefixes
  if (s.startsWith("[parallel-watch]")) return false;
  return true;
}

function compactTitle(raw, maxLen = 46) {
  let s = cleanText(raw)
    .replace(/^│\s*/, "")
    .replace(/https?:\/\/\S+/g, (u) => {
      const m = u.match(/\/(?:collabpage|page)\/(\d+)/);
      return m ? `doc:${m[1]}` : "";
    })
    .replace(/\s+/g, " ")
    .trim();
  // Take first sentence/clause if long
  const cut = s.split(/[。！？\n]/)[0]?.trim() || s;
  if (cut.length >= 6 && cut.length <= maxLen) return cut;
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1).trimEnd() + "…";
}

function topicScore(msg) {
  const s = cleanText(msg);
  if (!isSubstantiveUserMsg(s)) return -1;
  // Prefer informative messages (12..140 chars) with concrete nouns/terms over tiny replies or huge pastes
  let score = 0;
  if (s.length >= 10 && s.length <= 160) score += 30;
  else if (s.length > 160) score += 15;
  else score += s.length;
  if (/[a-zA-Z0-9_-]{3,}/.test(s)) score += 12;
  if (/[\u4e00-\u9fff]{3,}/.test(s)) score += 10;
  // Slightly penalize pure error pastes or handoff boilerplate
  if (/^(请先读取|\/\S+\/|error:|traceback|typeerror)/i.test(s)) score -= 12;
  return score;
}

function buildHeuristicTitle({ sessionName, project, userMsgs, anchorCounts }) {
  // 1. Respect explicit meaningful session name (ignore generic aside:aside-1)
  if (sessionName && !GENERIC_ASIDE_RE.test(sessionName.trim())) {
    return compactTitle(sessionName.replace(/^aside:/i, ""), 44);
  }

  // 2. Pick the most informative user message among early + recent substantive turns
  const substantive = userMsgs.filter(isSubstantiveUserMsg);
  const candidates = [...substantive.slice(0, 5), ...substantive.slice(-2)];
  let chosen = "";
  let best = -1;
  for (let i = 0; i < candidates.length; i++) {
    const m = candidates[i];
    // Slight preference for earlier topic-setting messages
    const sc = topicScore(m) + (i === 0 ? 4 : 0);
    if (sc > best) {
      best = sc;
      chosen = m;
    }
  }
  if (!chosen) chosen = userMsgs[userMsgs.length - 1] || "";

  // 3. Check if a prominent subproject/package anchor differs from cwd project
  const topAnchors = [...anchorCounts.entries()]
    .filter(([k]) => {
      const low = k.toLowerCase();
      return (
        low !== project.toLowerCase() &&
        !k.startsWith(":") &&
        !IGNORED_ANCHORS.has(low) &&
        !RANDOM_MCP_RE.test(low)
      );
    })
    .sort((a, b) => b[1] - a[1]);
  const leadAnchor = topAnchors.find(([k, w]) => w >= 4 && /^pi-[a-z0-9-]+$/i.test(k))?.[0];

  const base = chosen ? compactTitle(chosen, leadAnchor ? 32 : 44) : `${project} session`;
  if (leadAnchor && !base.toLowerCase().includes(leadAnchor.toLowerCase())) {
    return `${leadAnchor} · ${base}`;
  }
  return base;
}

function parseLinesFromText(text, minTsMs, state) {
  const lines = text.split("\n");
  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const tsMs = parseIsoMs(obj.timestamp);
    if (tsMs > state.lastTsMs) state.lastTsMs = tsMs;

    if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
      // Only take session_info belonging to this session (>= fork time) or latest if non-fork
      if (!minTsMs || !tsMs || tsMs >= minTsMs) {
        state.sessionName = obj.name.trim();
      }
      continue;
    }

    if (minTsMs && tsMs && tsMs < minTsMs) continue;

    if (obj.type === "message" && obj.message) {
      const role = obj.message.role;
      const content = obj.message.content;
      if (role === "user") {
        const raw = extractMessageText(content);
        const cleaned = cleanText(raw);
        if (!cleaned) continue;
        state.userTurns += 1;
        if (!state.firstUserMsg) state.firstUserMsg = cleaned.slice(0, 240);
        state.lastUserMsg = cleaned.slice(0, 240);
        state.userMsgs.push(cleaned.slice(0, 300));
        extractAnchorsFromText(raw, state.anchorCounts);
        state.dialogue.push({ role: "user", text: cleaned.slice(0, 500), ts: tsMs });
        state.deltaChunks.push(`U: ${cleaned.slice(0, 800)}`);
      } else if (role === "assistant") {
        extractToolPaths(content, state.anchorCounts);
        const raw = extractMessageText(content);
        const cleaned = cleanText(raw);
        if (!cleaned) continue;
        extractAnchorsFromText(raw, state.anchorCounts);
        state.dialogue.push({ role: "assistant", text: cleaned.slice(0, 500), ts: tsMs });
        state.deltaChunks.push(`A: ${cleaned.slice(0, 600)}`);
      }
    }
  }
}

export function parseSessionFile(filePath, statOpt = null) {
  const st = statOpt || fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const headChunk = readSlice(fd, 0, Math.min(16 * 1024, st.size));
    const nl = headChunk.indexOf("\n");
    const firstLine = nl === -1 ? headChunk : headChunk.slice(0, nl);
    let header;
    try {
      header = JSON.parse(firstLine);
    } catch {
      return null;
    }
    if (header?.type !== "session") return null;

    const sessionId = String(header.id || path.basename(filePath, ".jsonl"));
    const cwd = String(header.cwd || "");
    const project = projectNameFromCwd(cwd);
    const parentSession = String(header.parentSession || "");
    const isFork = Boolean(parentSession);
    const createdAt = parseIsoMs(header.timestamp) || Math.floor(st.mtimeMs);
    const minTsMs = isFork ? createdAt : 0;

    const state = {
      sessionName: "",
      userTurns: 0,
      firstUserMsg: "",
      lastUserMsg: "",
      userMsgs: [],
      anchorCounts: new Map(),
      dialogue: [],
      deltaChunks: [],
      lastTsMs: createdAt,
    };

    if (st.size <= SMALL_FILE_LIMIT) {
      const full = readSlice(fd, 0, st.size);
      parseLinesFromText(full, minTsMs, state);
    } else if (isFork) {
      const startOff = findForkOffset(fd, st.size, createdAt);
      const remaining = st.size - startOff;
      if (remaining <= 4 * 1024 * 1024) {
        const text = readSlice(fd, startOff, remaining);
        parseLinesFromText(text, minTsMs, state);
      } else {
        const headDelta = readSlice(fd, startOff, 512 * 1024);
        const tailDelta = readSlice(fd, st.size - TAIL_SLICE_BYTES, TAIL_SLICE_BYTES);
        parseLinesFromText(headDelta, minTsMs, state);
        parseLinesFromText(tailDelta, minTsMs, state);
      }
    } else {
      const headText = readSlice(fd, 0, HEAD_SLICE_BYTES);
      const tailOff = Math.max(HEAD_SLICE_BYTES, st.size - TAIL_SLICE_BYTES);
      const tailText = readSlice(fd, tailOff, st.size - tailOff);
      parseLinesFromText(headText, 0, state);
      parseLinesFromText(tailText, 0, state);
    }

    // Keep top anchors
    const anchors = [...state.anchorCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([k]) => k)
      .join(" ");

    const autoTitle = buildHeuristicTitle({
      sessionName: state.sessionName,
      project,
      userMsgs: state.userMsgs,
      anchorCounts: state.anchorCounts,
    });

    // Keep last MAX_PREVIEW_ITEMS dialogue entries
    const preview = state.dialogue.slice(-MAX_PREVIEW_ITEMS);

    // Keep both opening and latest topics searchable.
    let deltaText = state.deltaChunks.join("\n");
    if (deltaText.length > MAX_DELTA_TEXT) {
      const headBudget = Math.floor(MAX_DELTA_TEXT * 0.3);
      const tailBudget = MAX_DELTA_TEXT - headBudget - 10;
      deltaText = deltaText.slice(0, headBudget) + "\n...\n" + deltaText.slice(-tailBudget);
    }

    const updatedAt = Math.max(state.lastTsMs || 0, Math.floor(st.mtimeMs));

    return {
      session_path: filePath,
      session_id: sessionId,
      cwd,
      project,
      parent_session: parentSession,
      is_fork: isFork,
      session_name: state.sessionName,
      auto_title: autoTitle,
      title_source: "heuristic",
      created_at: createdAt,
      updated_at: updatedAt,
      file_mtime_ms: Math.floor(st.mtimeMs),
      file_size: st.size,
      user_turns: state.userTurns,
      first_user_msg: state.firstUserMsg,
      last_user_msg: state.lastUserMsg,
      anchors,
      preview_json: JSON.stringify(preview),
      delta_text: deltaText,
    };
  } finally {
    fs.closeSync(fd);
  }
}
