import * as assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeClaudeSessionText } from "../claudeSessions";
import { codexActivityFromText } from "../codexActivity";
import { mergeActivity } from "../agentActivity";

const usage = { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 2 };
const call = (id: string, tool: Record<string, unknown>, at: string) =>
  JSON.stringify({ type: "assistant", timestamp: at, message: { id, model: "m", content: [{ type: "tool_use", ...tool }], usage } });
const result = (toolUseId: string, at: string, extra: Record<string, unknown> = {}, isError = false) =>
  JSON.stringify({ type: "user", timestamp: at, permissionDecision: { decision: "accept", reasonType: "mode" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError, content: "x" }] }, ...extra });

test("Claude activity: files, commands with failures and durations, searches, web, MCP and subagents", () => {
  const text = [
    call("m1", { id: "t1", name: "Read", input: { file_path: "/w/src/a.ts" } }, "2026-12-12T10:00:00Z"),
    result("t1", "2026-12-12T10:00:01Z"),
    call("m2", { id: "t2", name: "Edit", input: { file_path: "/w/src/a.ts", old_string: "SECRET", new_string: "y" } }, "2026-12-12T10:00:02Z"),
    call("m3", { id: "t3", name: "Bash", input: { command: "npm test" } }, "2026-12-12T10:00:03Z"),
    result("t3", "2026-12-12T10:00:08Z", {}, true),
    call("m4", { id: "t4", name: "Grep", input: { pattern: "TODO", path: "/w/src" } }, "2026-12-12T10:00:09Z"),
    call("m5", { id: "t5", name: "WebFetch", input: { url: "https://docs.example.com/page" } }, "2026-12-12T10:00:10Z"),
    call("m6", { id: "t6", name: "mcp__github__create_issue", input: {} }, "2026-12-12T10:00:11Z"),
    call("m7", { id: "t7", name: "Agent", input: { description: "Review code", subagent_type: "reviewer", run_in_background: true } }, "2026-12-12T10:00:12Z"),
    result("t7", "2026-12-12T10:00:13Z", { toolUseResult: { status: "async_launched", agentId: "abc123", resolvedModel: "claude-haiku-5-5" } })
  ].join("\n");
  const { activity } = summarizeClaudeSessionText("/p/s.jsonl", text);
  assert.deepEqual(activity.filesRead, { "/w/src/a.ts": 1 });
  assert.deepEqual(activity.filesChanged, { "/w/src/a.ts": 1 });
  assert.equal(activity.commandCount, 1);
  assert.equal(activity.commands[0].isError, true);
  assert.equal(activity.commands[0].durationMs, 5000);
  assert.equal(activity.toolErrors, 1);
  assert.deepEqual(Object.keys(activity.searches), ["grep TODO in src"]);
  assert.deepEqual(activity.webDomains, { "docs.example.com": 1 });
  assert.deepEqual(activity.mcpServers, { github: 1 });
  assert.equal(activity.permissions["accept (mode)"], 3);
  assert.equal(activity.subagentLaunches[0].agentId, "abc123");
  assert.equal(activity.subagentLaunches[0].model, "claude-haiku-5-5");
  assert.equal(activity.subagentLaunches[0].status, "running in background");
  assert.ok(!JSON.stringify(activity).includes("SECRET"), "file contents are never kept");
});

test("a subagent's report comes from its hand-back call", () => {
  const text = [
    JSON.stringify({ type: "user", message: { role: "user", content: "Review the code" } }),
    call("m1", { id: "h1", name: "SubagentHandback", input: { message: "Found 2 bugs." } }, "2026-12-12T10:00:00Z")
  ].join("\n");
  const summary = summarizeClaudeSessionText("/p/s/subagents/agent-abc123.jsonl", text);
  assert.equal(summary.firstPrompt, "Review the code");
  assert.equal(summary.lastReply, "Found 2 bugs.");
});

test("Codex activity: executions with durations, patches, and web searches", () => {
  const line = (timestamp: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type: "response_item", payload });
  const text = [
    line("2026-12-12T10:00:00Z", { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "ls"] }) }),
    line("2026-12-12T10:00:02Z", { type: "function_call_output", call_id: "c1", output: "ok" }),
    line("2026-12-12T10:00:03Z", { type: "patch_apply_end", success: false, changes: { "/w/a.md": { type: "add" } } }),
    line("2026-12-12T10:00:04Z", { type: "web_search_end", query: "vscode api", results: [{ domain: "code.visualstudio.com", url: "https://code.visualstudio.com/x" }] })
  ].join("\n");
  const activity = codexActivityFromText(text);
  assert.equal(activity.commands[0].command, "bash -lc ls");
  assert.equal(activity.commands[0].durationMs, 2000);
  assert.deepEqual(activity.filesChanged, { "/w/a.md": 1 });
  assert.equal(activity.toolErrors, 1);
  assert.deepEqual(activity.web, { "search: vscode api": 1 });
  assert.deepEqual(activity.webDomains, { "code.visualstudio.com": 1 });
});

test("merging sums counts across sessions", () => {
  const one = codexActivityFromText(JSON.stringify({ type: "response_item", payload: { type: "patch_apply_end", success: true, changes: { "/a": {} } } }));
  const merged = mergeActivity([one, one, undefined]);
  assert.deepEqual(merged?.filesChanged, { "/a": 2 });
  assert.equal(mergeActivity([undefined]), undefined);
});
