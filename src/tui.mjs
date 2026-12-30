import { connect, validPane } from "./ipc.mjs";
import { clusters, render } from "./render.mjs";

export function controller(send) {
  const ui = { items: [], search: null, history: [], scroll: 0, expanded: false, expandedParked: false };
  let frame, peek, lookup, seq = 0, opening = false;
  function search(query, open = false) {
    clearTimeout(peek);
    clearTimeout(lookup);
    seq++;
    ui.error = "";
    ui.search = query?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").slice(0, 256) ?? null;
    ui.history = [];
    ui.offset = undefined;
    ui.reveal = true;
    ui.scroll = 0;
    if (query === null) { opening = false; return; }
    opening ||= open;
    lookup = setTimeout(() => {
      send({ type: "history", seq, query: ui.search, open: opening });
      opening = false;
    }, 60);
  }
  function draw(cols, rows) {
    frame = render(ui, cols, rows);
    ui.selected = frame.selected.id;
    ui.scroll = frame.scroll;
    ui.offset = frame.offset;
    ui.reveal = false;
    return frame;
  }
  function update(m) {
    if (m.type === "error") {
      clearTimeout(peek);
      ui.error = m.error;
    } else if (m.type === "history") {
      if (m.seq !== seq || ui.search === null) return;
      ui.history = m.items.map(item => ({ ...item, id: `history:${item.path}`, group: "history" }));
      ui.error = m.error;
      ui.reveal = true;
    } else if (m.type === "preview") {
      ui.preview = { id: m.id, lines: m.lines || [] };
    } else if (m.type === "snapshot") {
      if (m.select || ui.mode !== m.mode) clearTimeout(peek);
      ui.items = m.items;
      ui.mode = m.mode;
      ui.activePane = m.activePane;
      ui.replying = m.replying;
      ui.focused = m.focused;
      const focus = ui.items.find(t => t.id === m.select);
      if (m.select && ui.search !== null) search(null);
      if (focus) {
        ui.selected = focus.id;
        if (focus.group === "later") ui.expanded = true;
        else if (focus.group === "parked") ui.expandedParked = true;
        else { ui.expanded = false; ui.expandedParked = false; }
        ui.reveal = true;
      }
      if (m.search != null) search(m.search, true);
      else if (ui.search !== null && m.liveVersion !== ui.liveVersion) search(ui.search);
      ui.liveVersion = m.liveVersion;
    }
  }
  function requestPreview() {
    if (ui.mode !== "fullscreen" || ui.focused === false || !frame?.hasPreview) return;
    const item = ui.items.find(t => t.id === ui.selected);
    if (item) send({ type: "preview", id: item.id, sessionId: item.sessionId });
  }
  function act(type, id = ui.selected) {
    clearTimeout(peek);
    ui.error = "";
    if (type === "search") return search(ui.search ?? "", true);
    if (type === "back") return send({ type });
    const prev = ui.selected;
    ui.selected = id;
    if (id !== prev) ui.offset = undefined;
    ui.reveal = true;
    const closed = ui.history.find(t => t.id === id);
    if (closed) {
      if (type === "enter" || type === "fork" || (type === "open" && prev === id && ui.mode === "fullscreen")) {
        const { path, title, cwd } = closed;
        send({ type: "revive", path, title, cwd, fork: type === "fork" });
      }
      return;
    }
    if (id === "later" || id === "parked") {
      if (type !== "step") {
        const key = id === "later" ? "expanded" : "expandedParked";
        ui[key] = !ui[key];
        if (ui[key]) ui.scroll = Infinity;
      }
      return;
    }
    const item = ui.items.find(t => t.id === id);
    if (!item) return;
    const { sessionId } = item;
    const sidebar = ui.mode === "sidebar";
    if (type === "step") {
      if (sidebar) peek = setTimeout(() => {
        const current = ui.items.find(t => t.id === id);
        if (current && current.sessionId === sessionId && ui.selected === id) {
          send({ type: "peek", id, sessionId });
        }
      }, 35);
      else if (ui.focused !== false) send({ type: "preview", id, sessionId });
      return;
    }
    if (type === "open") {
      if (sidebar) {
        if (ui.activePane === id && ui.focused === false) return;
        type = ui.activePane !== id ? "peek" : "focus";
      } else if (frame?.hasPreview && prev !== id) {
        send({ type: "preview", id, sessionId });
        return;
      } else {
        type = "focus";
      }
    }
    send({ type, id, sessionId });
  }
  function input(key) {
    if (key.mouse) {
      const { button, x, y } = key;
      if (button === 64 || button === 65) ui.scroll += button === 64 ? -3 : 3;
      if (button === 0) {
        const hit = frame.locate(x, y);
        if (hit) act(hit.type, hit.id);
      }
      return;
    }
    const typing = ui.search !== null;
    const step = ["\x1b[B", "\x1bOB"].includes(key) || (!typing && key === "j") ? 1 :
      ["\x1b[A", "\x1bOA"].includes(key) || (!typing && key === "k") ? -1 : 0;
    if (step) {
      const index = frame.visible.findIndex(t => t.id === ui.selected);
      const next = frame.visible[index + step];
      if (next) act("step", next.id);
      return;
    }
    if (typing) {
      const closed = frame.selected.group === "history";
      if (key === "\x1b" || key === "\x03") search(null);
      else if (key === "\r" || key === "\n") act("enter");
      else if (closed && key === "\x06") act("fork");
      else if (closed && (key === "\x15" || key === "\x04")) ui.offset = (ui.offset ?? 0) + (key === "\x15" ? -3 : 3);
      else if (key === "\x7f" || key === "\b") search(clusters(ui.search).slice(0, -1).join(""));
      else if (key === "\x15") search("");
      else if (key.paste != null) search(ui.search + key.paste);
      else if (!/\p{Cc}/u.test(key)) search(ui.search + key);
      return;
    }
    if (key.paste != null) return;
    if (key === "/") act("search");
    else if (key === "l") act(frame.selected.group === "later" ? "restore" : "later");
    else if (key === "p") act(frame.selected.group === "parked" ? "restore" : "parked");
    else if (key === "i") act("quick");
    else if (key === "\r" || key === "\n") act("enter");
    else if (["\t", "\x1b[C", "\x1bOC"].includes(key)) act("focus");
    else if ([" ", "q", "\x1b", "\x03"].includes(key)) act("back");
  }
  return { ui, update, draw, input, requestPreview };
}

