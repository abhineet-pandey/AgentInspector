import * as crypto from "crypto";
import * as os from "os";
import * as vscode from "vscode";
import {
  appendMessageAuditEntry,
  clearLlmInsight,
  getLlmInsight,
  getOutboundEvents,
  getMessageAuditEntries,
  getProjectAnalysis,
  getProjectExclusions,
  replaceExtensionMessageAuditEntries,
  saveProjectAnalysis,
  saveLlmInsight,
  setProjectExclusions
} from "./audit";
import { configureLocalLlm, generateLlmInsight } from "./llmAnalyzer";
import { getPolicy, getScopeLocks, setScopeLocks } from "./policy";
import { scanProjectTarget } from "./projectScanner";
import { analyzeInstalledExtensions, buildExtensionMessageAuditEntries } from "./scanner";
import { rollbackLastEdit, runSafeAgent } from "./safeAgent";
import { CustomSecurityRule, ExtensionRisk, LlmInsight, ProjectAnalysis } from "./types";
import { validateUserRegex } from "./userRegex";
import { requireTrustedWorkspace } from "./workspaceTrust";
import { SIDEBAR_CSS } from "./dashboardTheme";

let lastRisks: ExtensionRisk[] = [];
let lastProjectAnalysis: ProjectAnalysis | undefined;
let lastLlmInsight: LlmInsight | undefined;
let localLlmAnalyzing = false;

