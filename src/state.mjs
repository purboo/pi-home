import { basename } from "node:path";

export function oneLine(text = "") {
  return String(text).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
}

export function question(text) {
  const value = text.trim();
  const end = value.match(/[?？]+$/u)?.[0];
  if (!end) return "";
  return oneLine(value.slice(0, -end.length).split(/\n|[。！？!?]+\s*|\.\s+/u).at(-1)) + end;
}

export function action(tool, args) {
  const verb = { edit: "editing", write: "writing", read: "reading", grep: "searching", find: "finding", ls: "listing" }[tool];
  const file = typeof args?.path === "string" ? basename(args.path) : "";
  return oneLine(verb ? `${verb} ${file}` : `running ${tool}`).slice(0, 100);
}

const CHILD_DSA_VARS = ["DSA_EXEC", "DSA_CALL", "DSA_INBOX", "DSA_JOURNAL", "DSA_ORCHESTRATOR_LAUNCH"];

export function eligible(ctx, env = process.env) {
  const path = ctx.sessionManager?.getSessionFile?.() || ctx.sessionPath || "";
  return Boolean(ctx.hasUI && env.TMUX && /^%\d+$/.test(env.TMUX_PANE) &&
    !CHILD_DSA_VARS.some(key => env[key]) && !path.includes("/durable-subagents/"));
}

function conclusion(message) {
  const content = message?.content;
  const text = typeof content === "string" ? content : (content ?? [])
    .filter(part => part.type === "text").map(part => part.text).join("\n");
  if (message?.stopReason === "error") return { kind: "error", text: oneLine(message.errorMessage || text || "Error") };
  const asked = question(text);
  return { kind: asked ? "asked" : "stopped", text: asked || oneLine(text) };
}

// The timer belongs to one settled run, never to an activity notification.
export function createState(publish, history = []) {
  let busy = false, settled = false, seen = false, children = 0, timer, last;
  let since = Date.now(), readyAt = 0, result, previous;
  const tools = new Map(), prompts = [];
  const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;

  function snapshot() {
    if (prompts.length) return { kind: "prompt", text: prompts.at(-1) };
    if (settled && result.kind === "error") return result;
    if (busy) return { kind: "working", ...([...tools.values()].at(-1) ?? { action: "thinking", since }) };
    if (children) return { kind: "working", action: `main idle · ${children} subagent${children === 1 ? "" : "s"} running` };
    if (!settled) return { kind: "quiet" };
    if (timer) return { kind: "working", action: "finishing", since };
    return { ...result, seen };
  }
  function emit() {
    const state = snapshot();
    if (state.text) state.text = state.text.slice(0, 1024);
    const key = JSON.stringify(state);
    if (key !== previous) publish(state);
    previous = key;
  }
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  function debounce() {
    cancel();
    const delay = readyAt - Date.now();
    if (!settled || children || result.kind === "error" || delay <= 0) return;
    timer = setTimeout(() => { timer = undefined; emit(); }, delay);
    timer.unref?.();
  }
  function event(type, e = {}) {
    switch (type) {
      case "agent_start":
        cancel();
        tools.clear();
        busy = true;
        settled = false;
        last = undefined;
        since = Date.now();
        break;
      case "tool_execution_start":
        tools.set(e.toolCallId, { action: action(e.toolName, e.args), since: Date.now() });
        break;
      case "tool_execution_end":
        tools.delete(e.toolCallId);
        if (!tools.size) since = Date.now();
        break;
      case "message_end":
        if (e.message?.role === "assistant") last = e.message;
        return;
      case "agent_end":
        last = e.messages?.findLast(m => m.role === "assistant") ?? last;
        return;
      case "agent_settled":
        busy = seen = false;
        settled = true;
        result = conclusion(last);
        last = undefined;
        since = Date.now();
        readyAt = since + 1500;
        debounce();
        break;
      case "activity":
        children = count(e.working) + count(e.queued);
        debounce();
        break;
      case "ui_prompt_start": prompts.push(oneLine(e.title || e.kind || "Prompt")); break;
      case "ui_prompt_end": prompts.pop(); break;
      case "seen":
        if (settled && result.kind === "stopped" && !prompts.length && !children) seen = true;
        break;
    }
    emit();
  }
  const prior = history.findLast(entry => entry.message?.role === "assistant");
  if (prior) {
    settled = true;
    result = conclusion(prior.message);
  }
  emit();
  return { event, dispose: cancel, get busy() { return busy; } };
}
