import * as vscode from "vscode";
import { DiffEditSnapshot, LlmInsight, MessageAuditEntry, OutboundEvent, ProjectAnalysis } from "./types";

const OUTBOUND_EVENTS_KEY = "outboundEvents";
const EDIT_SNAPSHOTS_KEY = "editSnapshots";
const PROJECT_ANALYSIS_KEY = "projectAnalysis";
const PROJECT_EXCLUSIONS_KEY = "projectExclusions";
const MESSAGE_AUDIT_KEY = "messageAudit";
const LLM_INSIGHT_KEY = "llmInsight";

export function appendOutboundEvent(context: vscode.ExtensionContext, event: OutboundEvent): void {
  const events = context.globalState.get<OutboundEvent[]>(OUTBOUND_EVENTS_KEY, []);
  events.unshift(event);
  context.globalState.update(OUTBOUND_EVENTS_KEY, events.slice(0, 300));
}

export function getOutboundEvents(context: vscode.ExtensionContext): OutboundEvent[] {
  return context.globalState.get<OutboundEvent[]>(OUTBOUND_EVENTS_KEY, []);
}

export function saveEditSnapshot(context: vscode.ExtensionContext, token: string, snapshot: DiffEditSnapshot): void {
  const snapshots = context.globalState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {});
  snapshots[token] = snapshot;
  context.globalState.update(EDIT_SNAPSHOTS_KEY, snapshots);
}

export function getEditSnapshot(context: vscode.ExtensionContext, token: string): DiffEditSnapshot | undefined {
  const snapshots = context.globalState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {});
  return snapshots[token];
}

export function getLatestSnapshotToken(context: vscode.ExtensionContext): string | undefined {
  const snapshots = context.globalState.get<Record<string, DiffEditSnapshot>>(EDIT_SNAPSHOTS_KEY, {});
  const entries = Object.entries(snapshots);
  entries.sort((a, b) => b[1].timestamp.localeCompare(a[1].timestamp));
  return entries[0]?.[0];
}

export function saveProjectAnalysis(context: vscode.ExtensionContext, analysis: ProjectAnalysis): void {
  context.globalState.update(PROJECT_ANALYSIS_KEY, analysis);
}

export function getProjectAnalysis(context: vscode.ExtensionContext): ProjectAnalysis | undefined {
  return context.globalState.get<ProjectAnalysis>(PROJECT_ANALYSIS_KEY);
}

export function setProjectExclusions(context: vscode.ExtensionContext, exclusions: string[]): void {
  context.globalState.update(PROJECT_EXCLUSIONS_KEY, exclusions);
}

export function getProjectExclusions(context: vscode.ExtensionContext): string[] {
  return context.globalState.get<string[]>(PROJECT_EXCLUSIONS_KEY, []);
}

export function appendMessageAuditEntry(context: vscode.ExtensionContext, entry: MessageAuditEntry): void {
  const entries = context.globalState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
  entries.unshift(entry);
  context.globalState.update(MESSAGE_AUDIT_KEY, entries.slice(0, 500));
}

export function getMessageAuditEntries(context: vscode.ExtensionContext): MessageAuditEntry[] {
  return context.globalState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
}

export function saveLlmInsight(context: vscode.ExtensionContext, insight: LlmInsight): void {
  context.globalState.update(LLM_INSIGHT_KEY, insight);
}

export function getLlmInsight(context: vscode.ExtensionContext): LlmInsight | undefined {
  return context.globalState.get<LlmInsight>(LLM_INSIGHT_KEY);
}

export function replaceExtensionMessageAuditEntries(
  context: vscode.ExtensionContext,
  entries: MessageAuditEntry[]
): void {
  const existing = context.globalState.get<MessageAuditEntry[]>(MESSAGE_AUDIT_KEY, []);
  const preserved = existing.filter((e) => e.sourceType !== "extension");
  const merged = [...entries, ...preserved];
  context.globalState.update(MESSAGE_AUDIT_KEY, merged.slice(0, 500));
}
