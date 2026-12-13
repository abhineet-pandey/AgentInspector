import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AgentActivity, CommandRecord, MAX_COMMANDS, MAX_SUBAGENT_LAUNCHES, SubagentLaunch, bump, clip, emptyActivity, hostOf, pushBounded } from "./agentActivity";

/**
 * Reads Claude Code session logs (~/.claude/projects/<encoded workspace path>/<session>.jsonl,
 * plus <session>/subagents/*.jsonl). Files are append-only and can reach tens of megabytes,
 * so each file is read incrementally: only bytes appended since the last refresh are parsed.
 *
 * One API response is written as several lines (one per content block) that all repeat the
 * same message id and usage, so usage is counted once per message id.
 */

export interface ClaudeTokenTotals {
  /** Input tokens not served from the prompt cache. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Part of output spent on extended thinking, when the log reports it. */
  thinking: number;
}

export interface ClaudeApiCall extends ClaudeTokenTotals {
  id: string;
  at: number;
  model: string;
  /** The human prompt that started this turn, truncated. */
  prompt?: string;
}

export interface ClaudeSessionSummary {
  filePath: string;
  sessionId: string;
  isSubagent: boolean;
  title?: string;
  firstAt?: number;
  lastAt?: number;
  totals: ClaudeTokenTotals;
  byModel: Record<string, ClaudeTokenTotals & { calls: number }>;
  apiCalls: number;
  userPrompts: number;
  toolCalls: number;
  toolsByName: Record<string, number>;
  compactions: number;
  webRequests: number;
  /** Tokens in context after the newest response: its prompt (fresh + cached) plus its output. */
  latestContext?: { tokens: number; at: number; model: string };
  peakContext: number;
  recentCalls: ClaudeApiCall[];
  /** Files, commands, searches, web access and subagents seen in this session's tool calls. */
  activity: AgentActivity;
  /** First prompt of the session: for a subagent, the task it was given. */
  firstPrompt?: string;
  /** Last text the model wrote: for a subagent, its final report. */
  lastReply?: string;
}

const RECENT_CALL_LIMIT = 100;
const PROMPT_PREVIEW_CHARS = 400;
const REPLY_PREVIEW_CHARS = 4000;
const READ_CHUNK_BYTES = 1024 * 1024;

export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR?.split(",")[0]?.trim() || path.join(os.homedir(), ".claude");
}

/** Claude Code names a project folder after its path with every non-alphanumeric character as "-". */
export function encodeClaudeProjectDir(fsPath: string): string {
  return path.resolve(fsPath).replace(/[\\/]+$/, "").replace(/[^a-zA-Z0-9]/g, "-");
}

export interface ClaudeDiscoveryOptions {
  /** Sessions untouched for longer than this are left out (the newest one is always kept). */
  maxAgeMs: number;
  maxFiles: number;
  projectsRoot?: string;
}

/**
 * Session files for the given workspace folders, newest first. With no workspace folders,
 * sessions from every project are considered.
 */
export async function discoverClaudeSessionFiles(workspacePaths: string[], options: ClaudeDiscoveryOptions): Promise<string[]> {
  const projectsRoot = options.projectsRoot || path.join(claudeConfigDir(), "projects");
  let projectDirs: string[];
  try {
    projectDirs = (await fs.promises.readdir(projectsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const fold = (value: string): string => (caseInsensitive ? value.toLowerCase() : value);
  const wanted = new Set(workspacePaths.map((p) => fold(encodeClaudeProjectDir(p))));
  const matched = wanted.size === 0 ? projectDirs : projectDirs.filter((name) => wanted.has(fold(name)));

  const files: Array<{ filePath: string; mtimeMs: number; isSubagent: boolean }> = [];
  for (const dirName of matched) {
    const dir = path.join(projectsRoot, dirName);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(await withMtime(full, false));
      } else if (entry.isDirectory()) {
        const subagentDir = path.join(full, "subagents");
        let subEntries: string[] = [];
        try {
          subEntries = await fs.promises.readdir(subagentDir);
        } catch {
          continue;
        }
        for (const name of subEntries.filter((n) => n.endsWith(".jsonl"))) {
          files.push(await withMtime(path.join(subagentDir, name), true));
        }
      }
    }
  }

  const live = files.filter((file) => file.mtimeMs > 0).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = Date.now() - options.maxAgeMs;
  const recent = live.filter((file) => file.mtimeMs >= cutoff);
  const newestMain = live.find((file) => !file.isSubagent);
  if (newestMain && !recent.includes(newestMain)) {
    recent.unshift(newestMain);
  }
  return recent.slice(0, options.maxFiles).map((file) => file.filePath);
}

async function withMtime(filePath: string, isSubagent: boolean): Promise<{ filePath: string; mtimeMs: number; isSubagent: boolean }> {
  try {
    return { filePath, mtimeMs: (await fs.promises.stat(filePath)).mtimeMs, isSubagent };
  } catch {
    return { filePath, mtimeMs: 0, isSubagent };
  }
}

function emptyTotals(): ClaudeTokenTotals {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 };
}