export function activateTrustLayer(context: vscode.ExtensionContext): void {
  const sidebarProvider = new TrustSidebarProvider(context, () => lastRisks, () => lastProjectAnalysis);
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "agentInspector.showDashboard";
  statusBar.show();

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(TrustSidebarProvider.viewType, sidebarProvider)
  );
  context.subscriptions.push(statusBar);

  const refreshUi = (): void => {
    lastLlmInsight = getLlmInsight(context);
    sidebarProvider.refresh();
    updateStatusBar(context, statusBar);
  };

  let projectScanRunning = false;

  const runProjectScan = async (mode: "file" | "folder"): Promise<void> => {
    if (projectScanRunning) {
      vscode.window.showInformationMessage("A project scan is already running. Wait for it to finish.");
      return;
    }
    if (!requireTrustedWorkspace(mode === "file" ? "File scan" : "Project folder scan")) {
      return;
    }
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: mode === "file",
      canSelectFolders: mode === "folder",
      canSelectMany: false,
      openLabel: mode === "file" ? "Scan File" : "Scan Project Folder"
    });

    if (!picks || picks.length === 0) {
      return;
    }

    // Re-check after the dialog: another scan may have started while it was open.
    if (projectScanRunning) {
      vscode.window.showInformationMessage("A project scan is already running. Wait for it to finish.");
      return;
    }

    const targetPath = picks[0].fsPath;
    const policy = getPolicy(context);
    const storedExclusions = getProjectExclusions(context);
    const exclusions = uniq([...policy.projectScanExclusions, ...storedExclusions]);

    projectScanRunning = true;
    try {
      const analysis = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Agent Inspector: scanning ${mode === "file" ? "file" : "project folder"}`,
          cancellable: false
        },
        () => scanProjectTarget(targetPath, policy.maxProjectScanFiles, exclusions, policy.customSecurityRules)
      );
      lastProjectAnalysis = analysis;
      saveProjectAnalysis(context, analysis);
      // The saved LLM explanation describes the previous results, so drop it.
      lastLlmInsight = undefined;
      await clearLlmInsight(context);
      appendMessageAuditEntry(context, {
        timestamp: new Date().toISOString(),
        sourceType: "api",
        sourceId: "project-scanner",
        destination: targetPath,
        status: "observed",
        summary: `${mode === "file" ? "File" : "Folder"} scan executed`,
        detail: `Findings: ${analysis.findings.length}, risk: ${analysis.riskScore}`
      });

      vscode.window.showInformationMessage(
        `${mode === "file" ? "File" : "Project"} scan complete: ${analysis.scannedFiles} files, risk ${analysis.riskScore}.`
      );
    } catch (error) {
      vscode.window.showErrorMessage(
        `${mode === "file" ? "File" : "Project folder"} scan failed for ${targetPath}: ${(error as Error).message}`
      );
    } finally {
      projectScanRunning = false;
      refreshUi();
    }
  };

  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => refreshUi()));

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.openDashboard", async () => {
      await vscode.commands.executeCommand("agentInspector.showDashboard");
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.analyzeExtensions", async () => {
      const risks = await analyzeInstalledExtensions(context);
      lastRisks = risks;
      replaceExtensionMessageAuditEntries(context, buildExtensionMessageAuditEntries(risks));
      const high = risks.filter((r) => r.riskScore >= 50).length;
      vscode.window.showInformationMessage(`Analyzed ${risks.length} extensions. ${high} flagged high risk.`);
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.scanProjectFolder", async () => {
      await runProjectScan("folder");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.scanProjectFile", async () => {
      await runProjectScan("file");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.configureLocalLlm", async () => {
      const changed = await configureLocalLlm(context);
      if (changed) {
        refreshUi();
        const runNow = await vscode.window.showInformationMessage(
          "Local LLM configured. Generate a human-readable explanation now?",
          "Generate Explanation",
          "Later"
        );
        if (runNow === "Generate Explanation") {
          await runLocalLlmInsight(context, refreshUi);
          return;
        }
      }
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.explainWithLocalLlm", async () => {
      await runLocalLlmInsight(context, refreshUi);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.configureProjectExclusions", async () => {
      const action = await vscode.window.showQuickPick(
        ["Add Excluded Paths", "Clear Excluded Paths", "View Excluded Paths"],
        { placeHolder: "Project scan exclusions" }
      );

      if (!action) {
        return;
      }

      if (action === "Clear Excluded Paths") {
        await setProjectExclusions(context, []);
        vscode.window.showInformationMessage("Project scan exclusions cleared.");
        refreshUi();
        return;
      }

      if (action === "View Excluded Paths") {
        const exclusions = getProjectExclusions(context);
        const text = exclusions.length > 0 ? exclusions.join("\n") : "No excluded paths set.";
        vscode.window.showInformationMessage(text, { modal: true });
        return;
      }

      const picks = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: "Exclude from Project Scan"
      });

      if (!picks) {
        return;
      }

      const existing = getProjectExclusions(context);
      const paths = uniq([...existing, ...picks.map((p) => p.fsPath)]);
      await setProjectExclusions(context, paths);
      vscode.window.showInformationMessage(
        `Project exclusions updated (${paths.length - existing.length} added, ${paths.length} total).`
      );
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.manageCustomRules", async () => {
      const action = await vscode.window.showQuickPick(
        [
          "Add Custom Rule",
          "Custom Rule Format Guide",
          "View Custom Rules",
          "Export Custom Rules",
          "Export Default Custom Rules",
          "Import Custom Rules",
          "Clear Custom Rules"
        ],
        { placeHolder: "Manage custom security rules" }
      );
      if (!action) {
        return;
      }

      const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
      const current = (cfg.get<CustomSecurityRule[]>("customSecurityRules", []) || []) as CustomSecurityRule[];

      if (action === "Clear Custom Rules") {
        await cfg.update("customSecurityRules", [], vscode.ConfigurationTarget.Workspace);
        vscode.window.showInformationMessage("Custom security rules cleared.");
        refreshUi();
        return;
      }

      if (action === "View Custom Rules") {
        const msg = current.length
          ? current.map((r, i) => `${i + 1}. ${r.name} [${r.target}] /${r.pattern}/ (${r.severity})`).join("\n")
          : "No custom rules configured.";
        vscode.window.showInformationMessage(msg, { modal: true });
        return;
      }

      if (action === "Custom Rule Format Guide") {
        await vscode.commands.executeCommand("aiTrustLayer.showCustomRuleFormat");
        return;
      }

      if (action === "Export Custom Rules") {
        await exportCustomRules(current);
        return;
      }

      if (action === "Export Default Custom Rules") {
        const defaults = getDefaultCustomRules();
        await exportCustomRules(defaults, "ai-trust-layer-default-rules.json");
        return;
      }

      if (action === "Import Custom Rules") {
        const imported = await importCustomRules(current);
        if (imported) {
          await cfg.update("customSecurityRules", imported, vscode.ConfigurationTarget.Workspace);
          vscode.window.showInformationMessage(`Custom security rules updated (${imported.length} rules).`);
          refreshUi();
        }
        return;
      }

      const name = await vscode.window.showInputBox({ title: "Rule name", placeHolder: "Block Hardcoded Passwords" });
      if (!name) return;
      const pattern = await vscode.window.showInputBox({
        title: "Regex pattern",
        placeHolder: "password\\s*[:=]\\s*['\\\"].+['\\\"]",
        validateInput: (value) => validateUserRegex(value)
      });
      if (!pattern) return;
      const severity = await vscode.window.showQuickPick(["high", "medium", "low"], { title: "Severity" });
      if (!severity) return;
      const target = await vscode.window.showQuickPick(["both", "project", "extension"], { title: "Rule target" });
      if (!target) return;
      const category = await vscode.window.showInputBox({ title: "Category", value: "Custom Rule" });
      if (!category) return;

      const next = [...current, { name, pattern, severity, target, category }];
      await cfg.update("customSecurityRules", next, vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage(`Custom rule added: ${name}`);
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.exportCustomRules", async () => {
      const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
      const current = (cfg.get<CustomSecurityRule[]>("customSecurityRules", []) || []) as CustomSecurityRule[];
      await exportCustomRules(current);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.exportDefaultCustomRules", async () => {
      const defaults = getDefaultCustomRules();
      await exportCustomRules(defaults, "ai-trust-layer-default-rules.json");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.importCustomRules", async () => {
      const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
      const current = (cfg.get<CustomSecurityRule[]>("customSecurityRules", []) || []) as CustomSecurityRule[];
      const imported = await importCustomRules(current);
      if (!imported) {
        return;
      }
      await cfg.update("customSecurityRules", imported, vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage(`Custom security rules updated (${imported.length} rules).`);
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.runSafeAgent", async () => {
      if (!requireTrustedWorkspace("Safe Agent mode")) {
        return;
      }
      try {
        const result = await runSafeAgent(context);
        if (!result) {
          return;
        }
        const verifyText = result.verifyNotes.join("; ");
        const status = result.applied ? "Applied" : "Not applied";
        vscode.window.showInformationMessage(`${status}. ${verifyText}`);
      } catch (error) {
        vscode.window.showErrorMessage(`Safe Agent failed: ${(error as Error).message}`);
      } finally {
        refreshUi();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.rollbackLastEdit", async () => {
      const ok = await rollbackLastEdit(context);
      if (ok) {
        vscode.window.showInformationMessage("Roll back completed.");
      }
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.configureScope", async () => {
      const action = await vscode.window.showQuickPick(
        ["Set Scope Locks", "Clear scope locks (allow all workspace paths)", "View current scope locks"],
        { placeHolder: "Safe Agent scope locks (this workspace)" }
      );

      if (!action) {
        return;
      }

      if (action === "Clear scope locks (allow all workspace paths)") {
        await setScopeLocks(context, []);
        vscode.window.showInformationMessage("Scope locks cleared. All workspace paths are allowed.");
        refreshUi();
        return;
      }

      if (action === "View current scope locks") {
        const locks = getScopeLocks(context);
        const text = locks.length > 0 ? locks.join("\n") : "No scope locks set. All workspace paths are allowed.";
        vscode.window.showInformationMessage(text, { modal: true });
        return;
      }

      const picks = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: "Set Allowed Scope"
      });

      if (!picks || picks.length === 0) {
        return;
      }

      const paths = picks.map((p) => p.fsPath);
      await setScopeLocks(context, paths);
      vscode.window.showInformationMessage(`Scope locks updated (${paths.length} paths).`);
      refreshUi();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.openOutboundDataLog", async () => {
      const entries = getOutboundEvents(context);
      const content = formatOutboundDataLog(entries);
      const doc = await vscode.workspace.openTextDocument({
        language: "log",
        content
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.openCurrentRules", async () => {
      const policy = getPolicy(context);
      const content = formatCurrentRulesLog(policy.customSecurityRules);
      const doc = await vscode.workspace.openTextDocument({
        language: "json",
        content
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiTrustLayer.showCustomRuleFormat", async () => {
      const doc = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: customRuleFormatGuide()
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      const fp = doc.uri.fsPath.toLowerCase();
      const sensitive = [".env", "id_rsa", "id_ed25519", "credentials", "token"];
      if (sensitive.some((s) => fp.includes(s))) {
        vscode.window.showWarningMessage(
          "Agent Inspector alert: sensitive file opened. Privacy mode and redaction rules protect outbound AI calls."
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((ev) => {
      if (ev.affectsConfiguration("aiTrustLayer")) {
        refreshUi();
      }
    })
  );

  lastProjectAnalysis = getProjectAnalysis(context);
  refreshUi();
}

async function runLocalLlmInsight(context: vscode.ExtensionContext, refreshUi: () => void): Promise<void> {
  if (localLlmAnalyzing) {
    return;
  }
  if (!requireTrustedWorkspace("Local LLM analysis")) {
    return;
  }
  localLlmAnalyzing = true;
  refreshUi();

  try {
    const insight = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Agent Inspector: asking local LLM to explain results",
        cancellable: false
      },
      () =>
        generateLlmInsight(
          context,
          lastProjectAnalysis || getProjectAnalysis(context),
          lastRisks,
          getOutboundEvents(context),
          getMessageAuditEntries(context)
        )
    );
    lastLlmInsight = insight;
    saveLlmInsight(context, insight);
    vscode.window.showInformationMessage(`Local LLM analysis complete with ${insight.model}.`);
  } catch (error) {
    vscode.window.showErrorMessage(`Local LLM analysis failed: ${(error as Error).message}`);
  } finally {
    localLlmAnalyzing = false;
    refreshUi();
  }
}

class TrustSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "aiTrustLayer.sidebar";
  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getRisks: () => ExtensionRisk[],
    private readonly getProject: () => ProjectAnalysis | undefined
  ) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.disposeViewListeners();
    this.view = view;
    // Changing options reloads the current document; give it one that already carries a CSP so
    // VS Code never loads an empty page without one (refresh() below sets the real content).
    view.webview.html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none';"></head><body></body></html>`;
    view.webview.options = { enableScripts: true };
    setTimeout(() => {
      void vscode.commands.executeCommand("agentInspector.showDashboard");
    }, 0);

    this.viewDisposables.push(
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.disposeViewListeners();
        }
      })
    );

    this.viewDisposables.push(view.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
      switch (msg.command) {
        case "scan":
          await vscode.commands.executeCommand("aiTrustLayer.analyzeExtensions");
          break;
        case "scanProject":
          await vscode.commands.executeCommand("aiTrustLayer.scanProjectFolder");
          break;
        case "scanProjectFile":
          await vscode.commands.executeCommand("aiTrustLayer.scanProjectFile");
          break;
        case "projectExclusions":
          await vscode.commands.executeCommand("aiTrustLayer.configureProjectExclusions");
          break;
        case "manageRules":
          await vscode.commands.executeCommand("aiTrustLayer.manageCustomRules");
          break;
        case "configureLocalLlm":
          await vscode.commands.executeCommand("aiTrustLayer.configureLocalLlm");
          break;
        case "explainWithLocalLlm":
          await vscode.commands.executeCommand("aiTrustLayer.explainWithLocalLlm");
          break;
        case "safeAgent":
          await vscode.commands.executeCommand("aiTrustLayer.runSafeAgent");
          break;
        case "scope":
          await vscode.commands.executeCommand("aiTrustLayer.configureScope");
          break;
        case "rollback":
          await vscode.commands.executeCommand("aiTrustLayer.rollbackLastEdit");
          break;
        case "settings":
          await vscode.commands.executeCommand(
            "workbench.action.openSettings",
            `@ext:${this.context.extension.id} aiTrustLayer`
          );
          break;
        case "outboundLog":
          await vscode.commands.executeCommand("aiTrustLayer.openOutboundDataLog");
          break;
        case "currentRules":
          await vscode.commands.executeCommand("aiTrustLayer.openCurrentRules");
          break;
        default:
          break;
      }
      this.refresh();
    }));

    this.refresh();
  }

  public refresh(): void {
    const view = this.view;
    if (!view) {
      return;
    }

    const policy = getPolicy(this.context);
    const events = getOutboundEvents(this.context).slice(0, 10);
    const risks = this.getRisks().slice(0, 10);
    const project = this.getProject();
    const insight = lastLlmInsight || getLlmInsight(this.context);
    const exclusions = getProjectExclusions(this.context);
    try {
      const logoUri = view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "icon.png")).toString();
      view.webview.html = renderSidebar(policy, events, risks, project, exclusions, insight, logoUri, view.webview.cspSource);
    } catch (error) {
      const message = (error as Error).message || String(error);
      if (!/disposed/i.test(message)) {
        throw error;
      }
      // The view was disposed before onDidDispose reached us ("Webview is disposed").
      if (this.view === view) {
        this.view = undefined;
        this.disposeViewListeners();
      }
    }
  }

  private disposeViewListeners(): void {
    const disposables = this.viewDisposables;
    this.viewDisposables = [];
    for (const disposable of disposables) {
      disposable.dispose();
    }
  }
}

