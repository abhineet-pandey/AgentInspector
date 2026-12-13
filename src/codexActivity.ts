import { AgentActivity, CommandRecord, MAX_COMMANDS, bump, clip, emptyActivity, hostOf, pushBounded } from "./agentActivity";

/**
 * What a Codex session touched, from its rollout JSONL (~/.codex/sessions): code and shell
 * executions, applied patches (files changed), and web searches with their result domains.
 * Codex rollouts do not record file reads separately, so filesRead stays empty.
 */
export function codexActivityFromText(content: string): AgentActivity {
  const activity = emptyActivity();
  const pending = new Map<string, CommandRecord>();

  for (const line of content.split(/\r?\n/)) {
    if (!line.includes('"payload"')) {
      continue;
    }
    let record: { timestamp?: string; payload?: Record<string, unknown> };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    const payload = record.payload;
    if (!payload) {
      continue;
    }
    const at = Date.parse(record.timestamp || "") || 0;
    const str = (value: unknown): string => (typeof value === "string" ? value : "");

    switch (payload.type) {
      case "function_call":
      case "custom_tool_call":
      case "local_shell_call": {
        const name = str(payload.name) || str(payload.type);
        const mcp = /^mcp__(.+?)__/.exec(name);
        if (mcp) {
          bump(activity.mcpServers, mcp[1]);
          break;
        }
        const command: CommandRecord = { command: describeCodexCall(payload), tool: name, at };
        activity.commandCount += 1;
        pushBounded(activity.commands, command, MAX_COMMANDS);
        const callId = str(payload.call_id);
        if (callId) {
          pending.set(callId, command);
        }
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const command = pending.get(str(payload.call_id));
        if (command) {
          pending.delete(str(payload.call_id));
          if (at && at >= command.at) {
            command.durationMs = at - command.at;
          }
        }
        break;
      }
      case "patch_apply_end": {
        const changes = payload.changes;
        if (changes && typeof changes === "object") {
          for (const filePath of Object.keys(changes as Record<string, unknown>)) {
            bump(activity.filesChanged, filePath);
          }
        }
        if (payload.success === false) {
          activity.toolErrors += 1;
          bump(activity.toolErrorsByName, "apply_patch");
        }
        break;
      }
      case "web_search_end": {
        const query = str(payload.query) || str((payload.action as Record<string, unknown> | undefined)?.query);
        if (query) {
          bump(activity.web, `search: ${clip(query, 120)}`);
        }
        const results = Array.isArray(payload.results) ? (payload.results as Array<Record<string, unknown>>) : [];
        for (const result of results) {
          bump(activity.webDomains, str(result.domain) || hostOf(str(result.url)));
        }
        break;
      }
      case "exec_command_end": {
        const exitCode = payload.exit_code;
        if (typeof exitCode === "number" && exitCode !== 0) {
          activity.toolErrors += 1;
          bump(activity.toolErrorsByName, "exec");
        }
        break;
      }
      default:
        break;
    }
  }
  return activity;
}

/** A one-line description of a Codex tool call: the command, or the first line of code it ran. */
function describeCodexCall(payload: Record<string, unknown>): string {
  const raw = payload.arguments ?? payload.input ?? payload.action;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const command = parsed.command ?? parsed.cmd;
      if (Array.isArray(command)) {
        return clip(command.join(" "));
      }
      if (typeof command === "string") {
        return clip(command);
      }
    } catch {
      // Not JSON: free-form input such as code for the exec tool.
    }
    return clip(raw.split(/\r?\n/).find((line) => line.trim()) || raw);
  }
  if (raw && typeof raw === "object") {
    const command = (raw as Record<string, unknown>).command;
    if (Array.isArray(command)) {
      return clip(command.join(" "));
    }
  }
  return clip(String(payload.name || payload.type || "call"));
}