export function totalTokens(totals: ClaudeTokenTotals): number {
  return totals.input + totals.cacheRead + totals.cacheWrite + totals.output;
}

interface PendingTool {
  name: string;
  at: number;
  command?: CommandRecord;
  launch?: SubagentLaunch;
}

interface FileState {
  offset: number;
  size: number;
  carry: Buffer;
  seenMessages: Set<string>;
  seenTools: Set<string>;
  /** Tool calls waiting for their result line, to record failures and durations. */
  pendingTools: Map<string, PendingTool>;
  pendingPrompt?: string;
  summary: ClaudeSessionSummary;
}

/** Keeps per-file parse state between refreshes so each refresh reads only new bytes. */
export class ClaudeSessionStore {
  private readonly files = new Map<string, FileState>();

  async refresh(filePaths: string[]): Promise<ClaudeSessionSummary[]> {
    const keep = new Set(filePaths);
    for (const known of [...this.files.keys()]) {
      if (!keep.has(known)) {
        this.files.delete(known);
      }
    }

    const summaries: ClaudeSessionSummary[] = [];
    for (const filePath of filePaths) {
      try {
        const state = await this.readNewBytes(filePath);
        if (state && state.summary.apiCalls > 0) {
          summaries.push(state.summary);
        }
      } catch {
        // An unreadable file is skipped this round and retried on the next refresh.
      }
    }
    return summaries;
  }

