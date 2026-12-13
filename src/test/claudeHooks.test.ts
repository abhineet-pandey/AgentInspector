import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { HOOK_EVENTS, hooksInstalled, installClaudeHooks, readClaudeSettings, statusFromEvents, uninstallClaudeHooks, withHooksInstalled, withHooksRemoved } from "../claudeHooks";

const userHook = { matcher: "Bash", hooks: [{ type: "command", command: "my-own-check.sh" }] };

test("install adds one async handler per event and keeps the user's own hooks", () => {
  const settings = { model: "opus", hooks: { PreToolUse: [userHook] } };
  const next = withHooksInstalled(settings, 'node "/home/u/.agent-inspector/claude-hook.js"');
  assert.equal(next.model, "opus");
  assert.ok(hooksInstalled(next));
  assert.deepEqual(next.hooks?.PreToolUse?.[0], userHook);
  for (const event of HOOK_EVENTS) {
    const handlers: Array<Record<string, unknown>> = (next.hooks?.[event] || []).flatMap((group) => group.hooks || []);
    const ours = handlers.filter((h) => String(h.command).includes(".agent-inspector/claude-hook.js"));
    assert.equal(ours.length, 1, event);
    assert.equal(ours[0].async, true);
  }
  assert.deepEqual(withHooksInstalled(next, 'node "/home/u/.agent-inspector/claude-hook.js"'), next, "installing twice changes nothing");
});

test("remove takes out only our handlers", () => {
  const installed = withHooksInstalled({ hooks: { PreToolUse: [userHook] } }, 'node "C:/Users/u/.agent-inspector/claude-hook.js"');
  const removed = withHooksRemoved(installed);
  assert.deepEqual(removed, { hooks: { PreToolUse: [userHook] } });
  assert.deepEqual(withHooksRemoved(withHooksInstalled({}, 'node "/x/.agent-inspector/claude-hook.js"')), {});
});

test("install and uninstall on disk keep a backup and refuse unreadable JSON", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hooks-"));
  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { Stop: [userHook] } }));
  installClaudeHooks(settingsPath, path.join(dir, ".agent-inspector"));
  assert.ok(fs.existsSync(path.join(dir, ".agent-inspector", "claude-hook.js")));
  assert.ok(fs.existsSync(`${settingsPath}.agent-inspector-backup`));
  assert.ok(hooksInstalled(readClaudeSettings(settingsPath)));
  uninstallClaudeHooks(settingsPath);
  assert.deepEqual(readClaudeSettings(settingsPath), { hooks: { Stop: [userHook] } });
  fs.writeFileSync(settingsPath, "{ not json");
  assert.throws(() => installClaudeHooks(settingsPath, path.join(dir, ".agent-inspector")));
  assert.equal(fs.readFileSync(settingsPath, "utf8"), "{ not json");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the logger writes one line per event and prints nothing", async () => {
  const { execFileSync } = await import("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-home-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hooks-"));
  installClaudeHooks(path.join(dir, "settings.json"), path.join(home, ".agent-inspector"));
  const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s-1", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "npm test", content: "SECRET FILE BODY" } });
  const stdout = execFileSync(process.execPath, [path.join(home, ".agent-inspector", "claude-hook.js")], { input: payload, env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(stdout.toString(), "");
  const line = fs.readFileSync(path.join(home, ".agent-inspector", "claude-events", "s-1.jsonl"), "utf8").trim();
  const record = JSON.parse(line);
  assert.equal(record.tool_name, "Bash");
  assert.equal(record.target, "npm test");
  assert.ok(!line.includes("SECRET FILE BODY"));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("live status follows the event stream", () => {
  const now = Date.now();
  const ev = (event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ts: now, event, session_id: "s", ...extra });
  assert.equal(statusFromEvents([ev("UserPromptSubmit"), ev("PreToolUse", { tool_use_id: "a", tool_name: "Bash", target: "npm test" })], now)?.state, "running-tool");
  const waiting = statusFromEvents([ev("PreToolUse", { tool_use_id: "a", tool_name: "Bash" }), ev("PermissionRequest", { tool_name: "Bash" })], now);
  assert.equal(waiting?.state, "waiting-permission");
  assert.equal(waiting?.permissionRequests, 1);
  assert.equal(statusFromEvents([ev("UserPromptSubmit"), ev("Stop")], now)?.state, "idle");
  assert.equal(statusFromEvents([ev("SessionEnd", { reason: "logout" })], now)?.detail, "ended (logout)");
  const stale = statusFromEvents([JSON.stringify({ ts: now - 11 * 60 * 1000, event: "UserPromptSubmit", session_id: "s" })], now);
  assert.equal(stale?.state, "idle");
});
