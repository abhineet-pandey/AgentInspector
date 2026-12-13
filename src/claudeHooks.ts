import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Optional Claude Code hooks (installed only when the user runs the enable command).
 *
 * Session transcripts already say what an agent did; hooks add what they cannot: whether a
 * session is running a tool right now, waiting for a permission answer, finished its turn
 * or ended. Each hook runs a small logger that appends one compact line per event to a local
 * file and prints nothing, so it never blocks Claude Code or adds to its context.
 */

/** Hook events used here; all are documented Claude Code hook events. */
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "Notification",
  "Stop",
  "SubagentStop",
  "SessionEnd"
] as const;

const TOOL_EVENTS = new Set<string>(["PreToolUse", "PostToolUse", "PermissionRequest", "PermissionDenied"]);
const SCRIPT_NAME = "claude-hook.js";

export function agentInspectorHome(): string {
  return path.join(os.homedir(), ".agent-inspector");
}

export function hookScriptPath(home = agentInspectorHome()): string {
  return path.join(home, SCRIPT_NAME);
}

export function hookEventsDir(home = agentInspectorHome()): string {
  return path.join(home, "claude-events");
}

/** Forward slashes work for node on every OS and need no escaping in bash, cmd or PowerShell. */
export function hookCommand(scriptPath = hookScriptPath()): string {
  return `node "${scriptPath.replace(/\\/g, "/")}"`;
}

function isOurCommand(command: unknown): boolean {
  return typeof command === "string" && command.replace(/\\/g, "/").includes(`.agent-inspector/${SCRIPT_NAME}`);
}

/**
 * The logger Claude Code runs. Keeps the event, tool name and a short target (file path,
 * command, URL or query, clipped to 200 characters); never tool output or file contents.
 */
export const HOOK_SCRIPT = `// Agent Inspector: Claude Code hook logger. Installed by "Agent Inspector: Enable Claude Code Live Status".
// Appends one line per event to ~/.agent-inspector/claude-events/<session>.jsonl and prints nothing.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { if (raw.length < 2000000) raw += chunk; });
process.stdin.on("end", () => {
  try {
    const p = JSON.parse(raw || "{}");
    const input = p.tool_input && typeof p.tool_input === "object" ? p.tool_input : {};
    const clip = (v, n) => (typeof v === "string" ? (v.length > n ? v.slice(0, n) + "\\u2026" : v) : undefined);
    const record = {
      ts: Date.now(),
      event: p.hook_event_name || process.argv[2],
      session_id: p.session_id,
      cwd: clip(p.cwd, 400),
      permission_mode: p.permission_mode,
      tool_name: p.tool_name,
      tool_use_id: p.tool_use_id,
      target: clip(input.file_path || input.notebook_path || input.command || input.url || input.query || input.pattern || input.description, 200),
      duration_ms: typeof p.duration_ms === "number" ? p.duration_ms : undefined,
      notification_type: p.notification_type,
      message: clip(p.message, 200),
      reason: p.reason,
      source: p.source,
      agent_id: p.agent_id,
      agent_type: p.agent_type
    };
    if (!record.session_id) return;
    const dir = path.join(os.homedir(), ".agent-inspector", "claude-events");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, String(record.session_id).replace(/[^A-Za-z0-9_-]/g, "_") + ".jsonl");
    fs.appendFileSync(file, JSON.stringify(record) + "\\n", { mode: 0o600 });
  } catch (error) {
    // Never disturb Claude Code.
  }
});
`;

export function claudeSettingsPath(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.split(",")[0]?.trim() || path.join(os.homedir(), ".claude");
  return path.join(configDir, "settings.json");
}

type HookHandler = { type?: string; command?: string; [key: string]: unknown };
type HookGroup = { matcher?: string; hooks?: HookHandler[]; [key: string]: unknown };
type Settings = { hooks?: Record<string, HookGroup[]>; [key: string]: unknown };

