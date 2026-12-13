import * as path from "path";
import * as vscode from "vscode";
import { deleteEditSnapshot, getEditSnapshot, getLatestSnapshotTokenForFile, saveEditSnapshot } from "./audit";
import { guardedCloudCall } from "./networkGuard";
import { getPolicy, pathWithinScope } from "./policy";
import { SafeAgentResult } from "./types";

const PROPOSAL_SCHEME = "agent-inspector-proposal";
const proposals = new Map<string, string>();
let proposalProviderRegistered = false;

const PLANNED_STEPS = [
  "Validate scope lock and policy",
  "Generate proposed code changes",
  "Show diff for review",
  "Apply with snapshot",
  "Verify no secret markers were introduced"
];

export async function runSafeAgent(context: vscode.ExtensionContext): Promise<SafeAgentResult | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage("Open a file before running Safe Agent mode.");
    return;
  }

  const policy = getPolicy(context);
  const document = editor.document;
  const filePath = document.uri.fsPath;
  if (!pathWithinScope(filePath, policy)) {
    vscode.window.showErrorMessage("File blocked by scope locks. Update allowed folders first.");
    return;
  }

  const provider = await vscode.window.showQuickPick(["local", "cloud"], {
    title: "Safe Agent Mode: Choose Model Provider",
    placeHolder: `Default is ${policy.defaultModelProvider}`
  });
  if (!provider) {
    return;
  }

  const request = await vscode.window.showInputBox({
    title: "Describe the code change",
    placeHolder: "Example: Refactor this function and add input validation"
  });
  if (!request) {
    return;
  }

  // Everything below is computed from this copy. Before applying, the document is checked
  // against it again, so edits made while the user was answering prompts are never lost.
  const before = document.getText();

  let after: string;
  if (provider === "local") {
    after = await localReplaceFlow(editor, request, before);
  } else {
    const apiKey = await vscode.window.showInputBox({
      title: "Cloud API key (used once; leave empty if the endpoint needs none)",
      password: true,
      ignoreFocusOut: true
    });
    if (apiKey === undefined) {
      return;
    }
    const modelPrompt = [
      `Task: ${request}`,
      "Return only the full updated file content and no commentary.",
      "Keep every __AI_REDACTED_<n>__ placeholder exactly as written.",
      "Current file content:",
      before
    ].join("\n\n");

    const cloudOutput = await guardedCloudCall(context, policy.cloudEndpoint, modelPrompt, apiKey || undefined);
    after = matchLineEndings(extractCode(cloudOutput), before);
  }

  if (after === before) {
    vscode.window.showInformationMessage("No file changes were generated.");
    return;
  }

  const lineChanges = diffLines(before, after);
  const diffPreview = formatDiffPreview(lineChanges);

  // Only lines the agent added are checked, so secrets already in the file don't block every edit.
  const verifyNotes = verifyAddedLines(lineChanges.added, before);
  if (verifyNotes.length > 0) {
    vscode.window.showErrorMessage(`Safe Agent blocked apply: ${verifyNotes.join("; ")}`);
    return { planned: PLANNED_STEPS, diffPreview, applied: false, verifyNotes };
  }

  const decision = await reviewProposal(context, document, after, lineChanges);
  if (decision !== "Apply") {
    return { planned: PLANNED_STEPS, diffPreview, applied: false, verifyNotes: ["User canceled before apply"] };
  }

  const current = await vscode.workspace.openTextDocument(document.uri);
  if (current.getText() !== before) {
    vscode.window.showWarningMessage(
      `${path.basename(filePath)} changed while the proposal was being prepared. Nothing was applied; run Safe Agent again.`
    );
    return { planned: PLANNED_STEPS, diffPreview, applied: false, verifyNotes: ["File changed before apply"] };
  }

  if (!(await replaceDocumentText(current, after))) {
    vscode.window.showErrorMessage(`Could not apply the edit to ${path.basename(filePath)}.`);
    return { planned: PLANNED_STEPS, diffPreview, applied: false, verifyNotes: ["Editor rejected the edit"] };
  }

  // Keep the edited (unsaved) file in a regular tab so the change is visible.
  await vscode.window.showTextDocument(current, { preview: false });

  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await saveEditSnapshot(context, token, {
    filePath,
    before,
    after,
    timestamp: new Date().toISOString()
  });

  return {
    planned: PLANNED_STEPS,
    diffPreview,
    applied: true,
    verifyNotes: ["Verification passed"],
    rollbackToken: token
  };
}

export async function rollbackLastEdit(context: vscode.ExtensionContext): Promise<boolean> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage("Open the edited file before rolling back.");
    return false;
  }

  const document = editor.document;
  const fileName = path.basename(document.uri.fsPath);
  const token = getLatestSnapshotTokenForFile(context, document.uri.fsPath);
  const snapshot = token ? getEditSnapshot(context, token) : undefined;
  if (!token || !snapshot) {
    vscode.window.showInformationMessage(`No Safe Agent edit to roll back for ${fileName}.`);
    return false;
  }

  if (document.getText() !== snapshot.after) {
    const pick = await vscode.window.showWarningMessage(
      `${fileName} has changed since the Safe Agent edit. Rolling back restores the file as it was before that edit and discards every change made since.`,
      { modal: true },
      "Roll Back Anyway"
    );
    if (pick !== "Roll Back Anyway") {
      return false;
    }
  }

  if (!(await replaceDocumentText(document, snapshot.before))) {
    vscode.window.showErrorMessage(`Could not roll back ${fileName}.`);
    return false;
  }

  // A snapshot is used once, so a second click cannot overwrite later work.
  await deleteEditSnapshot(context, token);
  return true;
}

