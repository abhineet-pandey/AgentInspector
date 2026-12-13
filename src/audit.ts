import * as path from "path";
import * as vscode from "vscode";
import { DiffEditSnapshot, LlmInsight, MessageAuditEntry, OutboundEvent, ProjectAnalysis } from "./types";

const OUTBOUND_EVENTS_KEY = "outboundEvents";
const EDIT_SNAPSHOTS_KEY = "editSnapshots";
const PROJECT_ANALYSIS_KEY = "projectAnalysis";
const PROJECT_EXCLUSIONS_KEY = "projectExclusions";
const MESSAGE_AUDIT_KEY = "messageAudit";
const LLM_INSIGHT_KEY = "llmInsight";

export function appendOutboundEvent(context: vscode.ExtensionContext, event: OutboundEvent): void {
  const events = context.workspaceState.get<OutboundEvent[]>(OUTBOUND_EVENTS_KEY, []);
  events.unshift(event);
  context.workspaceState.update(OUTBOUND_EVENTS_KEY, events.slice(0, 300));
}

export function getOutboundEvents(context: vscode.ExtensionContext): OutboundEvent[] {
  return context.workspaceState.get<OutboundEvent[]>(OUTBOUND_EVENTS_KEY, []);
}

// Snapshots hold full file contents (possibly secrets), so keep only the most recent few.
const MAX_EDIT_SNAPSHOTS = 10;

export function saveEditSnapshot(context: vscode.ExtensionContext, token: string, snapshot: DiffEditSnapshot): Thenable<void> {
  const snapshots = { ...context.workspaceState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {}) };
  snapshots[token] = snapshot;
  const kept = Object.entries(snapshots)
    .sort((a, b) => b[1].timestamp.localeCompare(a[1].timestamp))
    .slice(0, MAX_EDIT_SNAPSHOTS);
  return context.workspaceState.update(EDIT_SNAPSHOTS_KEY, Object.fromEntries(kept));
}

export function getEditSnapshot(context: vscode.ExtensionContext, token: string): DiffEditSnapshot | undefined {
  const snapshots = context.workspaceState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {});
  return snapshots[token];
}

export function deleteEditSnapshot(context: vscode.ExtensionContext, token: string): Thenable<void> {
  const snapshots = { ...context.workspaceState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {}) };
  delete snapshots[token];
  return context.workspaceState.update(EDIT_SNAPSHOTS_KEY, snapshots);
}

/** The token of the newest snapshot for `filePath`, if any. */
export function getLatestSnapshotTokenForFile(context: vscode.ExtensionContext, filePath: string): string | undefined {
  const target = normalizeSnapshotPath(filePath);
  const snapshots = context.workspaceState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {});
  return Object.entries(snapshots)
    .filter(([, snapshot]) => normalizeSnapshotPath(snapshot.filePath) === target)
    .sort((a, b) => b[1].timestamp.localeCompare(a[1].timestamp))[0]?.[0];
}

function normalizeSnapshotPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function saveProjectAnalysis(context: vscode.ExtensionContext, analysis: ProjectAnalysis): void {
  context.workspaceState.update(PROJECT_ANALYSIS_KEY, analysis);
}

export function getProjectAnalysis(context: vscode.ExtensionContext): ProjectAnalysis | undefined {
  return context.workspaceState.get<ProjectAnalysis>(PROJECT_ANALYSIS_KEY);
}

/** Exclusions are per workspace: paths from one project mean nothing in another. */
export function setProjectExclusions(context: vscode.ExtensionContext, exclusions: string[]): Thenable<void> {
  return context.workspaceState.update(PROJECT_EXCLUSIONS_KEY, exclusions);
}

export function getProjectExclusions(context: vscode.ExtensionContext): string[] {
  return context.workspaceState.get<string[]>(PROJECT_EXCLUSIONS_KEY, []);
}

export function appendMessageAuditEntry(context: vscode.ExtensionContext, entry: MessageAuditEntry): void {
  const entries = context.workspaceState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
  entries.unshift(entry);
  context.workspaceState.update(MESSAGE_AUDIT_KEY, entries.slice(0, 500));
}

export function getMessageAuditEntries(context: vscode.ExtensionContext): MessageAuditEntry[] {
  return context.workspaceState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
}

export function saveLlmInsight(context: vscode.ExtensionContext, insight: LlmInsight): void {
  context.workspaceState.update(LLM_INSIGHT_KEY, insight);
}

export function getLlmInsight(context: vscode.ExtensionContext): LlmInsight | undefined {
  return context.workspaceState.get<LlmInsight>(LLM_INSIGHT_KEY);
}

/** Drops the saved insight, e.g. after a new scan makes it describe stale results. */
export function clearLlmInsight(context: vscode.ExtensionContext): Thenable<void> {
  return context.workspaceState.update(LLM_INSIGHT_KEY, undefined);
}

export function replaceExtensionMessageAuditEntries(
  context: vscode.ExtensionContext,
  entries: MessageAuditEntry[]
): void {
  const existing = context.workspaceState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
  const preserved = existing.filter((e) => e.sourceType !== "extension");
  const merged = [...entries, ...preserved];
  context.workspaceState.update(MESSAGE_AUDIT_KEY, merged.slice(0, 500));
}