function updateStatusBar(context: vscode.ExtensionContext, item: vscode.StatusBarItem): void {
  const policy = getPolicy(context);
  const events = getOutboundEvents(context);
  const blocked = events.filter((e) => e.blocked).length;
  const high = lastRisks.filter((r) => r.riskScore >= 50).length;

  item.text = `$(shield) Inspector ${policy.privacyMode ? "Privacy On" : "Privacy Off"} High ${high} Blocked ${blocked}`;
  item.tooltip = "Agent Inspector security status. Click to open Agent Inspector.";
}

function renderSidebar(
  policy: ReturnType<typeof getPolicy>,
  events: ReturnType<typeof getOutboundEvents>,
  risks: ExtensionRisk[],
  project: ProjectAnalysis | undefined,
  exclusions: string[],
  insight: LlmInsight | undefined,
  logoUri: string,
  cspSource: string
): string {
  const nonce = createNonce();
  const riskRows = risks
    .map(
      (r) => `<tr><td>${escapeHtml(r.displayName)}</td><td>${r.riskScore}</td><td>${escapeHtml(
        r.systemPermissions.slice(0, 1).join("; ") || "-"
      )}</td></tr>`
    )
    .join("\n");

  const eventRows = events
    .map(
      (e) => `<tr><td>${escapeHtml(new Date(e.timestamp).toLocaleTimeString())}</td><td>${
        e.blocked ? "Blocked" : "Allowed"
      }</td><td>${escapeHtml(e.reason || "-")}</td></tr>`
    )
    .join("\n");

  const projectRisk = project ? `${project.riskScore}` : "-";
  const insightSummary = insight
    ? `<div class="insight"><div class="small">Model: ${escapeHtml(insight.model)} · ${escapeHtml(
        new Date(insight.timestamp).toLocaleString()
      )}</div>${renderMarkdownish(insight.summary)}</div>`
    : renderLocalLlmSetup(policy.localLlm.endpoint, policy.localLlm.model, "sidebar", localLlmAnalyzing);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>${SIDEBAR_CSS}
</style>
</head>
<body>
  <div class="card sidebarHero">
    ${logoUri ? `<div class="sidebarLogo" aria-hidden="true"><img src="${escapeHtml(logoUri)}" alt=""></div>` : ""}
    <div class="sidebarTitle">
      <div class="sidebarKicker">Analytics online</div>
      <h1>Agent Inspector</h1>
      <div class="small">Local-first visibility into agent context, workspace access, extension risk, and outbound AI activity.</div>
    </div>
  </div>
  <div class="card">
    <div class="stat">Privacy Mode: <strong>${policy.privacyMode ? "Enabled" : "Disabled"}</strong></div>
    <div class="stat">Default Provider: <strong>${escapeHtml(policy.defaultModelProvider)}</strong></div>
    <div class="stat">Project Risk: <strong>${escapeHtml(projectRisk)}</strong></div>
    <div class="stat">Project Exclusions: <strong>${exclusions.length}</strong></div>
    <div class="actionStrip">
      <button class="primary" data-sidebar-command="scan">Rescan Extensions</button>
      <button class="primary" data-sidebar-command="scanProject">Scan Folder</button>
      <button class="primary" data-sidebar-command="scanProjectFile">Scan File</button>
      <button data-sidebar-command="projectExclusions">Set Exclusions</button>
      <button data-sidebar-command="configureLocalLlm">LLM Settings</button>
      <button class="primary" data-sidebar-command="explainWithLocalLlm">Explain Results</button>
      <button data-sidebar-command="manageRules">Manage Rules</button>
      <button data-sidebar-command="safeAgent">Run Safe Agent</button>
      <button data-sidebar-command="rollback">Roll Back</button>
      <button data-sidebar-command="scope">Set Scope</button>
      <button data-sidebar-command="outboundLog">Outbound Data Log</button>
      <button data-sidebar-command="currentRules">Current Rules</button>
      <button data-sidebar-command="settings">Open Settings</button>
    </div>
  </div>

  <details class="card" open>
    <summary>Human-Readable Local LLM Analysis</summary>
    <div class="sectionBody">${insightSummary}</div>
  </details>

  <details class="card" open>
    <summary>Extension Permission Profile</summary>
    <div class="sectionBody">
      <table>
        <thead><tr><th>Extension</th><th>Risk</th><th>System Permission</th></tr></thead>
        <tbody>${riskRows || '<tr><td colspan="3">No extension scan data yet.</td></tr>'}</tbody>
      </table>
    </div>
  </details>

  <details class="card">
    <summary>Outbound AI Events</summary>
    <div class="sectionBody">
      <table>
        <thead><tr><th>Time</th><th>Action</th><th>Reason</th></tr></thead>
        <tbody>${eventRows || '<tr><td colspan="3">No outbound events.</td></tr>'}</tbody>
      </table>
      <div class="small warn">Blocked calls and privacy denials are shown here.</div>
    </div>
  </details>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.querySelectorAll('[data-sidebar-command]').forEach((button) => {
    button.addEventListener('click', () => {
      vscode.postMessage({ command: button.getAttribute('data-sidebar-command') });
    });
  });
</script>
</body>
</html>`;
}

function buildAgentProfile(policy: ReturnType<typeof getPolicy>): { permissions: string[]; folders: string } {
  const permissions = [
    "Read workspace files (within scope)",
    "Write workspace files in Safe Agent apply mode",
    "Read git diff metadata (if requested)",
    "Optional outbound model calls (policy-controlled)",
    "Secret redaction before outbound calls",
    "Roll back the last AI-applied edit"
  ];

  if (policy.privacyMode) {
    permissions.push("Privacy mode confirmation required for cloud calls");
  }

  const folders = policy.scopeLocks.length > 0 ? policy.scopeLocks.join(", ") : "All workspace folders";
  return { permissions, folders };
}

function uniq(items: string[]): string[] {
  return Array.from(new Set(items));
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function createNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

function renderLocalLlmSetup(
  endpoint: string,
  model: string,
  surface: "sidebar" | "tab",
  analyzing: boolean
): string {
  const compact = surface === "sidebar";
  const heading = compact ? "" : '<div class="pill-label">Local LLM explanation is ready to configure</div>';
  const configureButton = surface === "tab"
    ? `<button type="button" data-command="aiTrustLayer.configureLocalLlm"${analyzing ? " disabled" : ""}>Select Server/Model</button>`
    : `<button type="button" data-sidebar-command="configureLocalLlm"${analyzing ? " disabled" : ""}>Select Server/Model</button>`;
  const generateButton = surface === "tab"
    ? `<button type="button" class="primary" data-command="aiTrustLayer.explainWithLocalLlm"${analyzing ? " disabled" : ""}>${analyzing ? "Analyzing..." : "Generate and Reload"}</button>`
    : `<button type="button" class="primary" data-sidebar-command="explainWithLocalLlm"${analyzing ? " disabled" : ""}>${analyzing ? "Analyzing..." : "Generate and Reload"}</button>`;
  return `
    <div class="llm-setup">
      ${heading}
      <div class="${compact ? "small" : "sub"}">No local LLM explanation has been generated yet.</div>
      <div class="${compact ? "small" : "sub"}">Server: <strong>${escapeHtml(endpoint)}</strong></div>
      <div class="${compact ? "small" : "sub"}">Model: <strong>${escapeHtml(model)}</strong></div>
      <div class="llm-actions">
        ${configureButton}
        ${generateButton}
      </div>
    </div>
  `;
}

function renderMarkdownish(input: string): string {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let listOpen = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (listOpen) {
        out.push("</ul>");
        listOpen = false;
      }
      continue;
    }

    const heading = trimmed.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      if (listOpen) {
        out.push("</ul>");
        listOpen = false;
      }
      out.push(`<h3>${escapeHtml(heading[1])}</h3>`);
      continue;
    }

    const bullet = trimmed.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      if (!listOpen) {
        out.push("<ul>");
        listOpen = true;
      }
      out.push(`<li>${escapeHtml(bullet[1])}</li>`);
      continue;
    }

    if (listOpen) {
      out.push("</ul>");
      listOpen = false;
    }
    out.push(`<p>${escapeHtml(trimmed)}</p>`);
  }

  if (listOpen) {
    out.push("</ul>");
  }

  return out.join("");
}

async function exportCustomRules(rules: CustomSecurityRule[], defaultFileName = "ai-trust-layer-rules.json"): Promise<void> {
  if (rules.length === 0) {
    vscode.window.showInformationMessage("No custom rules available to export.");
    return;
  }

  const target = await vscode.window.showSaveDialog({
    saveLabel: "Export Rules",
    filters: { JSON: ["json"] },
    defaultUri: defaultExportUri(defaultFileName)
  });

  if (!target) {
    return;
  }

  const content = JSON.stringify(rules, null, 2);
  try {
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, "utf8"));
  } catch (error) {
    vscode.window.showErrorMessage(`Unable to export rules to ${target.fsPath}: ${(error as Error).message}`);
    return;
  }
  vscode.window.showInformationMessage(`Exported ${rules.length} custom rules to ${target.fsPath}`);
}

function defaultExportUri(fileName: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? vscode.Uri.joinPath(folder.uri, fileName) : vscode.Uri.joinPath(vscode.Uri.file(os.homedir()), fileName);
}

function getDefaultCustomRules(): CustomSecurityRule[] {
  const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
  const inspected = cfg.inspect<CustomSecurityRule[]>("customSecurityRules");
  const defaults = inspected?.defaultValue;
  return Array.isArray(defaults) ? defaults.filter(isCustomRule) : [];
}

async function importCustomRules(existing: CustomSecurityRule[]): Promise<CustomSecurityRule[] | undefined> {
  const picks = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: "Import Rules",
    filters: { JSON: ["json"] }
  });
  if (!picks || picks.length === 0) {
    return;
  }

  let parsed: unknown;
  try {
    const raw = await vscode.workspace.fs.readFile(picks[0]);
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch (error) {
    vscode.window.showErrorMessage(`Unable to import rules: ${(error as Error).message}`);
    return;
  }

  if (!Array.isArray(parsed)) {
    vscode.window.showErrorMessage("Import failed: JSON must be an array of rules.");
    return;
  }

  const wellFormed = parsed.filter(isCustomRule);
  if (wellFormed.length === 0) {
    vscode.window.showErrorMessage("Import failed: no valid rules found.");
    return;
  }

  const incoming: CustomSecurityRule[] = [];
  const skipped: string[] = [];
  for (const rule of wellFormed) {
    const problem = validateUserRegex(rule.pattern);
    if (problem) {
      skipped.push(`${rule.name}: ${problem}`);
    } else {
      incoming.push(rule);
    }
  }

  if (incoming.length === 0) {
    vscode.window.showErrorMessage(`Import failed: every rule has an invalid pattern. ${skipped.join(" ")}`, {
      modal: true
    });
    return;
  }

  if (skipped.length > 0) {
    const proceed = await vscode.window.showWarningMessage(
      `Skipping ${skipped.length} rule(s) with invalid patterns; ${incoming.length} rule(s) can be imported.`,
      { modal: true, detail: skipped.join("\n") },
      "Import Valid Rules"
    );
    if (proceed !== "Import Valid Rules") {
      return;
    }
  }

  const strategy = await vscode.window.showQuickPick(["Merge with existing", "Replace existing"], {
    title: "Import strategy"
  });
  if (!strategy) {
    return;
  }

  if (strategy === "Replace existing") {
    return incoming;
  }

  const merged = new Map<string, CustomSecurityRule>();
  for (const rule of [...existing, ...incoming]) {
    merged.set(ruleIdentity(rule), rule);
  }
  return Array.from(merged.values());
}

function isCustomRule(value: unknown): value is CustomSecurityRule {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rule = value as Record<string, unknown>;
  return (
    typeof rule.name === "string" &&
    typeof rule.pattern === "string" &&
    typeof rule.category === "string" &&
    (rule.severity === "high" || rule.severity === "medium" || rule.severity === "low") &&
    (rule.target === "project" || rule.target === "extension" || rule.target === "both")
  );
}

function ruleIdentity(rule: CustomSecurityRule): string {
  return `${rule.name}::${rule.pattern}::${rule.target}`;
}

function formatOutboundDataLog(events: ReturnType<typeof getOutboundEvents>): string {
  if (events.length === 0) {
    return "No outbound events recorded.";
  }

  const lines: string[] = [];
  for (const [index, event] of events.entries()) {
    lines.push(`Event #${index + 1}`);
    lines.push(`timestamp: ${event.timestamp}`);
    lines.push(`provider: ${event.provider}`);
    lines.push(`endpoint: ${event.endpoint}`);
    lines.push(`status: ${event.blocked ? "blocked" : "allowed"}`);
    lines.push(`reason: ${event.reason || "-"}`);
    lines.push(`payloadBytes: ${event.payloadBytes}`);
    lines.push(`redactions: ${event.redactions}`);
    lines.push("payloadPreview:");
    lines.push(event.payloadPreview || "-");
    lines.push("");
  }
  return lines.join("\n");
}

