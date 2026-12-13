/**
 * What an agent actually touched, as recorded in its own session log: files it read and
 * changed, commands it ran, searches, web access, MCP servers and subagents it started.
 * Every collection is bounded so a long session cannot grow memory without limit.
 */

export interface CommandRecord {
  command: string;
  tool: string;
  at: number;
  isError?: boolean;
  durationMs?: number;
}

export interface SubagentLaunch {
  agentId?: string;
  agentType: string;
  description: string;
  model?: string;
  at: number;
  async?: boolean;
  status?: string;
  durationMs?: number;
  tokens?: number;
  toolCalls?: number;
}

export interface AgentActivity {
  filesRead: Record<string, number>;
  filesChanged: Record<string, number>;
  commands: CommandRecord[];
  commandCount: number;
  searches: Record<string, number>;
  web: Record<string, number>;
  webDomains: Record<string, number>;
  mcpServers: Record<string, number>;
  skills: Record<string, number>;
  toolErrors: number;
  toolErrorsByName: Record<string, number>;
  /** How tool calls were permitted, e.g. "accept (classifier)": 223. */
  permissions: Record<string, number>;
  subagentLaunches: SubagentLaunch[];
}

export const MAX_DISTINCT_KEYS = 400;
export const MAX_COMMANDS = 60;
export const MAX_SUBAGENT_LAUNCHES = 60;
const MAX_TEXT = 240;

export function emptyActivity(): AgentActivity {
  return {
    filesRead: {},
    filesChanged: {},
    commands: [],
    commandCount: 0,
    searches: {},
    web: {},
    webDomains: {},
    mcpServers: {},
    skills: {},
    toolErrors: 0,
    toolErrorsByName: {},
    permissions: {},
    subagentLaunches: []
  };
}

/** Counts `key`; new keys stop being added once the map holds MAX_DISTINCT_KEYS. */
export function bump(map: Record<string, number>, key: string, by = 1): void {
  if (!key) {
    return;
  }
  if (key in map) {
    map[key] += by;
  } else if (Object.keys(map).length < MAX_DISTINCT_KEYS) {
    map[key] = by;
  }
}

export function pushBounded<T>(list: T[], item: T, limit: number): void {
  list.push(item);
  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

export function clip(text: string, max = MAX_TEXT): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function mergeActivity(items: Array<AgentActivity | undefined>): AgentActivity | undefined {
  const present = items.filter((item): item is AgentActivity => Boolean(item));
  if (present.length === 0) {
    return undefined;
  }
  const merged = emptyActivity();
  const mergeMap = (target: Record<string, number>, source: Record<string, number>): void => {
    for (const [key, count] of Object.entries(source)) {
      bump(target, key, count);
    }
  };
  for (const item of present) {
    mergeMap(merged.filesRead, item.filesRead);
    mergeMap(merged.filesChanged, item.filesChanged);
    mergeMap(merged.searches, item.searches);
    mergeMap(merged.web, item.web);
    mergeMap(merged.webDomains, item.webDomains);
    mergeMap(merged.mcpServers, item.mcpServers);
    mergeMap(merged.skills, item.skills);
    mergeMap(merged.toolErrorsByName, item.toolErrorsByName);
    mergeMap(merged.permissions, item.permissions);
    merged.commands.push(...item.commands);
    merged.commandCount += item.commandCount;
    merged.toolErrors += item.toolErrors;
    merged.subagentLaunches.push(...item.subagentLaunches);
  }
  merged.commands.sort((a, b) => a.at - b.at);
  merged.commands = merged.commands.slice(-MAX_COMMANDS);
  merged.subagentLaunches.sort((a, b) => a.at - b.at);
  merged.subagentLaunches = merged.subagentLaunches.slice(-MAX_SUBAGENT_LAUNCHES);
  return merged;
}

/** Entries of a count map, largest first. */
export function topEntries(map: Record<string, number>, limit: number): Array<[string, number]> {
  return Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
}
