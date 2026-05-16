import * as vscode from "vscode";
import { getLatestSnapshotToken, getEditSnapshot, saveEditSnapshot } from "./audit";
import { guardedCloudCall } from "./networkGuard";
import { getPolicy, pathWithinScope } from "./policy";
import { SafeAgentResult } from "./types";

export async function runSafeAgent(context: vscode.ExtensionContext): Promise<SafeAgentResult | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage("Open a file before running Safe Agent mode.");
    return;
  }

  const policy = getPolicy(context);
  const filePath = editor.document.uri.fsPath;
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

  const before = editor.document.getText();
  const planned = [
    "Validate scope lock and policy",
    "Generate proposed code changes",
    "Display diff preview",
    "Apply with snapshot",
    "Verify no blocked secret markers were introduced"
  ];

  let after = before;
  if (provider === "local") {
    after = await localReplaceFlow(editor, request, before);
    if (after === before) {
      vscode.window.showInformationMessage("No changes generated in local mode.");
      return;
    }
  } else {
    const endpoint = policy.cloudEndpoint;
    const apiKey = await vscode.window.showInputBox({
      title: "Cloud API key (used once)",
      password: true,
      ignoreFocusOut: true
    });
    const modelPrompt = [
      `Task: ${request}`,
      "Return only the full updated file content and no commentary.",
      "Current file content:",
      before
    ].join("\n\n");

    const cloudOutput = await guardedCloudCall(context, endpoint, modelPrompt, apiKey);
    const extracted = extractCode(cloudOutput);
    after = extracted.trim().length > 0 ? extracted : cloudOutput;
  }

  if (after === before) {
    vscode.window.showInformationMessage("No file changes detected.");
    return;
  }

  const verifyNotes = verifyGeneratedOutput(after);
  if (verifyNotes.length > 0) {
    vscode.window.showErrorMessage(`Safe Agent blocked apply: ${verifyNotes.join("; ")}`);
    return {
      planned,
      diffPreview: buildSimpleDiff(before, after),
      applied: false,
      verifyNotes
    };
  }

  const diffPreview = buildSimpleDiff(before, after);
  const decision = await vscode.window.showInformationMessage(
    `Plan complete. Proposed ${countDiffLines(diffPreview)} changed lines.`,
    { modal: true },
    "Apply",
    "Cancel"
  );

  if (decision !== "Apply") {
    return {
      planned,
      diffPreview,
      applied: false,
      verifyNotes: ["User canceled before apply"]
    };
  }

  const wholeRange = new vscode.Range(
    editor.document.positionAt(0),
    editor.document.positionAt(before.length)
  );
  await editor.edit((eb) => eb.replace(wholeRange, after));

  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  saveEditSnapshot(context, token, {
    filePath,
    before,
    after,
    timestamp: new Date().toISOString()
  });

  return {
    planned,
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

  const token = getLatestSnapshotToken(context);
  if (!token) {
    vscode.window.showInformationMessage("No AI edit snapshot found.");
    return false;
  }

  const snapshot = getEditSnapshot(context, token);
  if (!snapshot) {
    vscode.window.showInformationMessage("Snapshot token not found.");
    return false;
  }

  if (editor.document.uri.fsPath !== snapshot.filePath) {
    vscode.window.showWarningMessage("Latest snapshot is for a different file.");
    return false;
  }

  const range = new vscode.Range(
    editor.document.positionAt(0),
    editor.document.positionAt(editor.document.getText().length)
  );

  await editor.edit((eb) => eb.replace(range, snapshot.before));
  return true;
}

async function localReplaceFlow(editor: vscode.TextEditor, request: string, text: string): Promise<string> {
  const selected = editor.document.getText(editor.selection);
  const findValue = await vscode.window.showInputBox({
    title: `Local Mode - text to replace (${request})`,
    value: selected,
    prompt: "Enter exact text to replace"
  });
  if (!findValue) {
    return text;
  }

  const replaceValue = await vscode.window.showInputBox({
    title: "Local Mode - replacement text",
    prompt: "Enter replacement text"
  });
  if (replaceValue === undefined) {
    return text;
  }

  return text.replace(findValue, replaceValue);
}

function extractCode(input: string): string {
  const fence = input.match(/```[a-zA-Z0-9]*\n([\s\S]*?)```/);
  return fence ? fence[1] : input;
}

function buildSimpleDiff(before: string, after: string): string {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const out: string[] = [];
  const max = Math.max(a.length, b.length);

  for (let i = 0; i < max; i += 1) {
    const oldLine = a[i];
    const newLine = b[i];
    if (oldLine === newLine) {
      continue;
    }
    if (oldLine !== undefined) {
      out.push(`- ${oldLine}`);
    }
    if (newLine !== undefined) {
      out.push(`+ ${newLine}`);
    }
  }

  return out.slice(0, 250).join("\n");
}

function countDiffLines(diff: string): number {
  if (!diff) {
    return 0;
  }
  return diff.split(/\r?\n/).length;
}

function verifyGeneratedOutput(after: string): string[] {
  const issues: string[] = [];
  if (/-----BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY-----/.test(after)) {
    issues.push("Generated output includes private key marker");
  }
  if (/api[_-]?key\s*[:=]/i.test(after)) {
    issues.push("Generated output includes API key-like assignment");
  }
  if (/token\s*[:=]\s*['\"][A-Za-z0-9\-_.]{16,}['\"]/i.test(after)) {
    issues.push("Generated output includes token-like secret assignment");
  }
  return issues;
}
