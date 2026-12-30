const palette = {
  base: "1e1e2e", selected: "3b405c", activeBg: "26283b", warmBg: "353028", soft: "9399b2", sub: "a6adc8",
  text: "cdd6f4", bright: "ffffff", blue: "89b4fa", warm: "f9e2af", red: "f38ba8",
  lavender: "b4befe", muted: "7f849c", mantle: "181825", border: "45475a",
};
const rgb = key => (palette[key] ?? key).match(/../g).map(s => parseInt(s, 16)).join(";");
const paint = (text, fg, bg, bold) => `\x1b[0;${bold ? "1;" : ""}38;2;${rgb(fg)};48;2;${rgb(bg)}m${text}`;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const clusters = text => Array.from(segmenter.segment(text), g => g.segment);
function cells(g) {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(g)) return 0;
  if (/[\p{Emoji_Presentation}\uFE0F\u20e3]/u.test(g)) return 2;
  return /^[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{17000}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3ffff}]/u.test(g) ? 2 : 1;
}
export const width = text => clusters(text).reduce((n, g) => n + cells(g), 0);
function take(text, size, tail = false) {
  let used = 0, out = "";
  const chars = clusters(text);
  if (tail) chars.reverse();
  for (const char of chars) {
    if ((used += cells(char)) > size) break;
    out = tail ? char + out : out + char;
  }
  return out;
}
function clip(text, size) {
  if (size <= 0) return "";
  return width(text) <= size ? text : take(text, size - 1) + "…";
}
const ansi16 = ["45475a", "red", "a6e3a1", "warm", "blue", "f5c2e7", "94e2d5", "bac2de",
  "585b70", "red", "a6e3a1", "warm", "blue", "f5c2e7", "94e2d5", "sub"];
const escapes = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f]).*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\p{Cc}\p{Bidi_Control}]/gsu;