function formatCurrentRulesLog(rules: CustomSecurityRule[]): string {
  if (rules.length === 0) {
    return JSON.stringify(
      {
        appliedRules: [],
        note: "No custom rules are currently applied."
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      appliedRulesCount: rules.length,
      appliedRules: rules
    },
    null,
    2
  );
}

function customRuleFormatGuide(): string {
  return [
    "# Custom Rule Format",
    "",
    "Each rule must be a JSON object with these fields:",
    "",
    "- `name`: string",
    "- `pattern`: string (regular expression source, without surrounding `/.../`; prefix with `(?i)` for case-insensitive)",
    "- `severity`: one of `high`, `medium`, `low`",
    "- `category`: string",
    "- `target`: one of `project`, `extension`, `both`",
    "",
    "Inside JSON, every backslash in the regex must be doubled (`\\s` is written `\\\\s`) and double quotes must be escaped (`\\\"`).",
    "",
    "## Single Rule Example",
    "",
    "```json",
    "{",
    '  "name": "Detect Hardcoded Password",',
    '  "pattern": "password\\\\s*[:=]\\\\s*[\\"\'][^\\"\']+[\\"\']",',
    '  "severity": "high",',
    '  "category": "Secrets",',
    '  "target": "both"',
    "}",
    "```",
    "",
    "## Import File Example",
    "",
    "```json",
    "[",
    "  {",
    '    "name": "Detect Hardcoded Password",',
    '    "pattern": "password\\\\s*[:=]\\\\s*[\\"\'][^\\"\']+[\\"\']",',
    '    "severity": "high",',
    '    "category": "Secrets",',
    '    "target": "both"',
    "  },",
    "  {",
    '    "name": "Dangerous Eval",',
    '    "pattern": "\\\\beval\\\\s*\\\\(",',
    '    "severity": "medium",',
    '    "category": "Code Execution",',
    '    "target": "project"',
    "  }",
    "]",
    "```"
  ].join("\n");
}

export function deactivateTrustLayer(): void {
  // No-op cleanup for MVP.
}

export function renderTrustLayerTab(context: vscode.ExtensionContext): string {
  const policy = getPolicy(context);
  const events = getOutboundEvents(context).slice(0, 12);
  const risks = lastRisks.slice(0, 12);
  const project = lastProjectAnalysis || getProjectAnalysis(context);
  const insight = lastLlmInsight || getLlmInsight(context);
  const exclusions = getProjectExclusions(context);
  const messageAudit = getMessageAuditEntries(context).slice(0, 12);
  const highRiskCount = risks.filter((risk) => risk.riskScore >= 50).length;
  const blockedCount = events.filter((event) => event.blocked).length;
  const agentProfile = buildAgentProfile(policy);

  const riskRows = risks
    .map(
      (risk) => `<tr>
        <td>${escapeHtml(risk.displayName)}<div class="subtle">${escapeHtml(risk.id)} v${escapeHtml(risk.version)}</div></td>
        <td>${risk.riskScore}</td>
        <td>${escapeHtml(risk.systemPermissions.join(", ") || "-")}</td>
        <td>${escapeHtml(risk.fileAccessSignals.slice(0, 4).join(", ") || "-")}</td>
      </tr>`
    )
    .join("");

  const eventRows = events
    .map(
      (event) => `<tr>
        <td>${escapeHtml(new Date(event.timestamp).toLocaleTimeString())}</td>
        <td>${escapeHtml(event.provider)}</td>
        <td>${event.blocked ? "Blocked" : "Allowed"}</td>
        <td>${escapeHtml(event.reason || "-")}</td>
      </tr>`
    )
    .join("");

  const auditRows = messageAudit
    .map(
      (entry) => `<tr>
        <td>${escapeHtml(new Date(entry.timestamp).toLocaleTimeString())}</td>
        <td>${escapeHtml(entry.sourceType)}</td>
        <td>${escapeHtml(entry.sourceId)}</td>
        <td>${escapeHtml(entry.status)}</td>
        <td>${escapeHtml(entry.summary)}</td>
      </tr>`
    )
    .join("");

  const findingRows = (project?.findings || [])
    .slice(0, 12)
    .map(
      (finding) => `<tr>
        <td>${escapeHtml(finding.severity)}</td>
        <td>${escapeHtml(finding.category)}</td>
        <td>${escapeHtml(finding.filePath)}</td>
        <td>${escapeHtml(finding.detail)}</td>
      </tr>`
    )
    .join("");

  return `
    <div class="privacy-panel trust-layer-panel" aria-label="Agent Inspector security controls">
      <div class="explain">
        Agent Inspector shows extension risk, project scan findings, outbound AI activity, scope locks, and Safe Agent policy controls.
      </div>

      <div class="actions trust-actions">
        <button type="button" data-command="aiTrustLayer.analyzeExtensions">Rescan Extensions</button>
        <button type="button" data-command="aiTrustLayer.scanProjectFolder">Scan Folder</button>
        <button type="button" data-command="aiTrustLayer.scanProjectFile">Scan File</button>
        <button type="button" data-command="aiTrustLayer.runSafeAgent">Run Safe Agent</button>
        <button type="button" data-command="aiTrustLayer.rollbackLastEdit">Roll Back</button>
        <button type="button" data-command="aiTrustLayer.configureScope">Set Scope</button>
        <button type="button" data-command="aiTrustLayer.configureProjectExclusions">Set Exclusions</button>
        <button type="button" data-command="aiTrustLayer.configureLocalLlm">LLM Settings</button>
        <button type="button" class="primary" data-command="aiTrustLayer.explainWithLocalLlm">Explain Results</button>
        <button type="button" data-command="aiTrustLayer.manageCustomRules">Manage Rules</button>
        <button type="button" data-command="aiTrustLayer.openOutboundDataLog">Outbound Log</button>
        <button type="button" data-command="aiTrustLayer.openCurrentRules">Current Rules</button>
      </div>

      <section class="summary trust-summary">
        <div class="metric">
          <div class="metric-label">Privacy mode</div>
          <div class="metric-value">${policy.privacyMode ? "On" : "Off"}</div>
        </div>
        <div class="metric">
          <div class="metric-label">High-risk extensions</div>
          <div class="metric-value">${highRiskCount}</div>
        </div>
        <div class="metric">
          <div class="metric-label">Blocked calls</div>
          <div class="metric-value">${blockedCount}</div>
        </div>
        <div class="metric">
          <div class="metric-label">Project risk</div>
          <div class="metric-value">${project ? project.riskScore : "Not scanned"}</div>
        </div>
      </section>

      ${renderTrustSection("Agent Permission Profile", `
        <div class="privacy-grid">
          <div class="pill">
            <div class="pill-label">Allowed folders</div>
            <div class="pill-value">${escapeHtml(agentProfile.folders)}</div>
          </div>
          <div class="pill">
            <div class="pill-label">Project exclusions</div>
            <div class="pill-value">${exclusions.length}</div>
          </div>
          <div class="pill">
            <div class="pill-label">Policy permissions</div>
            <div class="pill-value">${agentProfile.permissions.map(escapeHtml).join(", ")}</div>
          </div>
        </div>
      `)}

      ${renderTrustSection("Human-Readable Local LLM Analysis", insight ? `
        <div class="explain">Generated locally with ${escapeHtml(insight.model)} at ${escapeHtml(new Date(insight.timestamp).toLocaleString())}</div>
        <div class="llm-summary">${renderMarkdownish(insight.summary)}</div>
      ` : `
        ${renderLocalLlmSetup(policy.localLlm.endpoint, policy.localLlm.model, "tab", localLlmAnalyzing)}
      `)}

      ${renderTrustSection("Project Permission and Access Analysis", `
        <div class="explain">Root: ${escapeHtml(project?.rootPath || "Not scanned")} · Scanned files: ${project?.scannedFiles ?? 0}</div>
        <table>
          <thead><tr><th>Severity</th><th>Category</th><th>File</th><th>Detail</th></tr></thead>
          <tbody>${findingRows || '<tr><td colspan="4">No project findings yet. Run Scan Folder or Scan File.</td></tr>'}</tbody>
        </table>
      `)}

      ${renderTrustSection("Extension Permission and Access Analysis", `
        <table>
          <thead><tr><th>Extension</th><th>Risk</th><th>System Permissions</th><th>File Access Signals</th></tr></thead>
          <tbody>${riskRows || '<tr><td colspan="4">No extension scan results yet.</td></tr>'}</tbody>
        </table>
      `)}

      ${renderTrustSection("Outbound AI Activity", `
        <table>
          <thead><tr><th>Time</th><th>Provider</th><th>Action</th><th>Reason</th></tr></thead>
          <tbody>${eventRows || '<tr><td colspan="4">No outbound events recorded.</td></tr>'}</tbody>
        </table>
      `)}

      ${renderTrustSection("Message Audit", `
        <table>
          <thead><tr><th>Time</th><th>Source Type</th><th>Source</th><th>Status</th><th>Summary</th></tr></thead>
          <tbody>${auditRows || '<tr><td colspan="5">No message audit entries yet.</td></tr>'}</tbody>
        </table>
      `)}
    </div>
  `;
}

function renderTrustSection(title: string, body: string): string {
  return `
    <details class="module trust-section" open>
      <summary>${escapeHtml(title)}</summary>
      <div class="trust-section-body">${body}</div>
    </details>
  `;
}