async function reviewProposal(
  context: vscode.ExtensionContext,
  document: vscode.TextDocument,
  after: string,
  changes: LineChanges
): Promise<string | undefined> {
  ensureProposalProvider(context);
  const proposalUri = vscode.Uri.from({
    scheme: PROPOSAL_SCHEME,
    path: document.uri.path,
    query: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  });
  proposals.set(proposalUri.toString(), after);

  const fileName = path.basename(document.uri.fsPath);
  try {
    await vscode.commands.executeCommand(
      "vscode.diff",
      document.uri,
      proposalUri,
      `${fileName} ↔ Safe Agent proposal`,
      // Beside, as its own tab: in the active group it would replace a preview tab of the
      // file itself, and closing the diff afterwards would leave the file with no tab.
      { preview: false, viewColumn: vscode.ViewColumn.Beside }
    );
    // Not modal: a modal dialog would block scrolling through the diff.
    return await vscode.window.showInformationMessage(
      `Review the Safe Agent proposal for ${fileName}: ${changes.added.length} line(s) added, ${changes.removed.length} removed. Apply it?`,
      "Apply",
      "Cancel"
    );
  } finally {
    await closeDiffTabs(proposalUri);
    proposals.delete(proposalUri.toString());
  }
}

function ensureProposalProvider(context: vscode.ExtensionContext): void {
  if (proposalProviderRegistered) {
    return;
  }
  proposalProviderRegistered = true;
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, {
      provideTextDocumentContent: (uri) => proposals.get(uri.toString()) ?? ""
    }),
    { dispose: () => { proposalProviderRegistered = false; } }
  );
}

async function closeDiffTabs(proposalUri: vscode.Uri): Promise<void> {
  const target = proposalUri.toString();
  const tabs = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === target);
  if (tabs.length > 0) {
    await vscode.window.tabGroups.close(tabs);
  }
}

async function replaceDocumentText(document: vscode.TextDocument, text: string): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
  edit.replace(document.uri, fullRange, text);
  return vscode.workspace.applyEdit(edit);
}

async function localReplaceFlow(editor: vscode.TextEditor, request: string, text: string): Promise<string> {
  const selected = editor.document.getText(editor.selection);
  const findValue = await vscode.window.showInputBox({
    title: `Local Mode - text to replace (${request})`,
    value: selected,
    prompt: "Enter exact text to replace (first occurrence)"
  });
  if (!findValue) {
    return text;
  }

  const index = text.indexOf(findValue);
  if (index < 0) {
    vscode.window.showWarningMessage("That text was not found in the file.");
    return text;
  }

  const replaceValue = await vscode.window.showInputBox({
    title: "Local Mode - replacement text",
    prompt: "Enter replacement text"
  });
  if (replaceValue === undefined) {
    return text;
  }

  // Spliced in directly: String.replace would treat "$&", "$1" etc. in the replacement as patterns.
  return text.slice(0, index) + replaceValue + text.slice(index + findValue.length);
}

function extractCode(input: string): string {
  const fence = input.match(/```[a-zA-Z0-9]*\r?\n([\s\S]*?)```/);
  const code = fence ? fence[1] : input;
  return code.trim().length > 0 ? code : input;
}

function matchLineEndings(text: string, reference: string): string {
  const lf = text.replace(/\r\n/g, "\n");
  return reference.includes("\r\n") ? lf.replace(/\n/g, "\r\n") : lf;
}

interface LineChanges {
  added: string[];
  removed: string[];
}

/** Lines added and removed, counted as multisets (order-insensitive, but no false "changes" from shifted lines). */
function diffLines(before: string, after: string): LineChanges {
  const counts = new Map<string, number>();
  for (const line of before.split(/\r?\n/)) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of after.split(/\r?\n/)) {
    const n = counts.get(line) ?? 0;
    if (n > 0) {
      counts.set(line, n - 1);
    } else {
      added.push(line);
    }
  }
  const removed: string[] = [];
  for (const [line, n] of counts) {
    for (let i = 0; i < n; i += 1) {
      removed.push(line);
    }
  }
  return { added, removed };
}

function formatDiffPreview(changes: LineChanges): string {
  return [...changes.removed.map((l) => `- ${l}`), ...changes.added.map((l) => `+ ${l}`)].slice(0, 250).join("\n");
}

function verifyAddedLines(addedLines: string[], before: string): string[] {
  const added = addedLines.join("\n");
  const issues: string[] = [];
  if (/-----BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY-----/.test(added)) {
    issues.push("Generated output adds a private key marker");
  }
  if (/api[_-]?key\s*[:=]\s*['"][A-Za-z0-9\-_.]{16,}['"]/i.test(added)) {
    issues.push("Generated output adds an API key-like assignment");
  }
  if (/token\s*[:=]\s*['"][A-Za-z0-9\-_.]{16,}['"]/i.test(added)) {
    issues.push("Generated output adds a token-like secret assignment");
  }
  // A placeholder the model changed cannot be restored; applying it would overwrite a real value.
  if (/__AI_REDACTED_\d+__|\[REDACTED\]/.test(added) && !/__AI_REDACTED_\d+__|\[REDACTED\]/.test(before)) {
    issues.push("Generated output contains redaction placeholders that would replace real values");
  }
  return issues;
}
