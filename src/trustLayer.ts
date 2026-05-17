import * as vscode from "vscode";
import {
  appendMessageAuditEntry,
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
import { getPolicy, setScopeLocks } from "./policy";
import { scanProjectTarget } from "./projectScanner";
import { analyzeInstalledExtensions, buildExtensionMessageAuditEntries } from "./scanner";
import { rollbackLastEdit, runSafeAgent } from "./safeAgent";
import { CustomSecurityRule, ExtensionRisk, LlmInsight, MessageAuditEntry, ProjectAnalysis } from "./types";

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

  const runProjectScan = async (mode: "file" | "folder"): Promise<void> => {
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: mode === "file",
      canSelectFolders: mode === "folder",
      canSelectMany: false,
      openLabel: mode === "file" ? "Scan File" : "Scan Project Folder"
    });

    if (!picks || picks.length === 0) {
      return;
    }

    const targetPath = picks[0].fsPath;
    const policy = getPolicy(context);
    const storedExclusions = getProjectExclusions(context);
    const exclusions = uniq([...policy.projectScanExclusions, ...storedExclusions]);

    const analysis = await scanProjectTarget(
      targetPath,
      policy.maxProjectScanFiles,
      exclusions,
      policy.customSecurityRules
    );
    lastProjectAnalysis = analysis;
    saveProjectAnalysis(context, analysis);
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
    refreshUi();
  };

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
        ["Set Excluded Paths", "Clear Excluded Paths", "View Excluded Paths"],
        { placeHolder: "Project scan exclusions" }
      );

      if (!action) {
        return;
      }

      if (action === "Clear Excluded Paths") {
        setProjectExclusions(context, []);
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

      const paths = picks.map((p) => p.fsPath);
      setProjectExclusions(context, paths);
      vscode.window.showInformationMessage(`Project exclusions updated (${paths.length} paths).`);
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
        placeHolder: "password\\s*[:=]\\s*['\\\"].+['\\\"]"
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
      const picks = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: "Set Allowed Scope"
      });

      if (!picks) {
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

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getRisks: () => ExtensionRisk[],
    private readonly getProject: () => ProjectAnalysis | undefined
  ) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    setTimeout(() => {
      void vscode.commands.executeCommand("agentInspector.showDashboard");
    }, 0);

    view.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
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
            "@ext:agent-inspector.agent-inspector aiTrustLayer"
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
    });

    this.refresh();
  }

  public refresh(): void {
    if (!this.view) {
      return;
    }

    const policy = getPolicy(this.context);
    const events = getOutboundEvents(this.context).slice(0, 10);
    const risks = this.getRisks().slice(0, 10);
    const project = this.getProject();
    const insight = lastLlmInsight || getLlmInsight(this.context);
    const exclusions = getProjectExclusions(this.context);
    const logoUri = this.view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "icon.png")).toString();
    this.view.webview.html = renderSidebar(policy, events, risks, project, exclusions, insight, logoUri, this.view.webview.cspSource);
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
<style>
:root {
  --bg: #f6f8fb;
  --card: #ffffff;
  --ink: #1b263b;
  --muted: #5b6780;
  --accent: #0f766e;
  --line: #dde3ee;
  --danger: #b42318;
}
body {
  margin: 0;
  padding: 12px;
  font-family: "IBM Plex Sans", "Segoe UI", sans-serif;
  background:
    radial-gradient(circle at 12% 0%, #d8f3ee 0%, transparent 38%),
    linear-gradient(180deg, #f7fbfd 0%, var(--bg) 58%);
  color: var(--ink);
}
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px; margin-bottom: 10px; }
h1 { font-size: 14px; margin: 0 0 8px; }
h2 { font-size: 12px; margin: 0 0 6px; color: var(--muted); }
.sidebarHero {
  display: flex;
  align-items: center;
  gap: 10px;
  border-color: color-mix(in srgb, var(--accent), var(--line) 38%);
  background:
    linear-gradient(135deg, rgba(15, 118, 110, 0.12), rgba(122, 168, 255, 0.08)),
    var(--card);
  box-shadow: 0 10px 24px rgba(15, 118, 110, 0.08);
}
.sidebarLogo {
  width: 42px;
  height: 42px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border: 1px solid color-mix(in srgb, var(--accent), var(--line) 42%);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.72);
}
.sidebarLogo img { width: 30px; height: 30px; display: block; }
.sidebarTitle { min-width: 0; }
.sidebarKicker {
  color: var(--accent);
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
}
.stat { font-size: 12px; margin: 4px 0; }
button { border: 1px solid var(--line); background: #ffffff; color: var(--ink); border-radius: 8px; padding: 6px 8px; margin: 4px 4px 0 0; cursor: pointer; font-size: 12px; }
button.primary { background: var(--accent); border-color: var(--accent); color: white; }
.actionStrip { display: flex; flex-wrap: nowrap; gap: 4px; overflow-x: auto; overflow-y: hidden; padding-bottom: 4px; scrollbar-gutter: stable; }
.actionStrip button { flex: 0 0 auto; white-space: nowrap; }
table { width: 100%; border-collapse: collapse; font-size: 11px; }
th, td { border-bottom: 1px solid var(--line); text-align: left; padding: 5px; vertical-align: top; }
.warn { color: var(--danger); }
.small { font-size: 11px; color: var(--muted); }
summary { cursor: pointer; font-size: 12px; color: var(--muted); font-weight: 600; }
.sectionBody { margin-top: 8px; }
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

function renderFullDashboard(
  policy: ReturnType<typeof getPolicy>,
  events: ReturnType<typeof getOutboundEvents>,
  risks: ExtensionRisk[],
  project: ProjectAnalysis | undefined,
  exclusions: string[],
  messageAudit: MessageAuditEntry[],
  insight: LlmInsight | undefined
): string {
  const nonce = createNonce();
  const highRiskCount = risks.filter((r) => r.riskScore >= 50).length;
  const blockedCount = events.filter((e) => e.blocked).length;
  const agentProfile = buildAgentProfile(policy);
  const insightBlock = insight
    ? `<div class="sub">Generated locally with ${escapeHtml(insight.model)} at ${escapeHtml(
        new Date(insight.timestamp).toLocaleString()
      )}</div><div class="llm-summary">${renderMarkdownish(insight.summary)}</div>`
    : renderLocalLlmSetup(policy.localLlm.endpoint, policy.localLlm.model, "dashboard", localLlmAnalyzing);

  const riskRows = risks
    .map(
      (r) => `<tr>
<td>${escapeHtml(r.displayName)}<div class="sub">${escapeHtml(r.id)} v${escapeHtml(r.version)}</div></td>
<td>${r.riskScore}</td>
<td>${escapeHtml(r.systemPermissions.join(", ") || "-")}</td>
<td>${escapeHtml(r.fileAccessSignals.slice(0, 8).join(", ") || "-")}</td>
<td>${escapeHtml(r.messageSignals.join(", ") || "-")}</td>
<td>${escapeHtml(r.customRuleHits.join(", ") || "-")}</td>
<td>${escapeHtml(r.domains.slice(0, 8).join(", ") || "-")}</td>
</tr>`
    )
    .join("\n");

  const eventRows = events
    .map(
      (e) => `<tr>
<td>${escapeHtml(new Date(e.timestamp).toLocaleString())}</td>
<td>${escapeHtml(e.provider)}</td>
<td>${escapeHtml(e.endpoint)}</td>
<td>${e.blocked ? "Blocked" : "Allowed"}</td>
<td>${escapeHtml(e.reason || "-")}</td>
</tr>`
    )
    .join("\n");

  const findingsForView = (project?.findings || []).slice(0, 80);
  const projectFindingsRows = findingsForView
    .map(
      (f, i) => `<tr><td>${escapeHtml(f.severity)}</td><td>${escapeHtml(f.category)}</td><td>${escapeHtml(
        f.filePath
      )}</td><td>${escapeHtml(f.detail)}</td><td><button data-threat-index="${i}">View</button></td></tr>`
    )
    .join("\n");
  const findingsJson = escapeScriptJson(findingsForView);
  const messageRows = messageAudit
    .map(
      (m) => `<tr><td>${escapeHtml(new Date(m.timestamp).toLocaleString())}</td><td>${escapeHtml(
        m.sourceType
      )}</td><td>${escapeHtml(m.sourceId)}</td><td>${escapeHtml(m.destination)}</td><td>${escapeHtml(
        m.status
      )}</td><td>${escapeHtml(m.summary)}</td><td>${escapeHtml(m.detail || "-")}</td></tr>`
    )
    .join("\\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
:root { --bg:#f6f8fb; --card:#ffffff; --ink:#1b263b; --muted:#5b6780; --accent:#0f766e; --line:#dde3ee; --danger:#b42318; }
body { margin:0; font-family:"IBM Plex Sans","Segoe UI",sans-serif; background:radial-gradient(circle at 10% 0%, #e5f4f1 0%, var(--bg) 45%); color:var(--ink); }
.wrap { max-width:1200px; margin:22px auto; padding:0 18px 30px; }
h1 { font-size:28px; margin:0 0 12px; }
.grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; margin-bottom:16px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; }
.label { color:var(--muted); font-size:12px; }
.value { font-size:15px; margin-top:4px; }
.warn { color:var(--danger); }
h2 { font-size:18px; margin:14px 0 8px; }
table { width:100%; border-collapse:collapse; font-size:12px; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
th, td { text-align:left; border-bottom:1px solid var(--line); padding:8px; vertical-align:top; }
.sub { color:var(--muted); font-size:11px; margin-top:2px; }
.chip { display:inline-block; border:1px solid var(--line); border-radius:999px; padding:3px 8px; margin:3px 4px 0 0; font-size:11px; }
.actions { display: flex; flex-wrap: nowrap; gap: 8px; margin: 6px 0 14px; overflow-x: auto; overflow-y: hidden; padding-bottom: 4px; scrollbar-gutter: stable; }
button { flex: 0 0 auto; border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:8px; padding:7px 10px; margin-right:0; cursor:pointer; white-space: nowrap; }
button.primary { background: var(--accent); border-color: var(--accent); color:#fff; }
.overlay { position: fixed; inset: 0; background: rgba(9, 18, 33, 0.55); display: none; align-items: center; justify-content: center; z-index: 1000; }
.overlay.open { display: flex; }
.modal { width: min(860px, 92vw); max-height: 85vh; overflow: auto; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px; }
.modal h3 { margin: 0 0 8px; font-size: 18px; }
.modal pre { background: #0f172a; color: #dbeafe; padding: 12px; border-radius: 8px; overflow: auto; font-size: 12px; white-space: pre-wrap; }
.row { margin: 4px 0; font-size: 12px; }
.sectionSummary { cursor: pointer; font-size: 16px; font-weight: 600; color: var(--ink); }
.sectionBody { margin-top: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Agent Inspector Security Analysis</h1>
  <div class="actions">
    <button class="primary" data-full-command="scanFolder">Scan Folder</button>
    <button class="primary" data-full-command="scanFile">Scan File</button>
    <button data-full-command="configureExclusions">Exclude File/Folder</button>
    <button data-full-command="configureLocalLlm">LLM Settings</button>
    <button class="primary" data-full-command="explainWithLocalLlm">Explain Results</button>
    <button data-full-command="manageRules">Manage Rules</button>
    <button data-full-command="scanExtensions">Rescan Extensions</button>
    <button data-full-command="openOutboundLog">Outbound Data Log</button>
    <button data-full-command="openCurrentRules">Current Rules</button>
  </div>
  <div class="grid">
    <div class="card"><div class="label">Privacy Mode</div><div class="value">${policy.privacyMode ? "Enabled" : "Disabled"}</div></div>
    <div class="card"><div class="label">Scope Locks</div><div class="value">${policy.scopeLocks.length > 0 ? String(policy.scopeLocks.length) : "All workspace paths"}</div></div>
    <div class="card"><div class="label">High-Risk Extensions</div><div class="value ${highRiskCount > 0 ? "warn" : ""}">${highRiskCount}</div></div>
    <div class="card"><div class="label">Blocked Outbound Calls</div><div class="value ${blockedCount > 0 ? "warn" : ""}">${blockedCount}</div></div>
    <div class="card"><div class="label">Project Scan Risk</div><div class="value ${project && project.riskScore >= 60 ? "warn" : ""}">${project ? project.riskScore : "Not scanned"}</div></div>
    <div class="card"><div class="label">Project Exclusions</div><div class="value">${exclusions.length}</div></div>
    <div class="card"><div class="label">Custom Rules</div><div class="value">${policy.customSecurityRules.length}</div></div>
    <div class="card"><div class="label">Allowlist Domains</div><div class="value">${policy.domainAllowlist.length}</div></div>
    <div class="card"><div class="label">Denylist Domains</div><div class="value">${policy.domainDenylist.length}</div></div>
  </div>

  <details class="card" open>
    <summary class="sectionSummary">Human-Readable Local LLM Analysis</summary>
    <div class="sectionBody">${insightBlock}</div>
  </details>

  <details class="card" open>
    <summary class="sectionSummary">Agent Permission Profile</summary>
    <div class="sectionBody">
      ${(agentProfile.permissions || []).map((p) => `<span class="chip">${escapeHtml(p)}</span>`).join("") || "-"}
      <div class="sub">Allowed folders: ${escapeHtml(agentProfile.folders)}</div>
    </div>
  </details>

  <details class="card" open>
    <summary class="sectionSummary">Project Permission and Access Analysis</summary>
    <div class="sectionBody">
      <div class="sub">Root: ${escapeHtml(project?.rootPath || "Not scanned")}</div>
      <div class="sub">Scanned files: ${project?.scannedFiles ?? 0}</div>
      <div class="sub">Detected system permissions: ${escapeHtml(project?.systemPermissions.join(", ") || "-")}</div>
      <div class="sub">File/folder access signals: ${escapeHtml(project?.fileAccessSignals.join(", ") || "-")}</div>
      <div class="sub">Outbound domains in code: ${escapeHtml(project?.outboundDomains.join(", ") || "-")}</div>
      <table>
        <thead><tr><th>Severity</th><th>Category</th><th>File</th><th>Detail</th><th>Code</th></tr></thead>
        <tbody>${projectFindingsRows || '<tr><td colspan="5">No project findings yet. Run "Scan Folder" or "Scan File".</td></tr>'}</tbody>
      </table>
    </div>
  </details>

  <details class="card">
    <summary class="sectionSummary">Extension Permission and Access Analysis</summary>
    <div class="sectionBody">
      <table>
        <thead><tr><th>Extension</th><th>Risk</th><th>System Permissions</th><th>File Access Signals</th><th>Message Signals</th><th>Custom Rule Hits</th><th>Destinations</th></tr></thead>
        <tbody>${riskRows || '<tr><td colspan="7">No extension scan results yet.</td></tr>'}</tbody>
      </table>
    </div>
  </details>

  <details class="card">
    <summary class="sectionSummary">Outbound AI Activity</summary>
    <div class="sectionBody">
      <table>
        <thead><tr><th>Time</th><th>Provider</th><th>Endpoint</th><th>Action</th><th>Reason</th></tr></thead>
        <tbody>${eventRows || '<tr><td colspan="5">No outbound events recorded.</td></tr>'}</tbody>
      </table>
    </div>
  </details>

  <details class="card">
    <summary class="sectionSummary">Message Audit (API + Extensions)</summary>
    <div class="sectionBody">
      <table>
        <thead><tr><th>Time</th><th>Source Type</th><th>Source</th><th>Destination</th><th>Status</th><th>Summary</th><th>Detail</th></tr></thead>
        <tbody>${messageRows || '<tr><td colspan="7">No message audit entries yet.</td></tr>'}</tbody>
      </table>
    </div>
  </details>
</div>
<div id="threatOverlay" class="overlay">
  <div class="modal">
    <h3>Threat Detail</h3>
    <div id="threatMeta" class="row"></div>
    <div id="threatDetail" class="row"></div>
    <pre id="threatCode">No code segment available.</pre>
    <button id="threatClose">Close</button>
  </div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const findings = ${findingsJson};
  document.querySelectorAll('[data-full-command]').forEach((button) => {
    button.addEventListener('click', () => {
      vscode.postMessage({ command: button.getAttribute('data-full-command') });
    });
  });
  document.querySelectorAll('[data-threat-index]').forEach((button) => {
    button.addEventListener('click', () => openThreat(Number(button.getAttribute('data-threat-index'))));
  });
  document.getElementById('threatOverlay').addEventListener('click', (event) => {
    if (event.target.id === 'threatOverlay') {
      closeThreat();
    }
  });
  document.getElementById('threatClose').addEventListener('click', closeThreat);
  function openThreat(index) {
    const finding = findings[index];
    if (!finding) return;
    document.getElementById('threatMeta').textContent =
      'Severity: ' + finding.severity + ' | Category: ' + finding.category + ' | File: ' + finding.filePath + (finding.lineNumber ? (' | Line: ' + finding.lineNumber) : '');
    document.getElementById('threatDetail').textContent = 'Why flagged: ' + finding.detail;
    document.getElementById('threatCode').textContent = finding.snippet || 'No code segment available for this finding.';
    document.getElementById('threatOverlay').classList.add('open');
  }
  function closeThreat() {
    document.getElementById('threatOverlay').classList.remove('open');
  }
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
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeScriptJson(input: unknown): string {
  return JSON.stringify(input).replace(/</g, "\\u003c");
}

function createNonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

function renderLocalLlmSetup(
  endpoint: string,
  model: string,
  surface: "sidebar" | "dashboard" | "tab",
  analyzing: boolean
): string {
  const compact = surface === "sidebar";
  const heading = compact ? "" : '<div class="pill-label">Local LLM explanation is ready to configure</div>';
  const configureButton = surface === "tab"
    ? `<button type="button" data-command="aiTrustLayer.configureLocalLlm"${analyzing ? " disabled" : ""}>Select Server/Model</button>`
    : surface === "sidebar"
      ? `<button type="button" data-sidebar-command="configureLocalLlm"${analyzing ? " disabled" : ""}>Select Server/Model</button>`
      : `<button type="button" data-full-command="configureLocalLlm"${analyzing ? " disabled" : ""}>Select Server/Model</button>`;
  const generateButton = surface === "tab"
    ? `<button type="button" style="--accent: #0f766e" data-command="aiTrustLayer.explainWithLocalLlm"${analyzing ? " disabled" : ""}>${analyzing ? "Analyzing..." : "Generate and Reload"}</button>`
    : surface === "sidebar"
      ? `<button type="button" class="primary" data-sidebar-command="explainWithLocalLlm"${analyzing ? " disabled" : ""}>${analyzing ? "Analyzing..." : "Generate and Reload"}</button>`
      : `<button type="button" class="primary" data-full-command="explainWithLocalLlm"${analyzing ? " disabled" : ""}>${analyzing ? "Analyzing..." : "Generate and Reload"}</button>`;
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
    defaultUri: vscode.Uri.file(defaultFileName)
  });

  if (!target) {
    return;
  }

  const content = JSON.stringify(rules, null, 2);
  await vscode.workspace.fs.writeFile(target, Buffer.from(content, "utf8"));
  vscode.window.showInformationMessage(`Exported ${rules.length} custom rules to ${target.fsPath}`);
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

  const incoming = parsed.filter(isCustomRule);
  if (incoming.length === 0) {
    vscode.window.showErrorMessage("Import failed: no valid rules found.");
    return;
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
    "- `pattern`: string (regular expression source, without surrounding `/.../`)",
    "- `severity`: one of `high`, `medium`, `low`",
    "- `category`: string",
    "- `target`: one of `project`, `extension`, `both`",
    "",
    "## Single Rule Example",
    "",
    "```json",
    "{",
    '  "name": "Detect Hardcoded Password",',
    '  "pattern": "password\\\\s*[:=]\\\\s*[\\\\"\\\'][^\\\\"\\\']+[\\\\"\\\']"',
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
    '    "pattern": "password\\\\s*[:=]\\\\s*[\\\\"\\\'][^\\\\"\\\']+[\\\\"\\\']"',
    '    "severity": "high",',
    '    "category": "Secrets",',
    '    "target": "both"',
    "  },",
    "  {",
    '    "name": "Dangerous Eval",',
    '    "pattern": "\\\\beval\\\\s*\\\\("',
    '    "severity": "medium",',
    '    "category": "Code Execution",',
    '    "target": "project"',
    "  }",
    "]",
    "```"
  ].join("\\n");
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
        <button type="button" style="--accent: #0f766e" data-command="aiTrustLayer.analyzeExtensions">Rescan Extensions</button>
        <button type="button" style="--accent: #65d6ad" data-command="aiTrustLayer.scanProjectFolder">Scan Folder</button>
        <button type="button" style="--accent: #7aa8ff" data-command="aiTrustLayer.scanProjectFile">Scan File</button>
        <button type="button" style="--accent: #ff9f6e" data-command="aiTrustLayer.runSafeAgent">Run Safe Agent</button>
        <button type="button" style="--accent: #ee6b6e" data-command="aiTrustLayer.rollbackLastEdit">Roll Back</button>
        <button type="button" data-command="aiTrustLayer.configureScope">Set Scope</button>
        <button type="button" data-command="aiTrustLayer.configureProjectExclusions">Set Exclusions</button>
        <button type="button" data-command="aiTrustLayer.configureLocalLlm">LLM Settings</button>
        <button type="button" style="--accent: #0f766e" data-command="aiTrustLayer.explainWithLocalLlm">Explain Results</button>
        <button type="button" data-command="aiTrustLayer.manageCustomRules">Manage Rules</button>
        <button type="button" data-command="aiTrustLayer.openOutboundDataLog">Outbound Log</button>
        <button type="button" data-command="aiTrustLayer.openCurrentRules">Current Rules</button>
      </div>

      <section class="summary trust-summary">
        <div class="metric" style="--metric-accent: #0f766e">
          <div class="metric-label">Privacy mode</div>
          <div class="metric-value">${policy.privacyMode ? "On" : "Off"}</div>
        </div>
        <div class="metric" style="--metric-accent: #ee6b6e">
          <div class="metric-label">High-risk extensions</div>
          <div class="metric-value">${highRiskCount}</div>
        </div>
        <div class="metric" style="--metric-accent: #ff9f6e">
          <div class="metric-label">Blocked calls</div>
          <div class="metric-value">${blockedCount}</div>
        </div>
        <div class="metric" style="--metric-accent: #7aa8ff">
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
