import { connect, validPane } from "./ipc.mjs";
import { clusters, render } from "./render.mjs";

export function controller(send) {
  const ui = { items: [], query: "", scroll: 0, expanded: false };
  let frame, peek;
  function draw(cols, rows) {
    frame = render(ui, cols, rows);
    ui.selected = frame.selected.id;
    ui.scroll = frame.scroll;
    ui.reveal = false;
    return frame;
  }
  function update(m) {
    if (m.type === "error") {
      clearTimeout(peek);
      ui.error = m.error;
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
      if (focus) {
        ui.selected = focus.id;
        ui.query = "";
        ui.search = false;
        ui.expanded = focus.group === "later";
        ui.reveal = true;
      }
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
    if (type === "search") { ui.search = true; return; }
    if (type === "back") return send({ type });
    const prev = ui.selected;
    ui.selected = id;
    ui.reveal = true;
    if (id === "later") {
      if (type !== "step") {
        ui.expanded = !ui.expanded;
        if (ui.expanded) ui.scroll = Infinity;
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
    if (ui.search) {
      if (key === "\x1b" || key === "\x03") { ui.search = false; ui.query = ""; }
      else if (key === "\r" || key === "\n") ui.search = false;
      else if (key === "\x7f" || key === "\b") ui.query = clusters(ui.query).slice(0, -1).join("");
      else if (key === "\x15") ui.query = "";
      else if (key.paste != null) ui.query += key.paste.replace(/\p{Cc}+/gu, " ");
      else if (!/\p{Cc}/u.test(key)) ui.query += key;
      ui.query = ui.query.slice(0, 256);
      ui.reveal = true;
      return;
    }
    if (key.paste != null) return;
    const step = ["j", "\x1b[B", "\x1bOB"].includes(key) ? 1 : ["k", "\x1b[A", "\x1bOA"].includes(key) ? -1 : 0;
    if (step) {
      const index = frame.visible.findIndex(t => t.id === ui.selected);
      const next = frame.visible[index + step];
      if (next) act("step", next.id);
    } else if (key === "/") act("search");
    else if (key === "l") act(frame.selected.group === "later" ? "restore" : "later");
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
  stdout.on("resize", () => { last = ""; draw(); });
  stdin.setEncoding("utf8").on("data", decoder(key => { app.input(key); draw(); }));
}