  private async readNewBytes(filePath: string): Promise<FileState | undefined> {
    const stat = await fs.promises.stat(filePath);
    let state = this.files.get(filePath);
    // A smaller file was rewritten or truncated: start over.
    if (!state || stat.size < state.offset) {
      state = newFileState(filePath);
      this.files.set(filePath, state);
    }
    if (stat.size === state.offset) {
      return state;
    }

    const handle = await fs.promises.open(filePath, "r");
    try {
      while (state.offset < stat.size) {
        const length = Math.min(READ_CHUNK_BYTES, stat.size - state.offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
        if (bytesRead === 0) {
          break;
        }
        state.offset += bytesRead;
        consumeChunk(state, buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
    state.size = stat.size;
    return state;
  }
}

function newFileState(filePath: string): FileState {
  const isSubagent = /[\\/]subagents[\\/]/.test(filePath);
  return {
    offset: 0,
    size: 0,
    carry: Buffer.alloc(0),
    seenMessages: new Set(),
    seenTools: new Set(),
    pendingTools: new Map(),
    summary: {
      filePath,
      sessionId: path.basename(filePath, ".jsonl"),
      isSubagent,
      totals: emptyTotals(),
      byModel: {},
      apiCalls: 0,
      userPrompts: 0,
      toolCalls: 0,
      toolsByName: {},
      compactions: 0,
      webRequests: 0,
      peakContext: 0,
      recentCalls: [],
      activity: emptyActivity()
    }
  };
}

/** Splits on newline bytes so a multi-byte character cut by a chunk edge is never decoded in half. */
function consumeChunk(state: FileState, chunk: Buffer): void {
  const data = state.carry.length > 0 ? Buffer.concat([state.carry, chunk]) : chunk;
  let start = 0;
  for (let index = data.indexOf(0x0a, start); index !== -1; index = data.indexOf(0x0a, start)) {
    consumeLine(state, data.toString("utf8", start, index));
    start = index + 1;
  }
  state.carry = Buffer.from(data.subarray(start));
}

/** Exported for tests: feeds complete JSONL text to a fresh state and returns the summary. */
export function summarizeClaudeSessionText(filePath: string, text: string): ClaudeSessionSummary {
  const state = newFileState(filePath);
  consumeChunk(state, Buffer.from(text.endsWith("\n") ? text : `${text}\n`, "utf8"));
  return state.summary;
}

function consumeLine(state: FileState, line: string): void {
  // Most lines are tool output and request metadata; skip them before parsing.
  const relevant = line.includes('"assistant"') || line.includes('"user"') || line.includes('"compact_boundary"') || line.includes('"ai-title"');
  if (!relevant) {
    return;
  }

  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }

  const summary = state.summary;
  const at = Date.parse(String(record.timestamp || "")) || undefined;
  if (at) {
    summary.firstAt = summary.firstAt ? Math.min(summary.firstAt, at) : at;
    summary.lastAt = summary.lastAt ? Math.max(summary.lastAt, at) : at;
  }

  switch (record.type) {
    case "ai-title":
      if (typeof record.aiTitle === "string" && record.aiTitle.trim()) {
        summary.title = record.aiTitle.trim();
      }
      return;
    case "system":
      if (record.subtype === "compact_boundary") {
        summary.compactions += 1;
      }
      return;
    case "user":
      consumeUserLine(state, record, at);
      return;
    case "assistant":
      consumeAssistantLine(state, record, at);
      return;
    default:
      return;
  }
}

function consumeUserLine(state: FileState, record: Record<string, unknown>, at: number | undefined): void {
  if (record.isMeta === true) {
    return;
  }
  const message = record.message as { content?: unknown } | undefined;
  const content = message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // Tool results come back as user lines too; only a line with text and no tool result is a prompt.
    const results = content.filter((block) => (block as { type?: string })?.type === "tool_result");
    if (results.length > 0) {
      for (const block of results) {
        consumeToolResult(state, block as { tool_use_id?: string; is_error?: unknown }, record, at);
      }
      return;
    }
    text = content
      .filter((block) => (block as { type?: string })?.type === "text")
      .map((block) => String((block as { text?: unknown }).text || ""))
      .join("\n");
  }
  text = text.trim();
  // Slash-command plumbing and system reminders are not prompts the user typed.
  if (!text || /^<(command-|local-command|system-reminder)/.test(text)) {
    return;
  }
  state.summary.userPrompts += 1;
  state.pendingPrompt = text.length > PROMPT_PREVIEW_CHARS ? `${text.slice(0, PROMPT_PREVIEW_CHARS)}…` : text;
  if (!state.summary.firstPrompt) {
    state.summary.firstPrompt = state.pendingPrompt;
  }
}

/** Matches a tool result to its call: failure, duration, permission, and subagent details. */
function consumeToolResult(
  state: FileState,
  block: { tool_use_id?: string; is_error?: unknown },
  record: Record<string, unknown>,
  at: number | undefined
): void {
  const activity = state.summary.activity;
  const decision = record.permissionDecision as { decision?: unknown; reasonType?: unknown } | undefined;
  if (decision && typeof decision.decision === "string") {
    bump(activity.permissions, typeof decision.reasonType === "string" ? `${decision.decision} (${decision.reasonType})` : decision.decision);
  }

  const id = block.tool_use_id;
  const pending = id ? state.pendingTools.get(id) : undefined;
  if (!id || !pending) {
    return;
  }
  state.pendingTools.delete(id);

  const result = record.toolUseResult as Record<string, unknown> | undefined;
  const isError = block.is_error === true || (typeof result === "object" && result !== null && result.interrupted === true);
  if (isError) {
    activity.toolErrors += 1;
    bump(activity.toolErrorsByName, pending.name);
  }
  const durationMs = at && at >= pending.at ? at - pending.at : undefined;

  if (pending.command) {
    pending.command.isError = isError || undefined;
    pending.command.durationMs = durationMs;
  }

  if (pending.launch && typeof result === "object" && result !== null) {
    const launch = pending.launch;
    const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
    if (typeof result.agentId === "string") {
      launch.agentId = result.agentId;
    }
    if (typeof result.resolvedModel === "string") {
      launch.model = result.resolvedModel;
    }
    if (typeof result.agentType === "string") {
      launch.agentType = result.agentType;
    }
    if (typeof result.status === "string") {
      launch.status = result.status === "async_launched" ? "running in background" : result.status;
    }
    launch.durationMs = num(result.totalDurationMs) ?? launch.durationMs;
    launch.tokens = num(result.totalTokens) ?? launch.tokens;
    launch.toolCalls = num(result.totalToolUseCount) ?? launch.toolCalls;
    if (isError) {
      launch.status = "failed";
    }
  }
}

/** Records what a tool call touched, by tool. Inputs are clipped; contents are never kept. */
function recordToolUse(state: FileState, block: { id: string; name?: string; input?: unknown }, at: number): void {
  const activity = state.summary.activity;
  const name = block.name || "unknown";
  const input = (typeof block.input === "object" && block.input !== null ? block.input : {}) as Record<string, unknown>;
  const str = (key: string): string => (typeof input[key] === "string" ? (input[key] as string) : "");
  const pending: PendingTool = { name, at };

  switch (name) {
    case "Read":
    case "NotebookRead":
      bump(activity.filesRead, str("file_path") || str("notebook_path"));
      break;
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      bump(activity.filesChanged, str("file_path") || str("notebook_path"));
      break;
    case "Bash":
    case "PowerShell": {
      const command: CommandRecord = { command: clip(str("command")), tool: name, at };
      activity.commandCount += 1;
      pushBounded(activity.commands, command, MAX_COMMANDS);
      pending.command = command;
      break;
    }
    case "Grep":
      bump(activity.searches, `grep ${clip(str("pattern"), 80)}${str("path") ? ` in ${path.basename(str("path"))}` : ""}`);
      break;
    case "Glob":
      bump(activity.searches, `glob ${clip(str("pattern"), 80)}`);
      break;
    case "WebFetch": {
      const url = str("url");
      bump(activity.web, clip(url, 160));
      bump(activity.webDomains, hostOf(url));
      break;
    }
    case "WebSearch":
      bump(activity.web, `search: ${clip(str("query"), 120)}`);
      break;
    case "Skill":
      bump(activity.skills, str("skill"));
      break;
    case "SubagentHandback": {
      // A subagent's final report is the message of its hand-back call, not a text block.
      const report = str("message").trim();
      if (report) {
        state.summary.lastReply = report.length > REPLY_PREVIEW_CHARS ? `${report.slice(0, REPLY_PREVIEW_CHARS)}…` : report;
      }
      break;
    }
    case "Agent":
    case "Task": {
      const launch: SubagentLaunch = {
        agentType: str("subagent_type") || "general-purpose",
        description: clip(str("description"), 120),
        at,
        async: input.run_in_background === true
      };
      pushBounded(activity.subagentLaunches, launch, MAX_SUBAGENT_LAUNCHES);
      pending.launch = launch;
      break;
    }
    default: {
      const mcp = /^mcp__(.+?)__/.exec(name);
      if (mcp) {
        bump(activity.mcpServers, mcp[1]);
      }
    }
  }
  state.pendingTools.set(block.id, pending);
  // Calls interrupted before a result never resolve; keep the map bounded.
  if (state.pendingTools.size > 500) {
    const oldest = state.pendingTools.keys().next().value;
    if (oldest !== undefined) {
      state.pendingTools.delete(oldest);
    }
  }
}

function consumeAssistantLine(state: FileState, record: Record<string, unknown>, at: number | undefined): void {
  const message = record.message as {
    id?: string;
    model?: string;
    content?: unknown;
    usage?: Record<string, unknown>;
  } | undefined;
  if (!message) {
    return;
  }

  if (Array.isArray(message.content)) {
    for (const block of message.content as Array<{ type?: string; id?: string; name?: string; input?: unknown; text?: unknown }>) {
      if (block?.type === "tool_use" && block.id && !state.seenTools.has(block.id)) {
        state.seenTools.add(block.id);
        state.summary.toolCalls += 1;
        const name = block.name || "unknown";
        state.summary.toolsByName[name] = (state.summary.toolsByName[name] || 0) + 1;
        recordToolUse(state, { id: block.id, name: block.name, input: block.input }, at || state.summary.lastAt || Date.now());
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        const text = block.text.trim();
        state.summary.lastReply = text.length > REPLY_PREVIEW_CHARS ? `${text.slice(0, REPLY_PREVIEW_CHARS)}…` : text;
      }
    }
  }

  const id = message.id || String(record.requestId || record.uuid || "");
  const usage = message.usage;
  if (!id || !usage || state.seenMessages.has(id)) {
    return;
  }
  state.seenMessages.add(id);

  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const call: ClaudeTokenTotals = {
    input: num(usage.input_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite: num(usage.cache_creation_input_tokens),
    output: num(usage.output_tokens),
    thinking: num((usage.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens)
  };
  if (totalTokens(call) === 0) {
    // Synthetic placeholder messages (errors, interruptions) carry no usage.
    return;
  }

  const summary = state.summary;
  const model = message.model || "unknown";
  addTotals(summary.totals, call);
  const modelTotals = summary.byModel[model] || { ...emptyTotals(), calls: 0 };
  addTotals(modelTotals, call);
  modelTotals.calls += 1;
  summary.byModel[model] = modelTotals;
  summary.apiCalls += 1;

  const serverTools = usage.server_tool_use as Record<string, unknown> | undefined;
  summary.webRequests += num(serverTools?.web_search_requests) + num(serverTools?.web_fetch_requests);

  const context = totalTokens(call);
  summary.peakContext = Math.max(summary.peakContext, context);
  const callAt = at || summary.lastAt || Date.now();
  if (!summary.latestContext || callAt >= summary.latestContext.at) {
    summary.latestContext = { tokens: context, at: callAt, model };
  }

  summary.recentCalls.push({ ...call, id, at: callAt, model, prompt: state.pendingPrompt });
  state.pendingPrompt = undefined;
  if (summary.recentCalls.length > RECENT_CALL_LIMIT) {
    summary.recentCalls.splice(0, summary.recentCalls.length - RECENT_CALL_LIMIT);
  }
}

function addTotals(target: ClaudeTokenTotals, add: ClaudeTokenTotals): void {
  target.input += add.input;
  target.cacheRead += add.cacheRead;
  target.cacheWrite += add.cacheWrite;
  target.output += add.output;
  target.thinking += add.thinking;
}