export function decoder(emit) {
  let data = "", timer;
  return chunk => {
    clearTimeout(timer);
    data += chunk;
    while (data) {
      if (data.startsWith("\x1b[200~")) {
        const end = data.indexOf("\x1b[201~", 6);
        if (end < 0) { if (data.length > 65536) data = data.slice(0, 4102) + data.slice(-5); return; }
        emit({ paste: data.slice(6, end) });
        data = data.slice(end + 6);
      } else if (data[0] === "\x1b") {
        const seq = data.match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/s)?.[0];
        if (!seq) {
          if (data.length > 1 && !"[O".includes(data[1])) {
            emit("\x1b");
            data = data.slice(1);
            continue;
          }
          timer = setTimeout(() => { if (data === "\x1b") emit(data); data = ""; }, 45);
          return;
        }
        const mouse = seq.match(/^\x1b\[<(\d+);(\d+);(\d+)M$/);
        if (mouse) emit({ mouse: true, button: +mouse[1], x: +mouse[2] - 1, y: +mouse[3] - 1 });
        else if (/^\x1b[O\[][ABC]$/.test(seq)) emit(seq);
        data = data.slice(seq.length);
      } else {
        const char = String.fromCodePoint(data.codePointAt(0));
        emit(char);
        data = data.slice(char.length);
      }
    }
  };
}

export function tui() {
  const { stdin, stdout, env } = process;
  if (!stdin.isTTY || !stdout.isTTY || !validPane(env.TMUX_PANE)) throw new Error("TUI requires a tmux pane");
  const app = controller(message => link.send(message));
  let tick, poll, last = "", lastPreviewId = "";
  function syncPoll() {
    clearInterval(poll);
    poll = null;
    if (app.ui.mode === "fullscreen" && app.ui.focused !== false) {
      if (app.ui.selected !== lastPreviewId) {
        lastPreviewId = app.ui.selected;
        app.requestPreview();
      }
      poll = setInterval(() => app.requestPreview(), 350);
    } else {
      lastPreviewId = "";
    }
  }
  function draw() {
    clearTimeout(tick);
    const { ansi } = app.draw(stdout.columns, stdout.rows);
    if (ansi !== last) {
      last = ansi;
      stdout.write(ansi);
    }
    if (app.ui.items.some(t => t.since)) tick = setTimeout(draw, 1000);
  }
  function update(m) {
    app.update(m);
    draw();
    if (m.type === "snapshot") syncPoll();
  }
  const link = connect(() => ({ type: "watch", pane: env.TMUX_PANE }), update,
    () => update({ type: "error", error: "Disconnected" }));
  process.once("exit", () => {
    clearInterval(poll);
    link.close();
    stdin.setRawMode(false);
    stdout.write("\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => process.exit(0));
  stdin.setRawMode(true);
  stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h");
  draw();
  stdout.on("resize", () => { last = ""; draw(); app.requestPreview(); });
  stdin.setEncoding("utf8").on("data", decoder(key => { app.input(key); draw(); }));
}
