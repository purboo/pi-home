import { connect, request, send, validText } from "./ipc.mjs";
import { createState, oneLine } from "./state.mjs";

const CHILD_DSA_VARS = ["DSA_EXEC", "DSA_CALL", "DSA_INBOX", "DSA_JOURNAL", "DSA_ORCHESTRATOR_LAUNCH"];
function isMainInteractive(ctx, env = process.env) {
  const path = ctx.sessionManager?.getSessionFile?.() || ctx.sessionPath || "";
  return Boolean(ctx.hasUI && env.TMUX && /^%\d+$/.test(env.TMUX_PANE) &&
    !CHILD_DSA_VARS.some(key => env[key]) && !path.includes("/durable-subagents/"));
}

export default function piHome(pi) {
  let current, activity;
  pi.registerCommand?.("recall", {
    description: "Search live and closed Pi sessions",
    async handler(args, ctx) {
      if (!process.env.TMUX || !process.env.TMUX_PANE) {
        return ctx.ui.notify("Open Pi inside tmux to use /recall, or run pi-home recall search in a shell.", "info");
      }
      try {
        await request({ type: "search", pane: process.env.TMUX_PANE, query: String(args ?? "").trim() });
      } catch (error) {
        ctx.ui.notify(`Pi Home: ${error.message}`, "error");
      }
    },
  });
  function clearWaiters(run) {
    if (!run?.waiters) return;
    for (const waiter of [...run.waiters]) waiter.done(false);
    run.waiters.clear();
  }
  function shutdown() {
    const run = current;
    current = activity = undefined;
    clearWaiters(run);
    run?.clearStatus?.();
    run?.unsubscribe?.();
    run?.state.dispose();
    run?.link?.close();
  }
  function confirmReply(run) {
    if (!run?.waiters?.size) return;
    for (const waiter of [...run.waiters]) waiter.done(true);
  }
  function waitAccepted(run, busy, timeoutMs = 2500) {
    return new Promise(resolve => {
      let finished = false;
      const waiter = {
        done(ok) {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (poll) clearInterval(poll);
          run.waiters.delete(waiter);
          resolve(ok);
        },
      };
      const timer = setTimeout(() => waiter.done(false), timeoutMs);
      timer.unref?.();
      let poll;
      if (busy) {
        poll = setInterval(() => {
          if (current !== run) return waiter.done(false);
          if (run.ctx.hasPendingMessages?.() === true) waiter.done(true);
        }, 40);
        poll.unref?.();
      }
      run.waiters.add(waiter);
    });
  }

  pi.events.on("durable-subagents:activity", event => {
    // DSA can emit its initial counts before our session_start handler.
    if (!current) activity = event;
    else if (event?.sessionId === current.sessionId) current.state.event("activity", event);
  });
  pi.on("session_start", (_, ctx) => {
    if (current) shutdown();
    if (!isMainInteractive(ctx)) return;
    const manager = ctx.sessionManager;
    const run = current = {
      sessionId: manager.getSessionId(), name: manager.getSessionName?.(), ctx,
      pane: process.env.TMUX_PANE, compacting: false, returnArmed: false, waiters: new Set(),
    };
    function setArmed(armed: boolean) {
      run.returnArmed = armed;
      const label = armed
        ? (run.ctx.ui.theme?.fg?.("warning", "↵ back to Home · Esc cancel") ?? "↵ back to Home · Esc cancel")
        : undefined;
      run.ctx.ui.setStatus?.("pi-home", label);
    }
    function snapshot() {
      const percent = run.ctx.getContextUsage?.()?.percent;
      return { type: "probe", pane: run.pane, sessionId: run.sessionId, canReturn: true,
        sessionFile: run.ctx.sessionManager?.getSessionFile?.() || "",
        name: oneLine(run.name || "").slice(0, 128), percent, ...run.status };
    }
    run.state = createState(status => {
      run.status = status;
      run.link?.send(snapshot());
    }, manager.getBranch?.());
    if (activity?.sessionId === run.sessionId) run.state.event("activity", activity);
    activity = undefined;
    try {
      run.link = connect(snapshot, async (message, socket) => {
        if (current !== run) return;
        if (message.type === "seen") return run.state.event("seen");
        if (message.type === "arm_return") { setArmed(true); return; }
        if (message.type === "disarm_return") { setArmed(false); return; }
        const { id, text } = message;
        if (message.type !== "reply" || typeof id !== "string" || !/^[\w-]{1,80}$/.test(id)) return;
        try {
          if (!validText(text) || manager.getSessionId() !== run.sessionId) throw new Error("Invalid reply or session");
          if (run.compacting) throw new Error("Compaction in progress — retry in a moment");
          const busy = run.state.busy || run.ctx.isIdle?.() === false;
          const accepted = waitAccepted(run, busy);
          await pi.sendUserMessage(text, busy ? { deliverAs: "followUp" } : undefined);
          if (busy && run.ctx.hasPendingMessages?.() === true) confirmReply(run);
          if (!(await accepted)) throw new Error("Pi did not accept the reply — check the session before retrying");
          send(socket, { type: "reply_ack", id, ok: true });
        } catch (error) {
          send(socket, { type: "reply_ack", id, ok: false, error: oneLine(error?.message || "Reply failed").slice(0, 160) });
        }
      }, () => { setArmed(false); }, true);
    } catch { return shutdown(); } // Never prevent Pi from starting without a socket.
    run.unsubscribe = ctx.ui.onTerminalInput(data => {
      if (run.returnArmed && (data === "\x1b" || data === "\x1b[27u") && !(run.ctx.ui.getEditorText?.() || "")) {
        setArmed(false);
        run.link?.send({ type: "return_home" });
        return { consume: true };
      }
      if (data && !/^\x1b(?:\[[IO]|\[<|\[\?|\]|P)/.test(data)) run.state.event("seen");
    });
    run.clearStatus = () => run.ctx.ui.setStatus?.("pi-home", undefined);
  });
  pi.on("input", (event, ctx) => {
    if (!current) return;
    current.ctx = ctx;
    if (current.returnArmed && event?.source === "interactive") {
      current.returnArmed = false;
      current.ctx.ui.setStatus?.("pi-home", undefined);
      current.link?.send({ type: "return_home" });
    }
  });
  pi.on("before_agent_start", (_e, ctx) => {
    if (!current) return;
    current.ctx = ctx;
    confirmReply(current);
  });
  pi.on("message_start", (event, ctx) => {
    if (!current) return;
    current.ctx = ctx;
    if (event?.message?.role === "user") confirmReply(current);
  });
  pi.on("session_before_compact", () => { if (current) current.compacting = true; });
  pi.on("session_compact", () => { if (current) current.compacting = false; });
  pi.on("session_compact_failed", () => { if (current) current.compacting = false; });
  for (const type of ["agent_start", "tool_execution_start", "tool_execution_end", "message_end",
    "agent_end", "agent_settled", "ui_prompt_start", "ui_prompt_end", "session_info_changed"]) {
    pi.on(type, (event, ctx) => {
      if (!current) return;
      current.ctx = ctx;
      if (type === "agent_start") confirmReply(current);
      if (type === "session_info_changed") {
        current.name = event.name;
        current.link.send({ type: "rename", name: oneLine(event.name || "").slice(0, 128) });
      } else current.state.event(type, event);
    });
  }
  pi.on("session_shutdown", shutdown);
}