/** Reads settings.json. A missing file is an empty object; unreadable JSON throws, so it is never overwritten. */
export function readClaudeSettings(settingsPath: string): Settings {
  let text: string;
  try {
    text = fs.readFileSync(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  if (!text.trim()) {
    return {};
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("settings.json does not contain a JSON object");
  }
  return parsed as Settings;
}

export function hooksInstalled(settings: Settings): boolean {
  return HOOK_EVENTS.every((event) => (settings.hooks?.[event] || []).some((group) => (group.hooks || []).some((handler) => isOurCommand(handler.command))));
}

/** Adds our handler to each event, leaving every other hook untouched. Returns a new object. */
export function withHooksInstalled(settings: Settings, command = hookCommand()): Settings {
  const next: Settings = JSON.parse(JSON.stringify(settings)) as Settings;
  next.hooks = next.hooks && typeof next.hooks === "object" ? next.hooks : {};
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    const present = groups.some((group) => (group.hooks || []).some((handler) => isOurCommand(handler.command)));
    if (!present) {
      const group: HookGroup = { hooks: [{ type: "command", command, async: true, timeout: 10 }] };
      if (TOOL_EVENTS.has(event)) {
        group.matcher = "*";
      }
      groups.push(group);
    }
    next.hooks[event] = groups;
  }
  return next;
}

/** Removes only our handlers; groups and events left empty by that are removed too. */
export function withHooksRemoved(settings: Settings): Settings {
  const next: Settings = JSON.parse(JSON.stringify(settings)) as Settings;
  if (!next.hooks || typeof next.hooks !== "object") {
    return next;
  }
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) {
      continue;
    }
    const kept = groups
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((handler) => !isOurCommand(handler.command)) }))
      .filter((group, index) => group.hooks.length > 0 || (groups[index].hooks || []).length === 0);
    if (kept.length > 0) {
      next.hooks[event] = kept;
    } else {
      delete next.hooks[event];
    }
  }
  if (Object.keys(next.hooks).length === 0) {
    delete next.hooks;
  }
  return next;
}

/** Writes the logger script and the settings, keeping a backup of the previous settings file. */
export function installClaudeHooks(settingsPath = claudeSettingsPath(), home = agentInspectorHome()): { backupPath?: string } {
  const settings = readClaudeSettings(settingsPath);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(hookScriptPath(home), HOOK_SCRIPT, { mode: 0o600 });
  const backupPath = backupSettings(settingsPath);
  writeSettings(settingsPath, withHooksInstalled(settings, hookCommand(hookScriptPath(home))));
  return { backupPath };
}

export function uninstallClaudeHooks(settingsPath = claudeSettingsPath()): { backupPath?: string } {
  const settings = readClaudeSettings(settingsPath);
  const backupPath = backupSettings(settingsPath);
  writeSettings(settingsPath, withHooksRemoved(settings));
  return { backupPath };
}

function backupSettings(settingsPath: string): string | undefined {
  if (!fs.existsSync(settingsPath)) {
    return undefined;
  }
  const backupPath = `${settingsPath}.agent-inspector-backup`;
  fs.copyFileSync(settingsPath, backupPath);
  return backupPath;
}

