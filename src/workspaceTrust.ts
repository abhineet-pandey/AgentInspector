import * as vscode from "vscode";

/**
 * Workspace trust gate. In an untrusted (Restricted Mode) workspace, Agent Inspector
 * does not scan project files, discover or read local usage logs, probe local processes,
 * send scan results to an LLM, or edit files with Safe Agent.
 */
export function isWorkspaceTrusted(): boolean {
  return vscode.workspace.isTrusted;
}

/**
 * Returns true when the workspace is trusted. Otherwise tells the user why `action`
 * did not run, offers to open the trust settings, and returns false.
 */
export function requireTrustedWorkspace(action: string): boolean {
  if (vscode.workspace.isTrusted) {
    return true;
  }

  void vscode.window
    .showWarningMessage(
      `${action} is disabled because this workspace is not trusted. Trust the workspace to use it.`,
      "Manage Workspace Trust"
    )
    .then((pick) => {
      if (pick === "Manage Workspace Trust") {
        void vscode.commands.executeCommand("workbench.trust.manage");
      }
    });
  return false;
}
