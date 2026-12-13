import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ClaudeSessionStore, discoverClaudeSessionFiles, encodeClaudeProjectDir, summarizeClaudeSessionText, totalTokens } from "../claudeSessions";

const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } };
const line = (value: unknown): string => JSON.stringify(value);
const assistant = (id: string, block: unknown, at = "2026-12-12T10:00:00.000Z", model = "claude-opus-5-5") =>
  line({ type: "assistant", timestamp: at, message: { id, model, role: "assistant", content: [block], usage } });

const SESSION = [
  line({ type: "user", timestamp: "2026-12-12T09:59:59.000Z", message: { role: "user", content: [{ type: "text", text: "fix the bug" }] } }),
  // One response written as three lines (thinking, text, tool use) with the same id and usage.
  assistant("msg_1", { type: "thinking", thinking: "" }),
  assistant("msg_1", { type: "text", text: "Looking." }),
  assistant("msg_1", { type: "tool_use", id: "tool_1", name: "Bash", input: {} }),
  // A tool result is a user line, but not a prompt.
  line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1", content: "ok" }] } }),
  assistant("msg_2", { type: "tool_use", id: "tool_2", name: "Read", input: {} }, "2026-12-12T10:01:00.000Z"),
  line({ type: "system", subtype: "compact_boundary", timestamp: "2026-12-12T10:02:00.000Z" }),
  line({ type: "ai-title", aiTitle: "Fix the bug" }),
  "{ not json"
].join("\n");

test("usage is counted once per message id, not once per line", () => {
  const summary = summarizeClaudeSessionText("/x/session.jsonl", SESSION);
  assert.equal(summary.apiCalls, 2);
  assert.equal(summary.totals.cacheRead, 2000);
  assert.equal(summary.totals.thinking, 40);
  assert.equal(totalTokens(summary.totals), 2 * 1260);
});

test("prompts, tool calls, compactions and the title are tracked", () => {
  const summary = summarizeClaudeSessionText("/x/session.jsonl", SESSION);
  assert.equal(summary.userPrompts, 1);
  assert.equal(summary.toolCalls, 2);
  assert.deepEqual(summary.toolsByName, { Bash: 1, Read: 1 });
  assert.equal(summary.compactions, 1);
  assert.equal(summary.title, "Fix the bug");
  assert.equal(summary.recentCalls[0].prompt, "fix the bug");
  assert.equal(summary.recentCalls[1].prompt, undefined);
});

test("current context is the newest call: its full prompt plus its output", () => {
  const summary = summarizeClaudeSessionText("/x/session.jsonl", SESSION);
  assert.equal(summary.latestContext?.tokens, 1260);
  assert.equal(summary.latestContext?.at, Date.parse("2026-12-12T10:01:00.000Z"));
});

test("subagent logs are recognised by their folder", () => {
  assert.equal(summarizeClaudeSessionText("/p/abc/subagents/agent-1.jsonl", SESSION).isSubagent, true);
  assert.equal(summarizeClaudeSessionText("/p/abc.jsonl", SESSION).isSubagent, false);
});

test("project folders are named after the workspace path", () => {
  assert.equal(encodeClaudeProjectDir("/home/me/my_app").replace(/^[A-Za-z]--/, "-"), "-home-me-my-app");
});

test("the store reads only appended bytes and survives a line split across reads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-sessions-"));
  const file = path.join(dir, "s.jsonl");
  const lines = SESSION.split("\n");
  const firstPart = `${lines.slice(0, 3).join("\n")}\n${lines[3].slice(0, 20)}`;
  fs.writeFileSync(file, firstPart);
  const store = new ClaudeSessionStore();
  let [summary] = await store.refresh([file]);
  assert.equal(summary.apiCalls, 1);
  assert.equal(summary.toolCalls, 0);
  fs.appendFileSync(file, `${lines[3].slice(20)}\n${lines.slice(4).join("\n")}\n`);
  [summary] = await store.refresh([file]);
  assert.equal(summary.apiCalls, 2);
  assert.equal(summary.toolCalls, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("discovery finds the workspace's sessions and subagents only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-projects-"));
  const workspace = path.join(root, "work", "app");
  const projectDir = path.join(root, "projects", encodeClaudeProjectDir(workspace));
  fs.mkdirSync(path.join(projectDir, "sess", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(root, "projects", "other-project"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "sess.jsonl"), SESSION);
  fs.writeFileSync(path.join(projectDir, "sess", "subagents", "agent-1.jsonl"), SESSION);
  fs.writeFileSync(path.join(root, "projects", "other-project", "x.jsonl"), SESSION);
  const files = await discoverClaudeSessionFiles([workspace], { maxAgeMs: 60_000, maxFiles: 10, projectsRoot: path.join(root, "projects") });
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => file.startsWith(projectDir)));
  fs.rmSync(root, { recursive: true, force: true });
});