function writeSettings(settingsPath: string, settings: Settings): void {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  // Write to a temp file and rename, so a crash never leaves a half-written settings file.
  const temp = `${settingsPath}.agent-inspector-tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  fs.renameSync(temp, settingsPath);
}

export type LiveState = "working" | "running-tool" | "waiting-permission" | "waiting-input" | "idle" | "ended";

export interface HookSessionStatus {
  sessionId: string;
  state: LiveState;
  detail: string;
  lastEventAt: number;
  permissionRequests: number;
  permissionsDenied: number;
  permissionMode?: string;
  cwd?: string;
}

interface HookRecord {
  ts?: number;
  event?: string;
  session_id?: string;
  cwd?: string;
  permission_mode?: string;
  tool_name?: string;
  tool_use_id?: string;
  target?: string;
  notification_type?: string;
  message?: string;
  reason?: string;
}

const TAIL_BYTES = 256 * 1024;
/** A session that says it is working but has been silent this long is treated as idle. */
const STALE_MS = 10 * 60 * 1000;

/** Live status per session, from the newest event files (read from their last 256 KB). */
export async function readHookStatuses(maxAgeMs: number, dir = hookEventsDir(), now = Date.now()): Promise<Map<string, HookSessionStatus>> {
  const statuses = new Map<string, HookSessionStatus>();
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return statuses;
  }
  for (const name of names) {
    const filePath = path.join(dir, name);
    try {
      const stat = await fs.promises.stat(filePath);
      if (now - stat.mtimeMs > maxAgeMs) {
        continue;
      }
      const start = Math.max(0, stat.size - TAIL_BYTES);
      const handle = await fs.promises.open(filePath, "r");
      let text: string;
      try {
        const buffer = Buffer.alloc(stat.size - start);
        await handle.read(buffer, 0, buffer.length, start);
        text = buffer.toString("utf8");
      } finally {
        await handle.close();
      }
      const lines = text.split("\n");
      if (start > 0) {
        lines.shift();
      }
      const status = statusFromEvents(lines, now);
      if (status) {
        statuses.set(status.sessionId, status);
      }
    } catch {
      // Skip unreadable files.
    }
  }
  return statuses;
}

export function statusFromEvents(lines: string[], now = Date.now()): HookSessionStatus | undefined {
  let status: HookSessionStatus | undefined;
  const running = new Map<string, string>();
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    let record: HookRecord;
    try {
      record = JSON.parse(line) as HookRecord;
    } catch {
      continue;
    }
    if (!record.session_id || !record.event) {
      continue;
    }
    status = status || { sessionId: record.session_id, state: "idle", detail: "", lastEventAt: 0, permissionRequests: 0, permissionsDenied: 0 };
    status.lastEventAt = record.ts || status.lastEventAt;
    status.permissionMode = record.permission_mode || status.permissionMode;
    status.cwd = record.cwd || status.cwd;
    const tool = [record.tool_name, record.target].filter(Boolean).join(" ");
    switch (record.event) {
      case "SessionStart":
        running.clear();
        status.state = "idle";
        status.detail = "session started";
        break;
      case "UserPromptSubmit":
        status.state = "working";
        status.detail = "working on your prompt";
        break;
      case "PreToolUse":
        if (record.tool_use_id) {
          running.set(record.tool_use_id, tool);
        }
        status.state = "running-tool";
        status.detail = tool;
        break;
      case "PostToolUse":
        if (record.tool_use_id) {
          running.delete(record.tool_use_id);
        }
        status.state = running.size > 0 ? "running-tool" : "working";
        status.detail = running.size > 0 ? [...running.values()].pop() || "" : "working";
        break;
      case "PermissionRequest":
        status.permissionRequests += 1;
        status.state = "waiting-permission";
        status.detail = tool;
        break;
      case "PermissionDenied":
        status.permissionsDenied += 1;
        if (record.tool_use_id) {
          running.delete(record.tool_use_id);
        }
        status.state = "working";
        status.detail = `permission denied: ${tool}`;
        break;
      case "Notification":
        if (record.notification_type === "permission_prompt") {
          status.state = "waiting-permission";
        } else if (record.notification_type === "idle_prompt") {
          status.state = "waiting-input";
        }
        status.detail = record.message || status.detail;
        break;
      case "Stop":
        running.clear();
        status.state = "idle";
        status.detail = "turn finished";
        break;
      case "SessionEnd":
        running.clear();
        status.state = "ended";
        status.detail = record.reason ? `ended (${record.reason})` : "ended";
        break;
      default:
        break;
    }
  }
  if (status && (status.state === "working" || status.state === "running-tool") && now - status.lastEventAt > STALE_MS) {
    status.state = "idle";
    status.detail = "no activity for over 10 minutes";
  }
  return status;
}