// Fit desktop-wide captured lines into narrow preview boxes without losing style or content.
function fitPreview(raw, size) {
  const plain = String(raw).replace(escapes, "");
  if (width(plain) <= size) return raw;
  const trimmed = plain.trim();
  // Pure horizontal rules / table dividers from wide desktop panes -> 1 clean rule row.
  if (trimmed && /^[╭╮╰╯┌┐└┘├┤┬┴┼─━═┄┈\-=_]+$/u.test(trimmed)) {
    const ch = /[━═]/.test(trimmed) ? trimmed.match(/[━═]/)[0] : "─";
    return raw.replace(trimmed, ch.repeat(Math.max(1, size))).replace(/^\s+/, "");
  }
  let out = String(raw);
  // 1) Collapse long leading desktop right-alignment spaces (even across SGR resets).
  const leadingSpaces = plain.match(/^ +/)?.[0].length ?? 0;
  if (leadingSpaces >= 8) out = out.replace(/^((?:\x1b\[[\d;]*m)*)(?: +(?:\x1b\[[\d;]*m)*)+/, m => (m.match(/\x1b\[[\d;]*m/g) || []).join(""));
  // 2) Collapse long box-rule runs (e.g. "╭─ title ────────── meta ─╮") and table/column padding.
  out = out.replace(/([─━═┄┈])\1{3,}/gu, "$1$1");
  out = out.replace(/ {3,}/g, "  ").replace(/│ {2,}/g, "│ ").replace(/ {2,}│/g, " │");
  // If an originally right-aligned line now fits on one row, right-align it inside the preview box.
  if (leadingSpaces >= 8) {
    const w = width(out.replace(escapes, ""));
    if (w < size) out = " ".repeat(size - w) + out;
  }
  return out;
}

// Regenerate foreground styles only, never replay terminal escapes from a pane.
function wrapAnsi(raw, size, state, reflow = false) {
  const styles = [], out = [];
  let { fg, weight } = state;
  let removed = 0;
  const source = reflow ? fitPreview(raw, size) : raw;
  const text = String(source).replace(escapes, (seq, at) => {
    const pos = at - removed;
    removed += seq.length;
    if (!/^\x1b\[[\d;]*m$/.test(seq)) return "";
    const codes = seq.slice(2, -1).split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const n = codes[i];
      if (!n) fg = weight = "";
      else if (n === 1 || n === 2) weight = n + ";";
      else if (n === 22) weight = "";
      else if (n === 39) fg = "";
      else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) fg = `38;2;${rgb(ansi16[n < 90 ? n - 30 : n - 82])}`;
      else if (n === 38 || n === 48 || n === 58) {
        const mode = codes[++i], count = mode === 5 ? 1 : mode === 2 ? 3 : 0;
        if (!count || i + count >= codes.length) break;
        const values = codes.slice(i + 1, i + 1 + count);
        if (n === 38 && values.every(v => v <= 255)) fg = `38;${mode};${values.join(";")}`;
        i += count;
      }
    }
    styles.push({ pos, fg, weight });
    return "";
  });
  const tone = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u.test(text) ? "blue" : /[❌✗]|error|fail/i.test(text) ? "red" : "text";
  const fallback = `38;2;${rgb(tone)}`, bg = `48;2;${rgb("mantle")}`;
  const segs = Array.from(segmenter.segment(text), ({ segment, index }) => ({ s: segment, i: index, w: cells(segment) }));
  let code = "", used = 0, next = 0, style = state, last;
  function flush() { out.push(code + " ".repeat(Math.max(0, size - used))); code = ""; used = 0; last = undefined; }
  function emit(seg) {
    while (styles[next]?.pos <= seg.i) style = styles[next++];
    if (!code || last !== style) code += `\x1b[0;${style.weight}${style.fg || fallback};${bg}m`;
    last = style;
    code += seg.s;
    used += seg.w;
  }
  const wordChar = c => /[A-Za-z0-9_./:-]/.test(c);
  for (let k = 0; k < segs.length; ) {
    const seg = segs[k];
    if (seg.w > size) { k++; continue; }
    if (reflow && used > 0 && wordChar(seg.s)) {
      let end = k, wordW = 0;
      while (end < segs.length && wordChar(segs[end].s)) wordW += segs[end++].w;
      if (used + wordW > size && wordW <= size) {
        flush();
        while (k < end) emit(segs[k++]);
        continue;
      }
    }
    if (used + seg.w > size) {
      flush();
      if (reflow && seg.s === " ") { k++; continue; }
    }
    emit(seg);
    k++;
  }
  out.push(code + " ".repeat(Math.max(0, size - used)));
  // capture-pane -e doesn't repeat an unchanged foreground on the next line.
  Object.assign(state, { fg, weight });
  return out;
}

export function matches(item, query) {
  const hay = [item.name, item.at, item.text, item.action, item.kind, item.group].join(" ").toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => {
    let i = 0;
    for (const ch of word) {
      const next = hay.indexOf(ch, i);
      if (next < 0) return false;
      i = next + ch.length;
    }
    return true;
  });
}

function detail(t, now) {
  const seconds = Math.max(0, Math.floor((now - t.since) / 1000));
  const age = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
  return (t.action || t.kind) + (t.since != null ? ` · ${age}` : "");
}

function age(updated, now) {
  const s = Math.max(0, Math.floor((now - updated) / 1000));
  return (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`) + " ago";
}

// Coordinates are zero-based terminal cells. Drawing and hit testing use the same layout.
export function render(ui, cols, rows, now = Date.now()) {
  const span = cols - 4, bottom = rows - 1;
  const searching = ui.search != null, search = (ui.search ?? "").trim();
  const filtered = ui.items.filter(t => matches(t, search));
  const history = searching ? ui.history ?? [] : [];
  const pattern = search && new RegExp(search.split(/\s+/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "giu");
  const group = name => filtered.filter(t => t.group === name);
  const turns = group("turn"), work = group("work"), quiet = group("quiet"), later = group("later"), parked = group("parked");
  const expanded = ui.expanded, showParked = parked.length > 0, expandedParked = showParked && Boolean(ui.expandedParked);
  const live = [...turns, ...work, ...quiet, ...later, ...parked];
  const visible = searching ? [...live, ...history] : [
    ...turns, ...work, ...quiet,
    { id: "later" }, ...(expanded ? later : []),
    ...(showParked ? [{ id: "parked" }, ...(expandedParked ? parked : [])] : []),
  ];
  const selected = visible.find(t => t.id === ui.selected) ?? visible.find(t => t.group) ?? visible[0] ?? { id: "" };
  const closed = selected.group === "history", mobile = ui.mode === "fullscreen";
  const hasPreview = (mobile && rows >= 18 && Boolean(selected.group)) || (closed && rows >= 13);
  const compact = mobile && hasPreview;
  const previewH = !hasPreview ? 0 : !mobile ? Math.min(9, rows - 6) : Math.max(8, Math.min(rows - 8, Math.round((rows - 2) * .64)));
  const listBottom = hasPreview ? rows - previewH : bottom;
  let offset;
  const historyHint = "↑↓ · ↵ revive · ^f fork · ^u/^d · Esc";
  const tone = t => t.kind === "error" ? "red" : t.group === "turn" ? "warm" : t.group === "work" ? "blue" : t.group === "later" ? "lavender" : "muted";
  const lines = [], fixed = new Map(), hits = [], fixedHits = [], positions = new Map();
  function put(y, x, size, value, fg = "text", bg = "base", bold = false, highlight = false) {
    const n = Math.min(size, cols - x);
    if (n < 1 || x < 0) return;
    const text = clip(String(value).replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "), n);
    const label = highlight && pattern ? text.replace(pattern, m => paint(m, "warm", bg, true) + paint("", fg, bg, bold)) : text;
    (lines[y] ??= []).push({ x, code: paint(label + " ".repeat(n - width(text)), fg, bg, bold) });
  }
  function hit(y, x, w, h, type, id) { hits.push({ x, y, w, h, type, id }); }
  const box = Math.floor(cols / 3);
  put(0, 2, span - box, "Pi Home", "text", "base", true);
  put(0, cols - 2 - box, box, searching ? ` ${take(ui.search, box - 2, true)}▏` : " / Search", searching ? "blue" : "muted", "mantle");
  hit(0, cols - 2 - box, box, 1, "search");
  let y = compact ? 1 : 2;
  function row(t) {
    const turn = t.group === "turn", isShelved = t.group === "later" || t.group === "parked";
    const active = ui.mode === "sidebar" && ui.focused === false;
    const isSel = selected === t && !active;
    const isHost = t.id === ui.activePane;
    const isReplying = active && isHost && ui.replying === t.id;
    const bg = isSel ? "selected" : isReplying ? "warmBg" : isHost && active ? "activeBg" : "base";
    if (compact) {
      positions.set(t.id, { y, h: 1 });
      hit(y, 0, cols, 1, "open", t.id);
      const percent = t.percent == null ? "" : `  ${t.percent}%`;
      const right = Math.min(Math.floor(span / 2), width(t.at) + percent.length);
      put(y, 0, cols, isSel ? "▎ ●" : "  ●", tone(t), bg, isSel);
      put(y, 4, span - right - 3, t.name, isSel ? "bright" : t.group === "parked" ? "sub" : "text", bg, true);
      put(y, cols - 2 - right, right - percent.length, t.at, isSel ? "text" : "soft", bg);
      put(y++, cols - 2 - percent.length, percent.length, percent, isSel ? "text" : "sub", bg);
      return;
    }
    const color = tone(t);
    const showBody = turn && ui.mode !== "sidebar";
    const summary = showBody ? t.text || t.kind : "", first = take(summary, span);
    const h = showBody ? 3 + Number(first !== summary) : 2;
    positions.set(t.id, { y, h });
    hit(y, 0, cols, h, "open", t.id);
    for (let i = 0; i < h; i++) {
      const rail = isSel || isHost ? "▎" : "";
      put(y + i, 0, cols, rail, isSel ? color : isReplying ? "warm" : active ? "muted" : color, bg, isSel || isReplying);
    }
    const button = isReplying ? "typing…" : isShelved ? "[ Restore ]" : isSel ? "[ Later ]" : "";
    const left = span - (button ? button.length + 1 : 0);
    const name = Math.min(width(t.name) + 1, Math.floor(left * .62));
    put(y, 2, name, t.name, isSel || isReplying ? "bright" : t.group === "parked" ? "sub" : "text", bg, true);
    put(y, 2 + name, left - name, t.at, isSel || isReplying ? "text" : "soft", bg);
    if (button) {
      const x = cols - 2 - button.length;
      put(y, x, button.length, button, isReplying ? "warm" : isSel ? "bright" : "sub", bg, isSel || isReplying);
      if (!isReplying) hit(y, x, button.length, 1, isShelved ? "restore" : "later", t.id);
    }
    const label = turn ? t.kind + (t.seen ? " · seen" : "") : detail(t, now);
    put(y + 1, 2, span - 6, label, turn ? color : isSel ? "text" : "sub", bg);
    if (t.percent != null) put(y + 1, cols - 8, 6, `${t.percent}%`.padStart(6), isSel ? "text" : "soft", bg);
    if (showBody) {
      put(y + 2, 2, span, first, "sub", bg);
      if (h === 4) put(y + 3, 2, span, summary.slice(first.length), "sub", bg);
    }
    y += h;
  }
  const groups = searching ? [["LIVE", live]] : [["YOUR TURN", turns], ["WORKING", work], ["QUIET", quiet]];
  for (const [label, list] of groups) {
    if (!list.length) continue;
    put(y++, 2, span, label, list === turns ? "warm" : "soft", "base", true);
    list.forEach(row);
    y += compact ? 1 : 2;
  }
  const pinShelf = !searching && !expanded && !expandedParked;
  const shelfGap = showParked ? (listBottom >= 10 ? 2 : 1) : 0;
  const pinnedRows = pinShelf ? 1 + (showParked ? shelfGap + 1 : 0) : 0;
  const scrollBottom = listBottom - pinnedRows;
  if (searching) {
    put(y++, 2, span, search ? `HISTORY · ${history.length}` : "RECENT", "soft", "base", true);
    for (const t of history) {
      const sel = t === selected, bg = sel ? "selected" : "base", button = "[ Revive ]";
      positions.set(t.id, { y, h: 3 });
      hit(y, 0, cols, 3, "open", t.id);
      for (let i = 0; i < 3; i++) put(y + i, 0, cols, sel ? "▎" : "", "lavender", bg);
      put(y, 2, span - (sel ? button.length + 1 : 0), t.title, sel ? "bright" : "text", bg, true, true);
      if (sel) {
        const x = cols - 2 - button.length;
        put(y, x, button.length, button, "bright", bg, true);
        hit(y, x, button.length, 1, "enter", t.id);
      }
      put(y + 1, 2, span, `${t.project} · ${age(t.updated, now)}`, "lavender", bg, false, true);
      put(y + 2, 2, span, t.snippet, "sub", bg, false, true);
      y += 3;
    }
  } else {
    if (!filtered.length) put(y++, 2, span, "No Pi windows.", "sub");
    const shelves = [
      { id: "later", title: "Later", list: later, open: expanded, color: "sub", rail: "blue" },
      ...(showParked ? [{ id: "parked", title: "Parked", list: parked, open: expandedParked, color: "muted", rail: "muted" }] : []),
    ];
    if (pinShelf) {
      // Pin collapsed shelf rows in the fixed layer so they can never duplicate into scrolled rows.
      shelves.forEach((s, idx) => {
        const rowY = scrollBottom + (idx ? 1 + shelfGap : 0);
        if (idx) for (let g = 0; g < shelfGap; g++) fixed.set(scrollBottom + 1 + g, []);
        const sel = selected.id === s.id && !(ui.mode === "sidebar" && ui.focused === false);
        const bg = sel ? "selected" : "base";
        const text = `${s.title} (${s.list.length})  ${compact ? "" : s.list.map(t => t.name).join(" · ")}`;
        positions.set(s.id, { y: rowY, h: 1, pinned: true });
        const label = clip(text, span);
        fixed.set(rowY, [
          { x: 0, code: paint((sel ? "▎" : "") + " ".repeat(Math.max(0, cols - (sel ? 1 : 0))), s.rail, bg, true) },
          { x: 2, code: paint(label + " ".repeat(Math.max(0, span - width(label))), sel ? "bright" : s.color, bg, s.id === "later" || sel) },
        ]);
        fixedHits.push({ x: 0, y: rowY, w: cols, h: 1, type: "expand", id: s.id });
      });
    } else {
      const shelfRows = shelves.reduce((sum, s) => sum + 1 + (s.open ? s.list.length * (compact ? 1 : 2) : 0), 0) + shelfGap;
      y = Math.max(y - Number(compact), listBottom - shelfRows);
      shelves.forEach((s, idx) => {
        if (idx) y += shelfGap;
        const sel = selected.id === s.id && !(ui.mode === "sidebar" && ui.focused === false);
        const bg = sel ? "selected" : "base";
        const text = `${s.title} (${s.list.length})  ${s.open || compact ? "" : s.list.map(t => t.name).join(" · ")}`;
        positions.set(s.id, { y, h: 1 });
        hit(y, 0, cols, 1, "expand", s.id);
        put(y, 0, cols, sel ? "▎" : "", s.rail, bg, true);
        put(y++, 2, span, text, sel ? "bright" : s.color, bg, s.id === "later" || sel);
        if (s.open) s.list.forEach(row);
      });
    }
  }
  if (hasPreview) {
    if (mobile) fixedHits.push({ x: 0, y: listBottom, w: cols, h: previewH, type: closed ? "enter" : "focus", id: selected.id });
    const border = text => paint(text, "border", "mantle");
    function edge(y, left, right, label, color, action, type) {
      const button = action && cols >= action.length + 9 ? action : "";
      const x = cols - 3 - button.length;
      const title = clip(label.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "), x - (button ? 6 : 3));
      const gap = Math.max(0, cols - 5 - width(title) - (button ? button.length + 3 : 0));
      const code = border(left + "─") + paint(` ${title} `, color, "mantle", y !== bottom) + border("─".repeat(gap))
        + (button ? paint(` ${button} `, "blue", "mantle", true) + border("─") : "") + border(right);
      fixed.set(y, [{ x: 0, code }]);
      if (button && type) fixedHits.push({ x, y, w: button.length, h: 1, type, id: selected.id });
    }
    if (closed) edge(listBottom, "╭", "╮", `${selected.project} · ${age(selected.updated, now)} · ${selected.turns} turns`, "lavender");
    else edge(listBottom, "╭", "╮", `● ${selected.name} · ${selected.at}`, tone(selected), "Open ↗");
    const bodyRows = previewH - 2, bodyWidth = Math.max(0, span);
    const raw = closed ? selected.preview : ui.preview?.id === selected.id ? ui.preview.lines : [];
    const content = raw.length ? raw : [closed ? selected.snippet : ui.preview?.id === selected.id ? "(empty)" : "Loading live output…"];
    const state = { fg: "", weight: "" };
    const wrapped = content.flatMap(line => {
      if (closed) {
        line = line.replace(escapes, "");
        if (pattern) line = line.replace(pattern, m => `\x1b[1;38;2;${rgb("warm")}m${m}\x1b[0m`);
      }
      return wrapAnsi(line, bodyWidth, state, true);
    });
    const max = Math.max(0, wrapped.length - bodyRows);
    if (closed) offset = Math.max(0, Math.min(max, ui.offset ?? (search ? 0 : max)));
    for (let i = 0; i < bodyRows; i++) {
      const code = border("│ ") + (wrapped[i + (offset ?? max)] ?? " ".repeat(bodyWidth)) + border(" │");
      fixed.set(listBottom + 1 + i, [{ x: 0, code }]);
    }
    const isShelved = selected.group === "later" || selected.group === "parked";
    if (ui.error) edge(bottom, "╰", "╯", ui.error, "red");
    else if (closed) edge(bottom, "╰", "╯", historyHint, "muted");
    else edge(bottom, "╰", "╯", "tap box to open", "muted", isShelved ? "[ Restore ]" : "[ Later ]", isShelved ? "restore" : "later");
  }
  const replying = ui.mode === "sidebar" && ui.focused === false && ui.replying && ui.replying === ui.activePane;
  const hint = ui.mode === "sidebar"
    ? (replying ? "typing · ↵ send & back · Esc cancel"
      : ui.focused === false ? "in Pi · M-0 or ^b Space back to list"
      : selected.group === "later" ? "↑↓ · l restore · p park · ↵ enter · Esc hide"
      : selected.group === "parked" ? "↑↓ · p restore · l later · ↵ enter · Esc hide"
      : "↑↓ · i type · ↵ enter · l later · Esc hide")
    : "tap open · l later · p park";
  const footer = searching ? (closed ? historyHint : "↑↓ · ↵ enter · Esc") : hint;
  put(-1, 2, span, ui.error || footer, ui.error ? "red" : replying ? "warm" : "muted");
  const contentEnd = pinShelf && filtered.length ? Math.max(0, y - (compact ? 1 : 2)) : y;
  const maxScroll = Math.max(0, contentEnd - scrollBottom);
  let scroll = Math.max(0, Math.min(ui.scroll, maxScroll));
  const spot = positions.get(selected.id);
  if (ui.reveal && spot && !spot.pinned) {
    scroll = Math.max(0, Math.min(maxScroll, Math.min(spot.y - 1, Math.max(scroll, spot.y + spot.h - scrollBottom))));
  }
  const listRow = i => i === 0 ? 0 : i + scroll;
  const output = Array.from({ length: rows }, (_, i) => {
    const entries = fixed.get(i) ?? (i === bottom ? lines[-1] : lines[listRow(i)]);
    const isPinnedShelf = pinShelf && i >= scrollBottom && i < listBottom;
    const bg = fixed.has(i) && !isPinnedShelf ? "mantle" : "base";
    return `\x1b[${i + 1};1H\x1b[48;2;${rgb(bg)}m\x1b[2K` +
      (entries || []).map(e => `\x1b[${i + 1};${e.x + 1}H${e.code}`).join("");
  });
  function locate(x, y) {
    if (y >= scrollBottom) return fixedHits.findLast(h => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h);
    y = listRow(y);
    return hits.findLast(h => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h);
  }
  return { ansi: `\x1b[?2026h${output.join("")}\x1b[0m\x1b[?2026l`, visible, selected, scroll, maxScroll, locate, positions, hasPreview, offset };
}
