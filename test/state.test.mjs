import assert from "node:assert/strict";
import { test } from "node:test";
import { createState, eligible, oneLine, question } from "../src/state.mjs";

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const log = [];
  const state = createState(s => log.push(s));
  t.after(state.dispose);
  return { event: state.event, read: () => log.at(-1), tick: ms => t.mock.timers.tick(ms), log };
}

test("interactive main only, including nested DSA exclusions", () => {
  const ctx = { hasUI: true }, env = { TMUX: "/server,1,0", TMUX_PANE: "%2" };
  assert.ok(eligible(ctx, env));
  assert.ok(eligible(ctx, { ...env, DSA_SESSION: "main-session-id", DSA_HOME: "/tmp/dsa" }));
  assert.ok(!eligible({ hasUI: false }, env));
  assert.ok(!eligible(ctx, { ...env, TMUX: "" }));
  assert.ok(!eligible(ctx, { ...env, TMUX_PANE: "" }));
  assert.ok(!eligible(ctx, { ...env, DSA_EXEC: "exec-1" }));
  assert.ok(!eligible(ctx, { ...env, DSA_CALL: "call-1" }));
  assert.ok(!eligible(ctx, { ...env, DSA_INBOX: "/tmp/inbox" }));
  assert.ok(!eligible({ ...ctx, sessionManager: { getSessionFile: () => "/a/durable-subagents/b" } }, env));
});

test("last sentence only, mixed languages and single-line summaries", () => {
  assert.equal(question("通过了。现在合并吗？\n"), "现在合并吗？");
  assert.equal(question("Done. Open gate.rs?"), "Open gate.rs?");
  assert.equal(question("Ready?\nAlready done."), "");
  assert.equal(oneLine("  a\r\n\t b  "), "a b");
});

test("tool stack; agent_end is not a settle boundary", t => {
  const { event, read, tick } = setup(t);
  assert.equal(read().kind, "quiet");
  event("agent_start");
  assert.equal(read().action, "thinking");
  tick(500);
  event("tool_execution_start", { toolName: "edit", args: { path: "src/gate.rs" }, toolCallId: "a" });
  event("tool_execution_start", { toolName: "bash", toolCallId: "b" });
  assert.equal(read().action, "running bash");
  event("tool_execution_end", { toolCallId: "b" });
  assert.deepEqual(read(), { kind: "working", action: "editing gate.rs", since: 1500 });
  event("tool_execution_end", { toolCallId: "a" });
  event("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "Done. Ship?" }] }] });
  tick(10000);
  assert.equal(read().action, "thinking");
  event("agent_settled");
  tick(1499);
  assert.equal(read().kind, "working");
  tick(1);
  event("seen");
  assert.deepEqual(read(), { kind: "asked", text: "Ship?", seen: false });
});

test("DSA busy/asking/paused ignored; dispatch cancels timer without flicker", t => {
  const { event, read, tick, log } = setup(t);
  event("activity", { asking: 4, busy: true });
  assert.equal(read().kind, "quiet");
  event("agent_start");
  event("agent_settled");
  tick(1499);
  event("activity", { working: 1, queued: 2, asking: 9, paused: 1 });
  tick(5000);
  assert.deepEqual(read(), { kind: "working", action: "main idle · 3 subagents running" });
  assert.ok(!log.some(s => s.kind === "stopped"));
  event("activity", { busy: true, asking: 5 });
  assert.equal(read().kind, "stopped");
  event("seen");
  assert.equal(read().seen, true);
  event("agent_start");
  event("agent_settled");
  tick(1000);
  event("agent_start");
  tick(1500);
  assert.equal(read().action, "thinking");
  event("agent_settled");
  tick(1500);
  assert.equal(read().seen, false);
});

test("short-lived children cannot shorten the 1500ms settle window", t => {
  const { event, read, tick } = setup(t);
  event("agent_start");
  event("agent_settled");
  tick(100);
  event("activity", { queued: 1 });
  tick(400);
  event("activity", { queued: 0 });
  tick(999);
  assert.equal(read().kind, "working");
  tick(1);
  assert.equal(read().kind, "stopped");
});

test("prompt and settled assistant error outrank activity and survive focus", t => {
  const { event, read } = setup(t);
  event("agent_start");
  event("activity", { working: 2 });
  event("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Failed" } });
  event("message_end", { message: { role: "toolResult" } });
  assert.equal(read().kind, "working");
  event("agent_settled");
  event("seen");
  assert.deepEqual(read(), { kind: "error", text: "Failed" });
  event("ui_prompt_start", { title: "Confirm?" });
  event("ui_prompt_start", { title: "Inner" });
  event("ui_prompt_end");
  event("seen");
  assert.deepEqual(read(), { kind: "prompt", text: "Confirm?" });
  event("ui_prompt_end");
  assert.equal(read().kind, "error");
  event("agent_start");
  assert.equal(read().action, "thinking");
});
