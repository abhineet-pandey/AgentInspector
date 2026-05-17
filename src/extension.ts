import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { getLlmInsight, saveLlmInsight } from './audit';
import { generateLocalInsightFromPayload } from './llmAnalyzer';
import { activateTrustLayer, deactivateTrustLayer, renderTrustLayerTab } from './trustLayer';
import { getPolicy } from './policy';
import { LlmInsight } from './types';

const execAsync = promisify(exec);

type AgentSource = 'terminal' | 'manual' | 'editor' | 'profile' | 'usage-file' | 'extension' | 'status-api';

interface AgentProfile {
  id: string;
  name: string;
  modelHint: string;
  contextWindow: number;
  keywords: string[];
  extensionKeywords: string[];
  accent: string;
  explanation: string;
}

interface AgentSnapshot {
  id: string;
  name: string;
  source: AgentSource;
  modelHint: string;
  accent: string;
  isActive: boolean;
  isInstalled: boolean;
  installedExtensions: string[];
  explanation: string;
  usedTokens: number;
  observedTokens: number;
  messageTokens: number;
  creditsUsed: number;
  remainingTokens: number;
  contextWindow: number;
  percentUsed: number;
  contextPressureTokens: number;
  contextUsedPercent: number;
  quotaRemainingPercentage?: number;
  quotaUsedPercentage?: number;
  quotaResetAt?: string;
  rateLimitLabel?: string;
  rateLimitUsedPercent?: number;
  rateLimitResetAt?: number;
  resetAt?: number;
  permissions: PermissionSnapshot;
  access: ModelAccessTelemetry;
  messages: MessageRecord[];
  models: ModelBreakdown[];
  diagnostics: SourceDiagnostic[];
  details: AgentDetail[];
  lastUpdated: string;
}

interface UsageFileConfig {
  agentId: string;
  filePath: string;
  format?: 'auto' | 'json' | 'jsonl' | 'text';
}

interface ConfiguredModel {
  agentId: string;
  name: string;
  contextWindow?: number;
}

interface ExtensionSignal {
  agentId: string;
  extensionId: string;
  displayName: string;
}

interface UsageFileSignal {
  agentId: string;
  filePath: string;
  tokens: number;
  promptTokens: number;
  responseTokens: number;
  creditsUsed: number;
  messages: MessageRecord[];
  note: string;
  readAt: number;
  contextWindow?: number;
  contextTokens?: number;
  rateLimits?: RateLimitSnapshot[];
}

interface RateLimitSnapshot {
  label: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
  observedAt?: number;
}

interface ProviderResetClock {
  label: string;
  resetAt: number;
  usedPercent?: number;
}

interface AntigravityStatusSignal {
  agentId: string;
  modelId: string;
  label: string;
  remainingPercentage: number;
  resetAt?: string;
  promptCredits?: CreditPool;
  flowCredits?: CreditPool;
  userEmail?: string;
  userTier?: string;
  readAt: number;
}

interface CreditPool {
  available: number;
  monthly: number;
}

interface AntigravityServerInfo {
  port: number;
  csrfToken: string;
  protocol: 'https' | 'http';
}

interface AntigravityUserStatusResponse {
  userStatus?: {
    name?: string;
    email?: string;
    userTier?: {
      name?: string;
      id?: string;
    };
    planStatus?: {
      availablePromptCredits?: number;
      availableFlowCredits?: number;
      planInfo?: {
        monthlyPromptCredits?: number;
        monthlyFlowCredits?: number;
        planName?: string;
        teamsTier?: string;
      };
    };
    cascadeModelConfigData?: {
      clientModelConfigs?: Array<{
        label?: string;
        modelOrAlias?: {
          model?: string;
        };
        quotaInfo?: {
          remainingFraction?: number;
          resetTime?: string;
        };
      }>;
    };
  };
}

interface SourceDiagnostic {
  label: string;
  status: 'exact' | 'available' | 'missing';
  note: string;
}

interface AgentDetail {
  label: string;
  tokens: number;
  note: string;
}

interface MessageRecord {
  id: string;
  agentId: string;
  promptTokens: number;
  responseTokens: number;
  totalTokens: number;
  creditsUsed: number;
  note: string;
  content?: string;
  userQuestion?: string;
  agentThinking?: string;
  agentResponse?: string;
  modelName?: string;
  tokensKnown: boolean;
  createdAt: number;
}

interface ModelBreakdown {
  name: string;
  tokens: number;
  promptTokens: number;
  responseTokens: number;
  creditsUsed: number;
  contextWindow: number;
  percentUsed: number;
  messages: number;
  unknownTokenMessages: number;
  quotaRemainingPercentage?: number;
  quotaResetAt?: string;
  recentMessages: MessageRecord[];
  source: string;
  access: ModelAccessTelemetry;
}

interface PermissionSnapshot {
  workspaceRead: boolean;
  documentTextRead: boolean;
  terminalNamesRead: boolean;
  networkAccess: boolean;
  persistentStorage: boolean;
  privateProviderTelemetry: boolean;
}

interface VisibleFileAccess {
  label: string;
  filePath: string;
  tokens: number;
  visible: boolean;
  scheme: string;
}

interface ModelAccessTelemetry {
  folders: string[];
  files: VisibleFileAccess[];
  visibilityMode: 'open-documents' | 'disabled';
  note: string;
}

type PrivacyRisk = 'safe' | 'sensitive' | 'danger';
type ExposureStatus = 'local-only' | 'provider-cloud-possible' | 'provider-cloud-confirmed' | 'not-observable';

interface PrivacyFinding {
  label: string;
  definition: string;
  source: string;
  evidence: string;
  exposure: ExposureStatus;
  risk: PrivacyRisk;
}

interface UrgentPrecheckItem {
  label: string;
  source: string;
  evidence: string;
  action: string;
  filePath?: string;
  lineNumber?: number;
  snippet?: string;
}

const manualSessions = new Map<string, { name: string; createdAt: number }>();
const resetMarkers = new Map<string, number>();
const messageRecords: MessageRecord[] = [];
let lastAntigravityStatusSignals: AntigravityStatusSignal[] = [];
let lastAntigravityStatusDiagnostic: SourceDiagnostic | undefined;

const AGENT_PROFILES: AgentProfile[] = [
  {
    id: 'claude',
    name: 'Claude',
    modelHint: 'Claude agent / Claude Code',
    contextWindow: 200000,
    keywords: ['claude', 'anthropic'],
    extensionKeywords: ['claude', 'anthropic'],
    accent: '#ff9f6e',
    explanation: 'Tracks Claude-like terminal or manual sessions, then estimates visible workspace context against a 200k token window.'
  },
  {
    id: 'codex',
    name: 'Codex',
    modelHint: 'OpenAI Codex / ChatGPT agent',
    contextWindow: 128000,
    keywords: ['codex', 'openai', 'chatgpt', 'gpt-5'],
    extensionKeywords: ['codex', 'openai.chatgpt', 'chatgpt', 'openai'],
    accent: '#65d6ad',
    explanation: 'Tracks Codex/OpenAI agent sessions and estimates consumed context from open editor documents plus session activity.'
  },
  {
    id: 'gemini',
    name: 'Gemini',
    modelHint: 'Gemini CLI / coding agent',
    contextWindow: 1000000,
    keywords: ['gemini', 'google'],
    extensionKeywords: ['gemini', 'google', 'cloudcode', 'cloud code'],
    accent: '#7aa8ff',
    explanation: 'Tracks Gemini-like sessions with a large-context profile so long files show a more realistic remaining budget.'
  },
  {
    id: 'gpt-oss',
    name: 'GPT-OSS',
    modelHint: 'Local/open model agent',
    contextWindow: 128000,
    keywords: ['gpt-oss', 'gpt oss', 'oss', 'llama', 'qwen', 'mistral'],
    extensionKeywords: ['gpt-oss', 'gpt oss', 'llama', 'qwen', 'mistral'],
    accent: '#c084fc',
    explanation: 'Tracks local or open-weight agent terminals and uses the configured token estimator for consumed context.'
  },
  {
    id: 'ollama',
    name: 'Ollama',
    modelHint: 'Ollama local LLM server',
    contextWindow: 128000,
    keywords: ['ollama', 'llama', 'qwen', 'mistral', 'codellama', 'deepseek-coder'],
    extensionKeywords: ['ollama', 'llama', 'qwen', 'mistral', 'codellama', 'deepseek-coder'],
    accent: '#34d399',
    explanation: 'Shows the configured local Ollama model and any matching local model terminal or extension signal.'
  },
  {
    id: 'openclaw',
    name: 'OpenClaw / OpenCode',
    modelHint: 'Local coding agent',
    contextWindow: 128000,
    keywords: ['openclaw', 'open claw', 'opencode', 'open code', 'goose', 'continue', 'tabby'],
    extensionKeywords: ['openclaw', 'open claw', 'opencode', 'open code', 'goose', 'continue', 'tabby'],
    accent: '#22d3ee',
    explanation: 'Tracks OpenClaw/OpenCode-style local coding agents and similar local-first coding assistants when detected.'
  },
  {
    id: 'copilot',
    name: 'Copilot',
    modelHint: 'GitHub Copilot chat/agent',
    contextWindow: 128000,
    keywords: ['copilot', 'github copilot'],
    extensionKeywords: ['copilot', 'github.copilot'],
    accent: '#8bd450',
    explanation: 'Shows Copilot-related sessions when detectable. Copilot private usage is not exposed, so values are editor-context estimates.'
  },
  {
    id: 'cursor',
    name: 'Cursor',
    modelHint: 'Cursor-style coding agent',
    contextWindow: 128000,
    keywords: ['cursor'],
    extensionKeywords: ['cursor'],
    accent: '#4dd0e1',
    explanation: 'Tracks Cursor-named sessions in compatible editors and explains consumption from the files currently in editor memory.'
  },
  {
    id: 'aider',
    name: 'Aider',
    modelHint: 'Aider terminal agent',
    contextWindow: 128000,
    keywords: ['aider'],
    extensionKeywords: ['aider'],
    accent: '#ffd166',
    explanation: 'Tracks Aider terminal sessions and combines open-file context with a lightweight runtime estimate for manual sessions.'
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    modelHint: 'Antigravity or similar app',
    contextWindow: 128000,
    keywords: ['antigravity'],
    extensionKeywords: ['antigravity', 'google'],
    accent: '#f472b6',
    explanation: 'Tracks Antigravity-named sessions when present. If its extension does not expose token telemetry, usage remains estimated.'
  }
];

let statusBar: vscode.StatusBarItem;
let dashboard: vscode.WebviewPanel | undefined;
let refreshTimer: NodeJS.Timeout | undefined;
let refreshDebounce: NodeJS.Timeout | undefined;
let dashboardModalOpen = false;
let dashboardUserActiveUntil = 0;
let extensionContext: vscode.ExtensionContext;
let localVerdictAnalyzing = false;
let workspaceUrgentItems: UrgentPrecheckItem[] = [];
let workspaceUrgentScanKey = '';
let workspaceUrgentScanAt = 0;
let workspaceUrgentScanPromise: Promise<void> | undefined;

const WORKSPACE_URGENT_SCAN_TTL_MS = 300000;
const WORKSPACE_URGENT_MAX_FILES = 300;
const WORKSPACE_URGENT_MAX_BYTES = 256000;
const DASHBOARD_COMMANDS = new Set([
  'refresh',
  'recordMessage',
  'resetUsage',
  'agentInspector.analyzeLocalVerdict',
  'agentInspector.openUrgentLeak',
  'aiTrustLayer.configureLocalLlm',
  'aiTrustLayer.analyzeExtensions',
  'aiTrustLayer.scanProjectFolder',
  'aiTrustLayer.scanProjectFile',
  'aiTrustLayer.runSafeAgent',
  'aiTrustLayer.rollbackLastEdit',
  'aiTrustLayer.configureScope',
  'aiTrustLayer.configureProjectExclusions',
  'aiTrustLayer.explainWithLocalLlm',
  'aiTrustLayer.manageCustomRules',
  'aiTrustLayer.openOutboundDataLog',
  'aiTrustLayer.openCurrentRules'
]);

export function activate(context: vscode.ExtensionContext): void {
  extensionContext = context;
  activateTrustLayer(context);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
  statusBar.command = 'agentInspector.showDashboard';
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand('agentInspector.showDashboard', () => showDashboard(context)),
    vscode.commands.registerCommand('agentInspector.refresh', () => void refreshDashboard()),
    vscode.commands.registerCommand('agentInspector.startSession', () => startManualSession()),
    vscode.commands.registerCommand('agentInspector.stopSession', () => stopManualSession()),
    vscode.commands.registerCommand('agentInspector.recordMessage', () => recordMessageUsage()),
    vscode.commands.registerCommand('agentInspector.resetUsage', () => resetUsageCounters()),
    vscode.commands.registerCommand('agentInspector.analyzeLocalVerdict', () => analyzeLocalDashboardVerdict()),
    vscode.window.onDidChangeActiveTextEditor(() => scheduleRefresh()),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.scheme === 'file') {
        workspaceUrgentScanAt = 0;
      }
      scheduleRefresh();
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme === 'file') {
        workspaceUrgentScanAt = 0;
      }
      scheduleRefresh(0);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      workspaceUrgentItems = [];
      workspaceUrgentScanKey = '';
      workspaceUrgentScanAt = 0;
      scheduleRefresh(0);
    }),
    vscode.window.onDidOpenTerminal(() => scheduleRefresh()),
    vscode.window.onDidCloseTerminal(() => scheduleRefresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('agentInspector')) {
        configureAutoRefresh(context);
        scheduleRefresh(0);
      }
    })
  );

  configureAutoRefresh(context);
  if (vscode.workspace.getConfiguration('agentInspector').get<boolean>('openDashboardOnStartup', false)) {
    showDashboard(context);
  } else {
    scheduleRefresh(0);
  }
}

export function deactivate(): void {
  deactivateTrustLayer();

  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }

  if (refreshDebounce) {
    clearTimeout(refreshDebounce);
    refreshDebounce = undefined;
  }

  statusBar.dispose();
}

async function startManualSession(): Promise<void> {
  const name = await vscode.window.showInputBox({
    title: 'Start Agent Session',
    prompt: 'Name this agent session',
    value: `Agent ${manualSessions.size + 1}`,
    ignoreFocusOut: true
  });

  if (!name) {
    return;
  }

  const id = `manual:${Date.now()}:${name}`;
  manualSessions.set(id, { name, createdAt: Date.now() });
  vscode.window.showInformationMessage(`Agent Inspector started tracking "${name}".`);
  void refreshDashboard();
}

async function stopManualSession(): Promise<void> {
  if (manualSessions.size === 0) {
    vscode.window.showInformationMessage('Agent Inspector has no manual sessions to stop.');
    return;
  }

  const picks = [...manualSessions.entries()].map(([id, session]) => ({
    label: session.name,
    description: new Date(session.createdAt).toLocaleTimeString(),
    id
  }));

  const picked = await vscode.window.showQuickPick(picks, {
    title: 'Stop Agent Session',
    placeHolder: 'Choose the session to stop'
  });

  if (!picked) {
    return;
  }

  manualSessions.delete(picked.id);
  void refreshDashboard();
}

async function recordMessageUsage(): Promise<void> {
  const agent = await vscode.window.showQuickPick(
    AGENT_PROFILES.map((profile) => ({
      label: profile.name,
      description: profile.modelHint,
      id: profile.id
    })),
    {
      title: 'Record Message Tokens',
      placeHolder: 'Choose the agent this message belongs to'
    }
  );

  if (!agent) {
    return;
  }

  const promptText = await vscode.window.showInputBox({
    title: `Record ${agent.label} Message`,
    prompt: 'Prompt/input tokens used by this message',
    value: '0',
    validateInput: validateTokenInput,
    ignoreFocusOut: true
  });

  if (promptText === undefined) {
    return;
  }

  const responseText = await vscode.window.showInputBox({
    title: `Record ${agent.label} Message`,
    prompt: 'Response/output tokens used by this message',
    value: '0',
    validateInput: validateTokenInput,
    ignoreFocusOut: true
  });

  if (responseText === undefined) {
    return;
  }

  const note = await vscode.window.showInputBox({
    title: `Record ${agent.label} Message`,
    prompt: 'Optional note, like task name or message id',
    value: 'Manual message entry',
    ignoreFocusOut: true
  });

  const promptTokens = Number(promptText);
  const responseTokens = Number(responseText);
  const totalTokens = promptTokens + responseTokens;
  const creditsUsed = estimateCredits(totalTokens);

  messageRecords.unshift({
    id: `message:${Date.now()}:${agent.id}`,
    agentId: agent.id,
    promptTokens,
    responseTokens,
    totalTokens,
    creditsUsed,
    note: note || 'Manual message entry',
    tokensKnown: true,
    createdAt: Date.now()
  });

  vscode.window.showInformationMessage(`Recorded ${formatTokenCount(totalTokens)} tokens for ${agent.label}.`);
  void refreshDashboard();
}

async function resetUsageCounters(): Promise<void> {
  const options = [
    { label: 'All agents', id: 'all' },
    ...AGENT_PROFILES.map((profile) => ({ label: profile.name, id: profile.id }))
  ];

  const picked = await vscode.window.showQuickPick(options, {
    title: 'Reset Token Counters',
    placeHolder: 'Choose what to reset'
  });

  if (!picked) {
    return;
  }

  const resetAt = Date.now();

  if (picked.id === 'all') {
    for (const profile of AGENT_PROFILES) {
      resetMarkers.set(profile.id, resetAt);
    }
    messageRecords.splice(0, messageRecords.length);
  } else {
    resetMarkers.set(picked.id, resetAt);
    for (let index = messageRecords.length - 1; index >= 0; index -= 1) {
      if (messageRecords[index].agentId === picked.id) {
        messageRecords.splice(index, 1);
      }
    }
  }

  vscode.window.showInformationMessage(`Reset Agent Inspector counters for ${picked.label}.`);
  void refreshDashboard();
}

function validateTokenInput(value: string): string | undefined {
  const numericValue = Number(value);

  if (!Number.isInteger(numericValue) || numericValue < 0) {
    return 'Enter a non-negative whole number.';
  }

  return undefined;
}

function configureAutoRefresh(context: vscode.ExtensionContext): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }

  const config = vscode.workspace.getConfiguration('agentInspector');
  const seconds = config.get<number>('autoRefreshSeconds', 5);

  if (seconds <= 0) {
    return;
  }

  refreshTimer = setInterval(() => void refreshDashboard(), seconds * 1000);
  context.subscriptions.push({
    dispose: () => {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
    }
  });
}

function scheduleRefresh(delay = 250): void {
  if (refreshDebounce) {
    clearTimeout(refreshDebounce);
  }

  refreshDebounce = setTimeout(() => {
    refreshDebounce = undefined;
    void refreshDashboard();
  }, delay);
}

function showDashboard(context: vscode.ExtensionContext): void {
  if (dashboard) {
    dashboard.reveal(vscode.ViewColumn.One);
  } else {
    dashboard = vscode.window.createWebviewPanel(
      'agentInspector.dashboard',
      'Agent Inspector',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [context.extensionUri]
      }
    );

    dashboard.onDidDispose(() => {
      dashboard = undefined;
      dashboardModalOpen = false;
      dashboardUserActiveUntil = 0;
    });

    dashboard.webview.onDidReceiveMessage((message: { command?: string; filePath?: string; lineNumber?: number }) => {
      if (message.command && !DASHBOARD_COMMANDS.has(message.command) && !['modalOpen', 'modalClosed', 'userActive'].includes(message.command)) {
        return;
      }

      if (message.command === 'refresh') {
        dashboardModalOpen = false;
        dashboardUserActiveUntil = 0;
        void refreshDashboard(true);
      }

      if (message.command?.startsWith('aiTrustLayer.') && DASHBOARD_COMMANDS.has(message.command)) {
        void vscode.commands.executeCommand(message.command).then(() => refreshDashboard(true));
      }

      if (message.command === 'modalOpen') {
        dashboardModalOpen = true;
      }

      if (message.command === 'modalClosed') {
        dashboardModalOpen = false;
        dashboardUserActiveUntil = Date.now() + 12000;
      }

      if (message.command === 'userActive') {
        dashboardUserActiveUntil = Date.now() + 20000;
      }

      if (message.command === 'recordMessage') {
        void recordMessageUsage();
      }

      if (message.command === 'resetUsage') {
        void resetUsageCounters();
      }

      if (message.command === 'agentInspector.analyzeLocalVerdict') {
        void analyzeLocalDashboardVerdict();
      }

      if (message.command === 'agentInspector.openUrgentLeak') {
        void openUrgentLeakLocation(message.filePath, message.lineNumber);
      }
    });
  }

  void refreshDashboard(true);
}

async function openUrgentLeakLocation(filePath: string | undefined, lineNumber: number | undefined): Promise<void> {
  if (!filePath) {
    vscode.window.showWarningMessage('No file location is available for this urgent item.');
    return;
  }

  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const lineIndex = Math.max(0, (lineNumber || 1) - 1);
    const range = new vscode.Range(lineIndex, 0, lineIndex, 0);
    await vscode.window.showTextDocument(doc, {
      preview: false,
      selection: range
    });
  } catch (error) {
    vscode.window.showErrorMessage(`Unable to open leak location: ${(error as Error).message}`);
  }
}

async function analyzeLocalDashboardVerdict(): Promise<void> {
  if (localVerdictAnalyzing) {
    return;
  }
  localVerdictAnalyzing = true;
  void refreshDashboard(true);

  await refreshWorkspaceUrgentPrecheck(true);
  const snapshots = getAgentSnapshots();
  const urgentPrecheck = getUrgentPrecheckItems(snapshots);
  const payload = {
    urgentPrecheck: urgentPrecheck.map((item) => ({
      label: item.label,
      source: item.source,
      evidence: item.evidence,
      filePath: item.filePath,
      lineNumber: item.lineNumber,
      snippet: item.snippet,
      suggestedAction: item.action
    })),
    usage: snapshots.map((agent) => ({
      agent: agent.name,
      source: agent.source,
      active: agent.isActive,
      installed: agent.isInstalled,
      usedTokens: agent.usedTokens,
      contextPressureTokens: agent.contextPressureTokens,
      contextUsedPercent: agent.contextUsedPercent,
      remainingTokens: agent.remainingTokens,
      quotaRemainingPercentage: agent.quotaRemainingPercentage,
      rateLimitUsedPercent: agent.rateLimitUsedPercent,
      models: agent.models.slice(0, 12).map((model) => ({
        name: model.name,
        source: model.source,
        tokens: model.tokens,
        percentUsed: model.percentUsed,
        messages: model.messages,
        unknownTokenMessages: model.unknownTokenMessages
      })),
      diagnostics: agent.diagnostics.map((diagnostic) => ({
        label: diagnostic.label,
        status: diagnostic.status,
        note: diagnostic.note
      }))
    })),
    privacy: snapshots.map((agent) => ({
      agent: agent.name,
      permissions: agent.permissions,
      visibleFolders: agent.access.folders.slice(0, 12),
      visibleFiles: agent.access.files.slice(0, 20).map((file) => ({
        label: file.label,
        path: file.filePath,
        tokens: file.tokens,
        visible: file.visible
      })),
      recentMessages: agent.messages.slice(0, 12).map((message) => ({
        modelName: message.modelName,
        promptTokens: message.promptTokens,
        responseTokens: message.responseTokens,
        totalTokens: message.totalTokens,
        note: message.note,
        tokensKnown: message.tokensKnown
      }))
    }))
  };

  try {
    const insight = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Agent Inspector: asking local LLM for final verdict',
        cancellable: false
      },
      () =>
        generateLocalInsightFromPayload(contextOrThrow(), 'Agent Inspector Usage and Privacy Telemetry', payload, {
          projectFindings: urgentPrecheck.length,
          extensionRisks: snapshots.filter((agent) => agent.isInstalled).length,
          outboundEvents: snapshots.reduce((sum, agent) => sum + Number(agent.permissions.networkAccess), 0),
          messageAuditEntries: snapshots.reduce((sum, agent) => sum + agent.messages.length, 0)
        })
    );
    saveLlmInsight(contextOrThrow(), insight);
    vscode.window.showInformationMessage(`Local final verdict complete with ${insight.model}.`);
  } catch (error) {
    vscode.window.showErrorMessage(`Local final verdict failed: ${(error as Error).message}`);
  } finally {
    localVerdictAnalyzing = false;
    void refreshDashboard(true);
  }
}

function contextOrThrow(): vscode.ExtensionContext {
  if (!extensionContext) {
    throw new Error('Agent Inspector is not activated yet.');
  }
  return extensionContext;
}

async function refreshDashboard(forceWebview = false): Promise<void> {
  await refreshWorkspaceUrgentPrecheck(false);
  await refreshAntigravityStatusSignals();
  const snapshots = getAgentSnapshots();
  updateStatusBar(snapshots);
  const userIsReading = dashboardModalOpen || Date.now() < dashboardUserActiveUntil;

  if (dashboard && (forceWebview || !userIsReading)) {
    dashboard.webview.html = renderDashboard(snapshots, renderTrustLayerTab(extensionContext));
  }
}

function updateStatusBar(snapshots: AgentSnapshot[]): void {
  const activeSnapshots = snapshots.filter((agent) => agent.isActive);

  if (activeSnapshots.length === 0) {
    statusBar.hide();
    return;
  }

  const totalUsed = activeSnapshots.reduce((sum, agent) => sum + agent.contextPressureTokens, 0);
  const totalRemaining = activeSnapshots.reduce((sum, agent) => sum + agent.remainingTokens, 0);
  const remainingPercent = Math.round((totalRemaining / Math.max(1, totalUsed + totalRemaining)) * 100);
  statusBar.text = `$(circle-filled) Agent Inspector ${remainingPercent}%`;
  statusBar.color = contextReserveColor(remainingPercent);
  statusBar.tooltip = [
    `Agent Inspector: ${remainingPercent}% context left`,
    ...activeSnapshots.map((agent) => {
      const context = `${agent.name}: ${agent.contextUsedPercent}% context used, ${formatTokenCount(agent.remainingTokens)} left`;
      const rate = agent.rateLimitUsedPercent !== undefined
        ? `${Math.round(agent.rateLimitUsedPercent)}% ${agent.rateLimitLabel || 'rate limit'} used${agent.rateLimitResetAt ? `, resets ${formatResetCountdown(agent.rateLimitResetAt)}` : ''}`
        : 'rate limit not exposed';
      const quota = agent.quotaRemainingPercentage !== undefined
        ? `${Math.round(agent.quotaRemainingPercentage)}% quota left${agent.quotaResetAt ? `, quota reset ${formatResetTime(agent.quotaResetAt)}` : ''}`
        : 'quota not exposed';
      return `${context}; ${rate}; ${quota}`;
    })
  ].join('\n');
  statusBar.show();
}

function contextReserveColor(remainingPercent: number): string {
  if (remainingPercent >= 50) {
    return '#55c48b';
  }

  if (remainingPercent >= 20) {
    return '#e4b64b';
  }

  return '#ee6b6e';
}

function getAgentSnapshots(): AgentSnapshot[] {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const policy = getPolicy(extensionContext);
  const includeOpenDocuments = config.get<boolean>('includeOpenDocuments', true);
  const showUninstalledAgents = config.get<boolean>('showUninstalledAgents', false);
  const showWorkspaceEstimateForInstalledAgents = config.get<boolean>('showWorkspaceEstimateForInstalledAgents', true);

  const details = includeOpenDocuments ? getOpenDocumentDetails() : [];
  const accessTelemetry = getModelAccessTelemetry(includeOpenDocuments);
  const sharedTokens = details.reduce((sum, detail) => sum + detail.tokens, 0);
  const terminalAgents = getTerminalAgents();
  const manualAgents = getManualAgents();
  const usageFileSignals = getUsageFileSignals();
  const extensionSignals = getExtensionSignals();
  const statusSignals = lastAntigravityStatusSignals;
  const hasAntigravityHost = extensionSignals.some((signal) => signal.agentId === 'antigravity');
  const permissions = getPermissionSnapshot(includeOpenDocuments, usageFileSignals.length > 0, statusSignals.length > 0);

  return AGENT_PROFILES.flatMap((profile) => {
    const matchedTerminals = terminalAgents.filter((agent) => profileMatches(profile, agent.name));
    const matchedManual = manualAgents.filter((agent) => profileMatches(profile, agent.name));
    const matchedUsageFiles = usageFileSignals.filter((signal) => signal.agentId === profile.id);
    const matchedExtensions = extensionSignals.filter((signal) => signal.agentId === profile.id);
    const matchedStatusSignals = statusSignals.filter((signal) => signal.agentId === profile.id);
    const hasUsageFile = matchedUsageFiles.length > 0;
    const hasStatusApi = matchedStatusSignals.length > 0;
    const isInstalled = matchedExtensions.length > 0;
    const configuredAntigravityModels = getConfiguredModels(profile);
    const hasAntigravityModels = hasAntigravityHost && configuredAntigravityModels.length > 0;
    const hasConfiguredOllamaModel = profile.id === 'ollama' && policy.localLlm.model.trim().length > 0;
    const hasProviderSignal = matchedTerminals.length > 0 || matchedManual.length > 0 || hasUsageFile || hasStatusApi;
    const shouldShow = showUninstalledAgents || isInstalled || hasProviderSignal || hasAntigravityModels || hasConfiguredOllamaModel;

    if (!shouldShow) {
      return [];
    }

    const hasWorkspaceEstimate = showWorkspaceEstimateForInstalledAgents && (isInstalled || hasProviderSignal || hasAntigravityModels) && sharedTokens > 0;
    const source: AgentSource = matchedTerminals.length > 0 ? 'terminal' : matchedManual.length > 0 ? 'manual' : hasStatusApi ? 'status-api' : hasUsageFile ? 'usage-file' : isInstalled ? 'extension' : hasWorkspaceEstimate ? 'editor' : 'profile';
    const sessionTokens = matchedManual.reduce((sum, agent) => sum + estimateManualSessionTokens(agent.id), 0);
    const resetAt = resetMarkers.get(profile.id);
    const manualMessages = getMessageRecords(profile.id, resetAt);
    const usageMessages = getUsageFileMessages(matchedUsageFiles, resetAt);
    const messages = [...manualMessages, ...usageMessages].sort((a, b) => b.createdAt - a.createdAt);
    const models = getModelBreakdown(profile, messages, configuredAntigravityModels, matchedStatusSignals, accessTelemetry);
    const manualMessageTokens = manualMessages.reduce((sum, message) => sum + message.totalTokens, 0);
    const messageTokens = messages.reduce((sum, message) => sum + message.totalTokens, 0);
    const fileTokens = matchedUsageFiles.reduce((sum, signal) => sum + signal.tokens, 0);
    const fileCredits = matchedUsageFiles.reduce((sum, signal) => sum + signal.creditsUsed, 0);
    const statusCreditsUsed = getStatusCreditsUsed(matchedStatusSignals);
    const creditsUsed = manualMessages.reduce((sum, message) => sum + message.creditsUsed, 0) + fileCredits + statusCreditsUsed;
    const statusQuota = summarizeStatusQuota(matchedStatusSignals);
    const rateLimit = getRateLimitClock(matchedUsageFiles, statusQuota);
    const hasExactTokenSource = fileTokens > 0 || manualMessageTokens > 0;
    const workspaceEstimateTokens = hasWorkspaceEstimate && !hasExactTokenSource ? sharedTokens : 0;
    const usageContextTokens = matchedUsageFiles.reduce((largest, signal) => Math.max(largest, signal.contextTokens || 0), 0);
    const observedTokens = (usageContextTokens || workspaceEstimateTokens) + sessionTokens;
    const usageContextWindow = matchedUsageFiles.reduce((largest, signal) => Math.max(largest, signal.contextWindow || 0), 0);
    const contextWindow = usageContextWindow || profile.contextWindow;
    const usedTokens = observedTokens + fileTokens + manualMessageTokens;
    const contextPressureTokens = usageContextTokens || usedTokens;
    const remainingTokens = Math.max(0, contextWindow - contextPressureTokens);
    const contextUsedPercent = contextWindow === 0 ? 0 : Math.min(100, Math.round((contextPressureTokens / contextWindow) * 100));
    const percentUsed = contextUsedPercent;
    const isActive = hasProviderSignal || messageTokens > 0 || hasWorkspaceEstimate || hasConfiguredOllamaModel;

    return [{
      id: profile.id,
      name: profile.name,
      source,
      modelHint: profile.modelHint,
      accent: profile.accent,
      isActive,
      isInstalled,
      installedExtensions: matchedExtensions.map((extension) => `${extension.displayName} (${extension.extensionId})`),
      explanation: profile.explanation,
      usedTokens,
      observedTokens,
      messageTokens,
      creditsUsed,
      remainingTokens,
      contextWindow,
      percentUsed,
      contextPressureTokens,
      contextUsedPercent,
      quotaRemainingPercentage: statusQuota?.remainingPercentage,
      quotaUsedPercentage: statusQuota?.usedPercentage,
      quotaResetAt: statusQuota?.resetAt,
      rateLimitLabel: rateLimit?.label,
      rateLimitUsedPercent: rateLimit?.usedPercent,
      rateLimitResetAt: rateLimit?.resetAt,
      resetAt,
      permissions,
      access: accessTelemetry,
      messages,
      models,
      diagnostics: getSourceDiagnostics(profile, matchedUsageFiles, matchedExtensions, models, matchedStatusSignals),
      details: getProfileDetails(details, matchedTerminals, matchedManual, matchedUsageFiles, matchedExtensions, matchedStatusSignals, messages, sessionTokens, isActive, hasProviderSignal || hasConfiguredOllamaModel),
      lastUpdated: new Date().toLocaleTimeString()
    }];
  }).sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.usedTokens - a.usedTokens || a.name.localeCompare(b.name));
}

function getTerminalAgents(): Array<Pick<AgentSnapshot, 'id' | 'name' | 'source'>> {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const keywords = config.get<string[]>('agentTerminalKeywords', []);
  const normalizedKeywords = keywords.map((keyword) => keyword.toLowerCase());

  return vscode.window.terminals
    .filter((terminal) => normalizedKeywords.some((keyword) => terminal.name.toLowerCase().includes(keyword)))
    .map((terminal) => ({
      id: `terminal:${terminal.name}`,
      name: terminal.name,
      source: 'terminal'
    }));
}

function getManualAgents(): Array<Pick<AgentSnapshot, 'id' | 'name' | 'source'>> {
  return [...manualSessions.entries()].map(([id, session]) => ({
    id,
    name: session.name,
    source: 'manual'
  }));
}

function profileMatches(profile: AgentProfile, value: string): boolean {
  const normalizedValue = value.toLowerCase();
  return profile.keywords.some((keyword) => normalizedValue.includes(keyword));
}

function extensionMatches(profile: AgentProfile, value: string): boolean {
  const normalizedValue = value.toLowerCase();
  return profile.extensionKeywords.some((keyword) => normalizedValue.includes(keyword));
}

function getExtensionSignals(): ExtensionSignal[] {
  const signals: ExtensionSignal[] = [];

  for (const extension of vscode.extensions.all) {
    const packageJson = extension.packageJSON as {
      name?: string;
      displayName?: string;
      publisher?: string;
      description?: string;
    };
    const displayName = packageJson.displayName || packageJson.name || extension.id;
    const haystack = [
      extension.id,
      packageJson.name || '',
      packageJson.displayName || '',
      packageJson.publisher || '',
      packageJson.description || ''
    ].join(' ');

    for (const profile of AGENT_PROFILES) {
      if (extensionMatches(profile, haystack)) {
        signals.push({
          agentId: profile.id,
          extensionId: extension.id,
          displayName
        });
      }
    }
  }

  return signals;
}

function getProfileDetails(
  documentDetails: AgentDetail[],
  terminals: Array<Pick<AgentSnapshot, 'id' | 'name' | 'source'>>,
  manualAgents: Array<Pick<AgentSnapshot, 'id' | 'name' | 'source'>>,
  usageFiles: UsageFileSignal[],
  extensions: ExtensionSignal[],
  statusSignals: AntigravityStatusSignal[],
  messages: MessageRecord[],
  sessionTokens: number,
  isActive: boolean,
  hasProviderSignal: boolean
): AgentDetail[] {
  const sourceDetails: AgentDetail[] = [
    ...terminals.map((terminal) => ({
      label: terminal.name,
      tokens: 0,
      note: 'Detected matching terminal session.'
    })),
    ...manualAgents.map((agent) => ({
      label: agent.name,
      tokens: 0,
      note: 'Manually tracked agent session.'
    })),
    ...usageFiles.map((signal) => ({
      label: signal.filePath,
      tokens: signal.tokens,
      note: `${signal.note}${signal.contextTokens ? ` Current context pressure: ${formatTokenCount(signal.contextTokens)}.` : ''}${formatRateLimits(signal.rateLimits)} Last read ${new Date(signal.readAt).toLocaleTimeString()}.`
    })),
    ...extensions.map((extension) => ({
      label: extension.displayName,
      tokens: 0,
      note: `Detected installed extension ${extension.extensionId}. This confirms presence, not private token telemetry.`
    })),
    ...statusSignals.map((signal) => ({
      label: signal.label,
      tokens: 0,
      note: `Antigravity local status API reports ${Math.round(signal.remainingPercentage)}% quota remaining${signal.resetAt ? `; resets ${formatResetTime(signal.resetAt)}` : ''}.`
    }))
  ];

  const statusCreditRows = getStatusCreditDetails(statusSignals);

  if (statusCreditRows.length > 0) {
    sourceDetails.push(...statusCreditRows);
  }

  if (isActive && !hasProviderSignal && documentDetails.length > 0) {
    sourceDetails.push({
      label: 'Workspace estimate mode',
      tokens: documentDetails.reduce((sum, detail) => sum + detail.tokens, 0),
      note: 'No provider token telemetry was found, so this card uses open editor context as the best available estimate.'
    });
  }

  if (sessionTokens > 0) {
    sourceDetails.push({
      label: 'Session runtime estimate',
      tokens: sessionTokens,
      note: 'Manual session age converted into a light activity estimate.'
    });
  }

  for (const message of messages.slice(0, 8)) {
    sourceDetails.push({
      label: message.note,
      tokens: message.totalTokens,
      note: `Manual message entry: ${formatTokenCount(message.promptTokens)} prompt + ${formatTokenCount(message.responseTokens)} response.`
    });
  }

  if (!isActive && messages.length === 0) {
    return [{
      label: 'No matching session detected',
      tokens: 0,
      note: 'Open a matching terminal or start a manual session to begin tracking this agent.'
    }];
  }

  return [...sourceDetails, ...documentDetails];
}

function getStatusCreditDetails(signals: AntigravityStatusSignal[]): AgentDetail[] {
  const signal = signals.find((candidate) => candidate.promptCredits || candidate.flowCredits);

  if (!signal) {
    return [];
  }

  const rows: AgentDetail[] = [];

  if (signal.promptCredits) {
    rows.push({
      label: 'Antigravity prompt credits',
      tokens: signal.promptCredits.monthly - signal.promptCredits.available,
      note: `${formatTokenCount(signal.promptCredits.available)} available of ${formatTokenCount(signal.promptCredits.monthly)} monthly prompt credits.`
    });
  }

  if (signal.flowCredits) {
    rows.push({
      label: 'Antigravity flow credits',
      tokens: signal.flowCredits.monthly - signal.flowCredits.available,
      note: `${formatTokenCount(signal.flowCredits.available)} available of ${formatTokenCount(signal.flowCredits.monthly)} monthly flow credits.`
    });
  }

  return rows;
}

function getRateLimitClock(
  usageFiles: UsageFileSignal[],
  statusQuota?: { remainingPercentage: number; usedPercentage: number; resetAt?: string }
): ProviderResetClock | undefined {
  const rateLimitReset = usageFiles
    .flatMap((signal) => signal.rateLimits || [])
    .filter((limit) => limit.usedPercent > 0 || limit.resetsAt)
    .sort((a, b) =>
      (b.observedAt || 0) - (a.observedAt || 0)
      || resetPriority(a.label) - resetPriority(b.label)
      || (b.resetsAt || 0) - (a.resetsAt || 0)
    )[0];

  if (rateLimitReset) {
    return {
      label: `${titleCase(rateLimitReset.label)} limit`,
      resetAt: rateLimitReset.resetsAt ? rateLimitReset.resetsAt * 1000 : 0,
      usedPercent: rateLimitReset.usedPercent
    };
  }

  const statusReset = statusQuota?.resetAt ? Date.parse(statusQuota.resetAt) : 0;

  if (Number.isFinite(statusReset) && statusReset > 0) {
    return {
      label: 'Model quota',
      resetAt: statusReset,
      usedPercent: statusQuota?.usedPercentage
    };
  }

  return undefined;
}

function resetPriority(label: string): number {
  return label.toLowerCase().includes('primary') ? 0 : 1;
}

function titleCase(value: string): string {
  return value.length === 0 ? value : `${value[0].toUpperCase()}${value.slice(1)}`;
}

function formatRateLimits(rateLimits?: RateLimitSnapshot[]): string {
  if (!rateLimits || rateLimits.length === 0) {
    return '';
  }

  const summary = rateLimits
    .filter((limit) => limit.usedPercent > 0 || limit.resetsAt)
    .map((limit) => {
      const reset = limit.resetsAt ? ` resets ${new Date(limit.resetsAt * 1000).toLocaleTimeString()}` : '';
      return `${limit.label}: ${Math.round(limit.usedPercent)}%${reset}`;
    })
    .join('; ');

  return summary ? ` Rate limits: ${summary}.` : '';
}

function summarizeStatusQuota(signals: AntigravityStatusSignal[]): { remainingPercentage: number; usedPercentage: number; resetAt?: string } | undefined {
  if (signals.length === 0) {
    return undefined;
  }

  const remainingPercentage = signals.reduce((sum, signal) => sum + signal.remainingPercentage, 0) / signals.length;
  const resetAt = signals
    .map((signal) => signal.resetAt)
    .filter((value): value is string => Boolean(value))
    .sort()[0];

  return {
    remainingPercentage,
    usedPercentage: 100 - remainingPercentage,
    resetAt
  };
}

function getStatusCreditsUsed(signals: AntigravityStatusSignal[]): number {
  const signal = signals.find((candidate) => candidate.promptCredits || candidate.flowCredits);

  if (!signal) {
    return 0;
  }

  const promptUsed = signal.promptCredits ? Math.max(0, signal.promptCredits.monthly - signal.promptCredits.available) : 0;
  const flowUsed = signal.flowCredits ? Math.max(0, signal.flowCredits.monthly - signal.flowCredits.available) : 0;
  return promptUsed + flowUsed;
}

function getMessageRecords(agentId: string, resetAt?: number): MessageRecord[] {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const trackMessageHistory = config.get<boolean>('trackMessageHistory', true);

  if (!trackMessageHistory) {
    return [];
  }

  return messageRecords.filter((message) => message.agentId === agentId && (!resetAt || message.createdAt >= resetAt));
}

function getUsageFileMessages(signals: UsageFileSignal[], resetAt?: number): MessageRecord[] {
  return dedupeMessages(signals.flatMap((signal) => signal.messages.filter((message) => !resetAt || message.createdAt >= resetAt)));
}

function dedupeMessages(messages: MessageRecord[]): MessageRecord[] {
  const seen = new Set<string>();
  const deduped: MessageRecord[] = [];

  for (const message of messages) {
    const key = [
      message.agentId,
      message.modelName || '',
      message.note,
      message.promptTokens,
      message.responseTokens,
      message.totalTokens,
      Math.floor(message.createdAt / 1000)
    ].join('|');

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    deduped.push(message);
  }

  return deduped;
}

function getConfiguredModels(profile: AgentProfile): ConfiguredModel[] {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const antigravityModels = config.get<ConfiguredModel[]>('antigravityModels', [])
    .filter((model) => model.agentId === profile.id && model.name);
  if (profile.id !== 'ollama') {
    return antigravityModels;
  }

  const policy = getPolicy(extensionContext);
  const ollamaModel = policy.localLlm.model.trim();
  if (!ollamaModel) {
    return antigravityModels;
  }

  return [
    {
      agentId: 'ollama',
      name: ollamaModel,
      contextWindow: profile.contextWindow
    },
    ...antigravityModels.filter((model) => model.name !== ollamaModel)
  ];
}

function getModelBreakdown(
  profile: AgentProfile,
  messages: MessageRecord[],
  configuredModels = getConfiguredModels(profile),
  statusSignals: AntigravityStatusSignal[] = [],
  access = getModelAccessTelemetry(vscode.workspace.getConfiguration('agentInspector').get<boolean>('includeOpenDocuments', true))
): ModelBreakdown[] {
  const byName = new Map<string, ModelBreakdown>();

  for (const signal of statusSignals) {
    byName.set(signal.label, {
      name: signal.label,
      tokens: 0,
      promptTokens: 0,
      responseTokens: 0,
      creditsUsed: 0,
      contextWindow: inferContextWindow(signal.label, profile.contextWindow),
      percentUsed: Math.round(100 - signal.remainingPercentage),
      messages: 0,
      unknownTokenMessages: 0,
      quotaRemainingPercentage: signal.remainingPercentage,
      quotaResetAt: signal.resetAt,
      recentMessages: [],
      source: 'Exact Antigravity quota from the local User Status API; token totals are not exposed.',
      access
    });
  }

  for (const model of configuredModels) {
    if (byName.has(model.name)) {
      continue;
    }

    byName.set(model.name, {
      name: model.name,
      tokens: 0,
      promptTokens: 0,
      responseTokens: 0,
      creditsUsed: 0,
      contextWindow: model.contextWindow || profile.contextWindow,
      percentUsed: 0,
      messages: 0,
      unknownTokenMessages: 0,
      recentMessages: [],
      source: profile.id === 'ollama'
        ? 'Configured local Ollama model; exact token telemetry was not found in accessible local metadata.'
        : 'Available in Antigravity; exact token telemetry was not found in accessible local metadata.',
      access
    });
  }

  for (const message of [...messages].sort((a, b) => b.createdAt - a.createdAt)) {
    const name = message.modelName || inferModelName(profile, message.note);
    const existing = byName.get(name) || {
      name,
      tokens: 0,
      promptTokens: 0,
      responseTokens: 0,
      creditsUsed: 0,
      contextWindow: inferContextWindow(name, profile.contextWindow),
      percentUsed: 0,
      messages: 0,
      unknownTokenMessages: 0,
      recentMessages: [],
      source: 'Usage log or manual message telemetry.',
      access
    };

    existing.tokens += message.totalTokens;
    existing.promptTokens += message.promptTokens;
    existing.responseTokens += message.responseTokens;
    existing.creditsUsed += message.creditsUsed;
    existing.messages += 1;
    existing.unknownTokenMessages += message.tokensKnown ? 0 : 1;
    existing.recentMessages = [message, ...existing.recentMessages]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);
    existing.percentUsed = existing.contextWindow === 0 ? 0 : Math.min(100, Math.round((existing.tokens / existing.contextWindow) * 100));
    existing.source = message.tokensKnown && message.modelName ? 'Exact model from usage log.' : existing.source;
    byName.set(name, existing);
  }

  return [...byName.values()].sort((a, b) => b.tokens - a.tokens || b.percentUsed - a.percentUsed || a.name.localeCompare(b.name));
}

function getSourceDiagnostics(
  profile: AgentProfile,
  usageFiles: UsageFileSignal[],
  extensions: ExtensionSignal[],
  models: ModelBreakdown[],
  statusSignals: AntigravityStatusSignal[] = []
): SourceDiagnostic[] {
  const diagnostics: SourceDiagnostic[] = [];

  if (lastAntigravityStatusDiagnostic && profile.id === 'antigravity') {
    diagnostics.push(lastAntigravityStatusDiagnostic);
  }

  if (statusSignals.length > 0) {
    diagnostics.push({
      label: 'Antigravity User Status API',
      status: 'exact',
      note: `${statusSignals.length} model quota row(s) read from the local Antigravity language server.`
    });
  }

  for (const extension of extensions) {
    diagnostics.push({
      label: extension.displayName,
      status: 'available',
      note: `IDE extension detected: ${extension.extensionId}.`
    });
  }

  for (const usageFile of usageFiles) {
    const unknownMessages = usageFile.messages.filter((message) => !message.tokensKnown).length;
    diagnostics.push({
      label: path.basename(usageFile.filePath),
      status: usageFile.tokens > 0 ? 'exact' : unknownMessages > 0 ? 'available' : 'missing',
      note: usageFile.tokens > 0
        ? `${formatTokenCount(usageFile.tokens)} exact tokens read from ${usageFile.filePath}.`
        : unknownMessages > 0
          ? `${unknownMessages} query event(s) found in ${usageFile.filePath}, but exact token metadata was not exposed.`
          : `Scanned ${usageFile.filePath}, but no token metadata was found.`
    });
  }

  const exactModels = models.filter((model) => model.tokens > 0);
  const configuredModels = models.filter((model) => model.tokens === 0);

  if (exactModels.length > 0) {
    diagnostics.push({
      label: 'Exact model telemetry',
      status: 'exact',
      note: `${exactModels.length} model row(s) include exact token metadata.`
    });
  }

  if (configuredModels.length > 0) {
    diagnostics.push({
      label: `${profile.name} configured models`,
      status: 'available',
      note: `${configuredModels.length} model row(s) are available/configured, but exact token metadata was not found.`
    });
  }

  if (diagnostics.length === 0) {
    diagnostics.push({
      label: profile.name,
      status: 'missing',
      note: 'No extension, usage log, or token metadata source was detected for this provider.'
    });
  }

  return diagnostics;
}

function inferModelName(profile: AgentProfile, value: string): string {
  const normalizedValue = value.toLowerCase();

  if (normalizedValue.includes('flash')) {
    return 'Gemini Flash';
  }

  if (normalizedValue.includes('sonnet')) {
    return 'Claude Sonnet';
  }

  if (normalizedValue.includes('opus')) {
    return 'Claude Opus';
  }

  if (normalizedValue.includes('gpt-oss')) {
    return 'GPT-OSS';
  }

  return profile.modelHint;
}

function inferContextWindow(modelName: string, fallback: number): number {
  const normalizedModel = modelName.toLowerCase();

  if (normalizedModel.includes('gemini')) {
    return 1000000;
  }

  if (normalizedModel.includes('claude')) {
    return 200000;
  }

  return fallback;
}

async function refreshAntigravityStatusSignals(): Promise<void> {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const enabled = config.get<boolean>('autoDiscoverAntigravityStatusApi', true);

  if (!enabled) {
    lastAntigravityStatusSignals = [];
    lastAntigravityStatusDiagnostic = undefined;
    return;
  }

  try {
    const server = await discoverAntigravityServer();

    if (!server) {
      lastAntigravityStatusSignals = [];
      lastAntigravityStatusDiagnostic = {
        label: 'Antigravity local status API',
        status: 'missing',
        note: 'No reachable Antigravity language server with a CSRF token was detected.'
      };
      return;
    }

    const apiPath = config.get<string>('antigravityStatusApiPath', '/exa.language_server_pb.LanguageServerService/GetUserStatus');
    const response = await requestAntigravityStatus(server, apiPath);
    lastAntigravityStatusSignals = parseAntigravityStatus(response);
    lastAntigravityStatusDiagnostic = {
      label: `Antigravity local status API :${server.port}`,
      status: lastAntigravityStatusSignals.length > 0 ? 'exact' : 'available',
      note: lastAntigravityStatusSignals.length > 0
        ? `Connected over ${server.protocol.toUpperCase()} and read ${lastAntigravityStatusSignals.length} model quota row(s).`
        : 'Connected, but the User Status response did not include model quota rows.'
    };
  } catch (error) {
    lastAntigravityStatusSignals = [];
    lastAntigravityStatusDiagnostic = {
      label: 'Antigravity local status API',
      status: 'missing',
      note: `Could not read User Status: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function discoverAntigravityServer(): Promise<AntigravityServerInfo | undefined> {
  const candidates = await findAntigravityProcessCandidates();

  for (const candidate of candidates) {
    const ports = await getListeningPortsForProcess(candidate.pid, candidate.extensionPort);

    for (const port of ports) {
      const server = await probeAntigravityPort(port, candidate.csrfToken);

      if (server) {
        return server;
      }
    }
  }

  return undefined;
}

async function findAntigravityProcessCandidates(): Promise<Array<{ pid: number; extensionPort: number; csrfToken: string }>> {
  if (process.platform === 'win32') {
    return findWindowsAntigravityProcessCandidates();
  }

  const processName = process.platform === 'darwin'
    ? `language_server_macos${process.arch === 'arm64' ? '_arm' : ''}`
    : `language_server_linux${process.arch === 'arm64' ? '_arm' : '_x64'}`;
  const { stdout } = await execAsync(`ps -A -ww -o pid,args | grep "${processName[0]}${processName.slice(1)}"`, { timeout: 8000 });
  return parseAntigravityProcessRows(stdout);
}

async function findWindowsAntigravityProcessCandidates(): Promise<Array<{ pid: number; extensionPort: number; csrfToken: string }>> {
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'csrf_token' -and $_.CommandLine -match 'extension_server_port' }",
    "if ($p) { @($p) | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress } else { '[]' }"
  ].join('; ');
  const { stdout } = await execAsync(`powershell -ExecutionPolicy Bypass -NoProfile -Command "${script}"`, { timeout: 10000 });

  try {
    const data = JSON.parse(stdout.trim()) as Array<{ ProcessId?: number; CommandLine?: string }> | { ProcessId?: number; CommandLine?: string };
    const rows = Array.isArray(data) ? data : [data];
    return rows.flatMap((row) => {
      const parsed = parseAntigravityProcessCommand(row.CommandLine || '', row.ProcessId || 0);
      return parsed ? [parsed] : [];
    });
  } catch {
    return [];
  }
}

function parseAntigravityProcessRows(stdout: string): Array<{ pid: number; extensionPort: number; csrfToken: string }> {
  return stdout
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);

      if (!match) {
        return [];
      }

      const parsed = parseAntigravityProcessCommand(match[2], Number(match[1]));
      return parsed ? [parsed] : [];
    });
}

function parseAntigravityProcessCommand(commandLine: string, pid: number): { pid: number; extensionPort: number; csrfToken: string } | undefined {
  if (!pid || !commandLine.includes('--csrf_token') || !commandLine.includes('--extension_server_port')) {
    return undefined;
  }

  if (!commandLine.includes('--app_data_dir') || !/app_data_dir\s+["']?antigravity/i.test(commandLine)) {
    return undefined;
  }

  const port = firstNumber(commandLine, [/--extension_server_port[=\s]+(\d+)/]);
  const csrfToken = firstString(commandLine, [/--csrf_token[=\s]+["']?([a-zA-Z0-9\-_.]+)/]);

  if (!csrfToken) {
    return undefined;
  }

  return {
    pid,
    extensionPort: port,
    csrfToken
  };
}

async function getListeningPortsForProcess(pid: number, extensionPort: number): Promise<number[]> {
  const ports = new Set<number>();

  if (extensionPort > 0) {
    ports.add(extensionPort);
  }

  const command = process.platform === 'win32'
    ? `netstat -ano | findstr "${pid}" | findstr "LISTENING"`
    : `lsof -nP -a -iTCP -sTCP:LISTEN -p ${pid}`;

  try {
    const { stdout } = await execAsync(command, { timeout: 5000 });
    const regex = /(?:TCP|UDP)\s+(?:\*|[\d.]+|\[[\da-f:]+\]):(\d+)\s+\(LISTEN\)|(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)\s+\S+\s+LISTENING/gi;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(stdout)) !== null) {
      const port = Number(match[1] || match[2]);

      if (Number.isInteger(port) && port > 0) {
        ports.add(port);
      }
    }
  } catch {
    // The command-line port is still worth probing even when lsof/netstat is unavailable.
  }

  return [...ports].sort((a, b) => a - b);
}

async function probeAntigravityPort(port: number, csrfToken: string): Promise<AntigravityServerInfo | undefined> {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const apiPath = config.get<string>('antigravityStatusApiPath', '/exa.language_server_pb.LanguageServerService/GetUserStatus');

  for (const protocol of ['https', 'http'] as const) {
    try {
      const response = await requestJson<unknown>(protocol, '127.0.0.1', port, apiPath, {
        metadata: {
          ideName: 'antigravity',
          extensionName: 'antigravity',
          locale: 'en'
        }
      }, csrfToken, 3500);

      if (response.statusCode === 200) {
        return { port, csrfToken, protocol };
      }
    } catch {
      // Try the next protocol/port.
    }
  }

  return undefined;
}

async function requestAntigravityStatus(server: AntigravityServerInfo, apiPath: string): Promise<AntigravityUserStatusResponse> {
  const response = await requestJson<AntigravityUserStatusResponse>(server.protocol, '127.0.0.1', server.port, apiPath, {
    metadata: {
      ideName: 'antigravity',
      extensionName: 'antigravity',
      locale: 'en'
    }
  }, server.csrfToken, 12000);

  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new Error(`Antigravity rejected the local CSRF token (${response.statusCode}).`);
  }

  if (response.statusCode !== 200) {
    throw new Error(`Antigravity local server returned HTTP ${response.statusCode}.`);
  }

  return response.data;
}

function requestJson<T>(
  protocol: 'https' | 'http',
  hostname: string,
  port: number,
  requestPath: string,
  body: unknown,
  csrfToken: string,
  timeout: number
): Promise<{ statusCode: number; data: T }> {
  return new Promise((resolve, reject) => {
    const requestBody = JSON.stringify(body);
    const requestModule = protocol === 'https' ? https : http;
    const req = requestModule.request({
      hostname,
      port,
      path: requestPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody),
        'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': csrfToken
      },
      timeout,
      agent: false,
      ...(protocol === 'https' ? { rejectUnauthorized: false } : {})
    }, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => {
        responseBody += chunk;
      });
      res.on('end', () => {
        try {
          resolve({
            statusCode: res.statusCode || 0,
            data: responseBody ? JSON.parse(responseBody) as T : {} as T
          });
        } catch {
          reject(new Error(`Invalid JSON response from Antigravity local server (${res.statusCode || 0}).`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Antigravity local server request timed out.'));
    });
    req.write(requestBody);
    req.end();
  });
}

function parseAntigravityStatus(response: AntigravityUserStatusResponse): AntigravityStatusSignal[] {
  const userStatus = response.userStatus;
  const rows = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
  const planStatus = userStatus?.planStatus;
  const promptCredits = creditPool(planStatus?.availablePromptCredits, planStatus?.planInfo?.monthlyPromptCredits);
  const flowCredits = creditPool(planStatus?.availableFlowCredits, planStatus?.planInfo?.monthlyFlowCredits);

  return rows
    .filter((row) => row.quotaInfo && row.label)
    .map((row) => {
      const label = row.label || row.modelOrAlias?.model || 'Antigravity model';
      return {
        agentId: inferAgentIdFromAntigravityModel(label, row.modelOrAlias?.model),
        modelId: row.modelOrAlias?.model || label,
        label,
        remainingPercentage: Math.max(0, Math.min(100, (row.quotaInfo?.remainingFraction || 0) * 100)),
        resetAt: row.quotaInfo?.resetTime,
        promptCredits,
        flowCredits,
        userEmail: userStatus?.email,
        userTier: userStatus?.userTier?.name || planStatus?.planInfo?.planName || planStatus?.planInfo?.teamsTier,
        readAt: Date.now()
      };
    });
}

function creditPool(available?: number, monthly?: number): CreditPool | undefined {
  if (available === undefined || monthly === undefined || monthly <= 0) {
    return undefined;
  }

  return { available, monthly };
}

function inferAgentIdFromAntigravityModel(label: string, modelId = ''): string {
  const value = `${label} ${modelId}`.toLowerCase();

  if (value.includes('claude')) {
    return 'claude';
  }

  if (value.includes('gpt')) {
    return 'gpt-oss';
  }

  if (value.includes('gemini') || value.includes('model_placeholder')) {
    return 'gemini';
  }

  return 'antigravity';
}

function getUsageFileSignals(): UsageFileSignal[] {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const usageFiles = config.get<UsageFileConfig[]>('usageFiles', []);
  const codexSessionFiles = config.get<boolean>('autoDiscoverCodexSessions', true) ? discoverCodexSessionFiles() : [];
  const antigravityLogFiles = config.get<boolean>('autoDiscoverAntigravityLogs', true) ? discoverAntigravityUsageFiles() : [];
  const discoveredUsageFiles = [
    ...antigravityLogFiles.filter((usageFile) => codexSessionFiles.length === 0 || usageFile.agentId !== 'codex'),
    ...codexSessionFiles
  ];
  const signals: UsageFileSignal[] = [];

  for (const usageFile of [...discoveredUsageFiles, ...usageFiles]) {
    const profile = AGENT_PROFILES.find((candidate) => candidate.id === usageFile.agentId);

    if (!profile || !usageFile.filePath) {
      continue;
    }

    const resolvedPath = resolveConfiguredPath(usageFile.filePath);
    const signal = readUsageFile(profile, resolvedPath, usageFile.format || 'auto');

    if (signal) {
      signals.push(signal);
    }
  }

  return signals;
}

function discoverCodexSessionFiles(): UsageFileConfig[] {
  const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');

  if (!fs.existsSync(sessionsRoot)) {
    return [];
  }

  return findFiles(sessionsRoot, 5, (candidate) => path.basename(candidate).startsWith('rollout-') && candidate.endsWith('.jsonl'))
    .map((filePath) => ({
      agentId: 'codex',
      filePath,
      format: 'jsonl' as const
    }));
}

function discoverAntigravityUsageFiles(): UsageFileConfig[] {
  const logsRoot = path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'logs');
  const configs: UsageFileConfig[] = [];

  if (!fs.existsSync(logsRoot)) {
    return configs;
  }

  for (const filePath of findFiles(logsRoot, 8, (candidate) => candidate.endsWith(path.join('openai.chatgpt', 'Codex.log')))) {
    configs.push({
      agentId: 'codex',
      filePath,
      format: 'text'
    });
  }

  const antigravityLogNames = new Set<string>();

  for (const filePath of findFiles(logsRoot, 8, (candidate) => candidate.endsWith(path.join('google.antigravity', 'Antigravity.log')) || path.basename(candidate) === 'cloudcode.log')) {
    if (antigravityLogNames.has(filePath)) {
      continue;
    }

    antigravityLogNames.add(filePath);
    configs.push({
      agentId: 'antigravity',
      filePath,
      format: 'text'
    });
  }

  return configs;
}

function findFiles(root: string, maxDepth: number, predicate: (filePath: string) => boolean): string[] {
  const results: string[] = [];

  function visit(currentPath: string, depth: number): void {
    if (depth > maxDepth) {
      return;
    }

    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        visit(entryPath, depth + 1);
      } else if (entry.isFile() && predicate(entryPath)) {
        results.push(entryPath);
      }
    }
  }

  visit(root, 0);
  return results;
}

function resolveConfiguredPath(filePath: string): string {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';

  return filePath
    .replace('${workspaceFolder}', workspaceFolder)
    .replace('${home}', os.homedir())
    .replace(/^~(?=$|\/|\\)/, os.homedir());
}

function readUsageFile(profile: AgentProfile, filePath: string, format: UsageFileConfig['format']): UsageFileSignal | undefined {
  try {
    if (!fs.existsSync(filePath)) {
      return undefined;
    }

    const stat = fs.statSync(filePath);

    if (!stat.isFile()) {
      return undefined;
    }

    const content = fs.readFileSync(filePath, 'utf8');

    if (profile.id === 'codex' && isCodexSessionFile(filePath)) {
      return parseCodexSessionUsage(profile, filePath, content, stat.mtimeMs);
    }

    const detectedFormat = format === 'auto' || !format ? detectUsageFileFormat(filePath, content) : format;
    const parsed = detectedFormat === 'json'
      ? parseJsonUsage(profile, filePath, content, stat.mtimeMs)
      : detectedFormat === 'jsonl'
        ? parseJsonlUsage(profile, filePath, content, stat.mtimeMs)
        : parseTextUsage(profile, filePath, content, stat.mtimeMs);

    return parsed;
  } catch {
    return undefined;
  }
}

function detectUsageFileFormat(filePath: string, content: string): 'json' | 'jsonl' | 'text' {
  const extension = path.extname(filePath).toLowerCase();

  if (extension === '.json') {
    return 'json';
  }

  if (extension === '.jsonl' || extension === '.ndjson') {
    return 'jsonl';
  }

  const trimmed = content.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return 'json';
  }

  if (trimmed.split(/\r?\n/).some((line) => line.trim().startsWith('{'))) {
    return 'jsonl';
  }

  return 'text';
}

function isCodexSessionFile(filePath: string): boolean {
  return filePath.includes(`${path.sep}.codex${path.sep}sessions${path.sep}`)
    && path.basename(filePath).startsWith('rollout-')
    && filePath.endsWith('.jsonl');
}

function parseCodexSessionUsage(profile: AgentProfile, filePath: string, content: string, modifiedAt: number): UsageFileSignal | undefined {
  let latestTotal: Pick<MessageRecord, 'promptTokens' | 'responseTokens' | 'totalTokens'> | undefined;
  let latestContextWindow = 0;
  let latestContextTokens = 0;
  let latestRateLimits: RateLimitSnapshot[] = [];
  let pendingUserMessage = '';
  let pendingEncryptedThinking = false;
  let pendingThinking: string[] = [];
  let pendingAgentResponses: string[] = [];
  const messages: MessageRecord[] = [];

  content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line, index) => {
      let row: unknown;

      try {
        row = JSON.parse(line) as unknown;
      } catch {
        return;
      }

      const record = row as { timestamp?: string; type?: string; payload?: Record<string, unknown> };
      const payload = record.payload;

      const userMessage = codexUserMessageFromRecord(record);

      if (userMessage) {
        pendingUserMessage = userMessage;
        pendingEncryptedThinking = false;
        pendingThinking = [];
        pendingAgentResponses = [];
        return;
      }

      const thinking = codexThinkingFromRecord(record);

      if (thinking.encrypted) {
        pendingEncryptedThinking = true;
      }

      if (thinking.text) {
        pendingThinking.push(thinking.text);
        return;
      }

      const agentResponse = codexAgentResponseFromRecord(record);

      if (agentResponse) {
        pendingAgentResponses.push(agentResponse);
        return;
      }

      if (record.type !== 'event_msg' || payload?.type !== 'token_count') {
        return;
      }

      const info = payload.info as Record<string, unknown> | undefined;
      const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
      const totalUsage = info?.total_token_usage;
      const lastUsage = info?.last_token_usage;
      const createdAt = record.timestamp ? Date.parse(record.timestamp) : modifiedAt + index;
      const modelName = objectString(info, ['model']) || 'Codex session';

      latestTotal = tokenUsageFromCodexObject(totalUsage);
      latestContextWindow = objectNumber(info, ['model_context_window']) || latestContextWindow;
      const parsedRateLimits = parseCodexRateLimits(rateLimits, Number.isFinite(createdAt) ? createdAt : modifiedAt + index);
      if (parsedRateLimits.length > 0) {
        latestRateLimits = parsedRateLimits;
      }

      const last = tokenUsageFromCodexObject(lastUsage);
      latestContextTokens = last.totalTokens || latestContextTokens;

      if (last.totalTokens > 0) {
        messages.push(usageFileMessage(
          profile.id,
          pendingUserMessage ? summarizeMessageContent(pendingUserMessage) : `Codex query ${messages.length + 1}`,
          last.promptTokens,
          last.responseTokens,
          last.totalTokens,
          estimateCredits(last.totalTokens),
          Number.isFinite(createdAt) ? createdAt : modifiedAt + index,
          modelName,
          true,
          pendingUserMessage,
          pendingUserMessage,
          buildThinkingText(pendingThinking, pendingEncryptedThinking),
          pendingAgentResponses.join('\n\n')
        ));
        pendingUserMessage = '';
        pendingEncryptedThinking = false;
        pendingThinking = [];
        pendingAgentResponses = [];
      }
    });

  if (!latestTotal || latestTotal.totalTokens === 0) {
    return undefined;
  }

  return {
    agentId: profile.id,
    filePath,
    tokens: latestTotal.totalTokens,
    promptTokens: latestTotal.promptTokens,
    responseTokens: latestTotal.responseTokens,
    creditsUsed: estimateCredits(latestTotal.totalTokens),
    messages: dedupeMessages(messages).slice(-500),
    note: 'Read Codex session token_count events from ~/.codex/sessions. Totals use the latest cumulative session usage; message rows use last_token_usage per query.',
    readAt: Date.now(),
    contextWindow: latestContextWindow || undefined,
    contextTokens: latestContextTokens || undefined,
    rateLimits: latestRateLimits
  };
}

function codexThinkingFromRecord(record: { type?: string; payload?: Record<string, unknown> }): { text: string; encrypted: boolean } {
  const payload = record.payload;

  if (record.type !== 'response_item' || payload?.type !== 'reasoning') {
    return { text: '', encrypted: false };
  }

  const summaryText = messageContentText(payload.summary);
  const contentText = messageContentText(payload.content);
  const text = [summaryText, contentText].filter(Boolean).join('\n\n');

  return {
    text,
    encrypted: Boolean(payload.encrypted_content)
  };
}

function codexAgentResponseFromRecord(record: { type?: string; payload?: Record<string, unknown> }): string {
  const payload = record.payload;

  if (!payload) {
    return '';
  }

  if (record.type === 'event_msg' && payload.type === 'agent_message') {
    return typeof payload.message === 'string' ? payload.message : '';
  }

  if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
    return messageContentText(payload.content);
  }

  return '';
}

function buildThinkingText(thinking: string[], hasEncryptedThinking: boolean): string {
  const visibleThinking = thinking.filter(Boolean).join('\n\n');

  if (visibleThinking) {
    return hasEncryptedThinking
      ? `${visibleThinking}\n\n[Some reasoning entries are encrypted by Codex and are not exposed in the local session file.]`
      : visibleThinking;
  }

  return hasEncryptedThinking
    ? '[Reasoning/thinking content is encrypted by Codex and is not exposed in the local session file.]'
    : '';
}

function codexUserMessageFromRecord(record: { type?: string; payload?: Record<string, unknown> }): string {
  const payload = record.payload;

  if (!payload) {
    return '';
  }

  if (record.type === 'event_msg' && payload.type === 'user_message') {
    return typeof payload.message === 'string' ? payload.message : '';
  }

  if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    return messageContentText(payload.content);
  }

  return '';
}

function messageContentText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (!Array.isArray(value)) {
    return '';
  }

  return value
    .map((item) => {
      if (typeof item === 'string') {
        return item;
      }

      if (!item || typeof item !== 'object') {
        return '';
      }

      const record = item as Record<string, unknown>;
      return typeof record.text === 'string'
        ? record.text
        : typeof record.content === 'string'
          ? record.content
          : typeof record.message === 'string'
            ? record.message
            : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function summarizeMessageContent(content: string): string {
  const normalized = content.replace(/\s+/g, ' ').trim();

  if (normalized.length <= 96) {
    return normalized || 'Codex query';
  }

  return `${normalized.slice(0, 93)}...`;
}

function tokenUsageFromCodexObject(value: unknown): Pick<MessageRecord, 'promptTokens' | 'responseTokens' | 'totalTokens'> {
  const promptTokens = objectNumber(value, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']);
  const responseTokens = objectNumber(value, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']);
  const totalTokens = objectNumber(value, ['total_tokens', 'totalTokens']) || promptTokens + responseTokens;

  return {
    promptTokens,
    responseTokens,
    totalTokens
  };
}

function parseCodexRateLimits(value: unknown, observedAt?: number): RateLimitSnapshot[] {
  if (!value || typeof value !== 'object') {
    return [];
  }

  const record = value as Record<string, unknown>;
  const limitId = objectString(record, ['limit_id', 'limitId']);
  const limitName = objectString(record, ['limit_name', 'limitName']);
  const planType = objectString(record, ['plan_type', 'planType']);
  return ['primary', 'secondary']
    .flatMap((key) => {
      const row = record[key];

      if (!row || typeof row !== 'object') {
        return [];
      }

      const rowRecord = row as Record<string, unknown>;
      const usedPercent = objectNumber(rowRecord, ['used_percent', 'usedPercent']);

      return [{
        label: [limitName || limitId || 'codex', key, planType].filter(Boolean).join(' '),
        usedPercent,
        windowMinutes: objectNumber(rowRecord, ['window_minutes', 'windowMinutes']) || undefined,
        resetsAt: objectNumber(rowRecord, ['resets_at', 'resetsAt']) || undefined,
        observedAt
      }];
    });
}

function parseJsonUsage(profile: AgentProfile, filePath: string, content: string, modifiedAt: number): UsageFileSignal | undefined {
  const data = JSON.parse(content) as unknown;
  const rows = extractUsageRows(data);
  return buildUsageFileSignal(profile, filePath, rows, modifiedAt, 'Read token usage from JSON file.');
}

function parseJsonlUsage(profile: AgentProfile, filePath: string, content: string, modifiedAt: number): UsageFileSignal | undefined {
  const rows = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-500)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });

  return buildUsageFileSignal(profile, filePath, rows, modifiedAt, 'Read token usage from JSONL file.');
}

function extractUsageRows(data: unknown): unknown[] {
  const rows: unknown[] = [];

  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') {
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }

    if (objectLooksLikeUsage(value)) {
      rows.push(value);
    }

    for (const child of Object.values(value as Record<string, unknown>)) {
      visit(child);
    }
  }

  visit(data);
  return rows.length > 0 ? rows : Array.isArray(data) ? data : [data];
}

function objectLooksLikeUsage(value: unknown): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).join(' ').toLowerCase();
  return /tokens?|usage|cost|credits?/.test(keys)
    && /(total|prompt|input|completion|output|candidate|response|cached|reasoning)/.test(keys);
}

function parseTextUsage(profile: AgentProfile, filePath: string, content: string, modifiedAt: number): UsageFileSignal | undefined {
  const keyValueMessages = parseKeyValueUsageMessages(profile.id, filePath, content, modifiedAt);
  const queryMessages = parseAntigravityQueryMessages(profile.id, filePath, content, modifiedAt);

  if (keyValueMessages.length > 0) {
    const messages = dedupeMessages([...keyValueMessages, ...queryMessages]);
    const tokens = messages.reduce((sum, message) => sum + message.totalTokens, 0);
    const promptTokens = messages.reduce((sum, message) => sum + message.promptTokens, 0);
    const responseTokens = messages.reduce((sum, message) => sum + message.responseTokens, 0);
    const creditsUsed = messages.reduce((sum, message) => sum + message.creditsUsed, 0);

    return {
      agentId: profile.id,
      filePath,
      tokens,
      promptTokens,
      responseTokens,
      creditsUsed,
      messages,
      note: queryMessages.length > 0 ? 'Read token usage and query events from key-value log lines.' : 'Read token usage from key-value log lines.',
      readAt: Date.now()
    };
  }

  if (queryMessages.length > 0) {
    return {
      agentId: profile.id,
      filePath,
      tokens: 0,
      promptTokens: 0,
      responseTokens: 0,
      creditsUsed: 0,
      messages: queryMessages,
      note: 'Read query events from Antigravity logs; exact token counts were not exposed.',
      readAt: Date.now()
    };
  }

  const total = firstNumber(content, [
    /total[_\s-]*tokens?\D+(\d+)/i,
    /totalTokens\D+(\d+)/i,
    /tokens?[_\s-]*(?:used|consumed)\D+(\d+)/i,
    /(?:used|consumed)\D+(\d+)\D+tokens?/i
  ]);
  const prompt = firstNumber(content, [/prompt[_\s-]*tokens?\D+(\d+)/i, /promptTokens\D+(\d+)/i, /input[_\s-]*tokens?\D+(\d+)/i, /inputTokens\D+(\d+)/i]);
  const response = firstNumber(content, [/completion[_\s-]*tokens?\D+(\d+)/i, /completionTokens\D+(\d+)/i, /output[_\s-]*tokens?\D+(\d+)/i, /outputTokens\D+(\d+)/i, /response[_\s-]*tokens?\D+(\d+)/i]);
  const credits = firstNumber(content, [/credits?[_\s-]*(?:used|consumed)?\D+(\d+(?:\.\d+)?)/i]);
  const tokens = total || prompt + response;

  if (tokens === 0 && credits === 0) {
    return undefined;
  }

  return {
    agentId: profile.id,
    filePath,
    tokens,
    promptTokens: prompt,
    responseTokens: response,
    creditsUsed: credits || estimateCredits(tokens),
    messages: tokens > 0 ? [usageFileMessage(profile.id, filePath, prompt, response, tokens, credits || estimateCredits(tokens), modifiedAt)] : [],
    note: 'Read token usage from text file.',
    readAt: Date.now()
  };
}

function parseKeyValueUsageMessages(agentId: string, filePath: string, content: string, modifiedAt: number): MessageRecord[] {
  return content
    .split(/\r?\n/)
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /(?:totalTokens|totalTokenCount|inputTokens|inputTokenCount|outputTokens|outputTokenCount|promptTokens|promptTokenCount|completionTokens|completionTokenCount|candidatesTokenCount|responseTokens|responseTokenCount)\s*[:=]\s*\d+/i.test(line))
    .map(({ line, index }) => {
      const promptTokens = firstNumber(line, [
        /inputTokens\s*[:=]\s*(\d+)/i,
        /inputTokenCount\s*[:=]\s*(\d+)/i,
        /promptTokens\s*[:=]\s*(\d+)/i,
        /promptTokenCount\s*[:=]\s*(\d+)/i,
        /prompt_tokens\s*[:=]\s*(\d+)/i,
        /input_tokens\s*[:=]\s*(\d+)/i
      ]);
      const responseTokens = firstNumber(line, [
        /outputTokens\s*[:=]\s*(\d+)/i,
        /outputTokenCount\s*[:=]\s*(\d+)/i,
        /completionTokens\s*[:=]\s*(\d+)/i,
        /completionTokenCount\s*[:=]\s*(\d+)/i,
        /completion_tokens\s*[:=]\s*(\d+)/i,
        /candidatesTokenCount\s*[:=]\s*(\d+)/i,
        /responseTokens\s*[:=]\s*(\d+)/i,
        /responseTokenCount\s*[:=]\s*(\d+)/i
      ]);
      const totalTokens = firstNumber(line, [
        /totalTokens\s*[:=]\s*(\d+)/i,
        /totalTokenCount\s*[:=]\s*(\d+)/i,
        /total_tokens\s*[:=]\s*(\d+)/i
      ]) || promptTokens + responseTokens;
      const creditsUsed = firstNumber(line, [
        /credits(?:Used)?\s*[:=]\s*(\d+(?:\.\d+)?)/i,
        /cost(?:Usd)?\s*[:=]\s*(\d+(?:\.\d+)?)/i
      ]) || estimateCredits(totalTokens);
      const feature = firstString(line, [/feature\s*[:=]\s*([^\s]+)/i, /event\s*[:=]\s*([^\s]+)/i]) || path.basename(filePath);
      const modelName = firstString(line, [
        /model\s*[:=]\s*([^\s,}]+)/i,
        /modelName\s*[:=]\s*([^\s,}]+)/i,
        /model_name\s*[:=]\s*([^\s,}]+)/i,
        /modelId\s*[:=]\s*([^\s,}]+)/i
      ]);
      const createdAt = firstTimestamp(line) || modifiedAt + index;

      return usageFileMessage(agentId, feature, promptTokens, responseTokens, totalTokens, creditsUsed, createdAt, modelName);
    })
    .filter((message) => message.totalTokens > 0 || message.creditsUsed > 0)
    .slice(-500);
}

function parseAntigravityQueryMessages(agentId: string, filePath: string, content: string, modifiedAt: number): MessageRecord[] {
  if (agentId !== 'antigravity') {
    return [];
  }

  return content
    .split(/\r?\n/)
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /(?:CloudCode\].*POST|URL:).*v1internal:(?:loadCodeAssist|streamGenerateContent|completeCode|generateContent)/i.test(line))
    .map(({ line, index }) => {
      const endpoint = firstString(line, [/v1internal:([A-Za-z]+)/i]) || 'Antigravity query';
      const trace = firstString(line, [/traceId:\s*([a-f0-9]+)/i, /Trace:\s*(0x[a-f0-9]+)/i]);
      const createdAt = firstTimestamp(line) || modifiedAt + index;

      return usageFileMessage(
        agentId,
        trace ? `${endpoint} ${trace}` : endpoint,
        0,
        0,
        0,
        0,
        createdAt,
        'Antigravity request (model not logged)',
        false
      );
    })
    .slice(-500);
}

function buildUsageFileSignal(
  profile: AgentProfile,
  filePath: string,
  rows: unknown[],
  modifiedAt: number,
  note: string
): UsageFileSignal | undefined {
  const matchingRows = rows.filter((row) => rowMatchesProfile(row, profile));
  const usableRows = matchingRows.length > 0 ? matchingRows : rows;
  const messages = usableRows
    .map((row, index) => usageMessageFromObject(profile.id, filePath, row, modifiedAt + index))
    .filter((message): message is MessageRecord => Boolean(message));
  const tokenSummary = usableRows.reduce<Pick<UsageFileSignal, 'tokens' | 'promptTokens' | 'responseTokens' | 'creditsUsed'>>((summary, row) => {
    const usage = usageNumbersFromObject(row);
    return {
      tokens: summary.tokens + usage.totalTokens,
      promptTokens: summary.promptTokens + usage.promptTokens,
      responseTokens: summary.responseTokens + usage.responseTokens,
      creditsUsed: summary.creditsUsed + usage.creditsUsed
    };
  }, { tokens: 0, promptTokens: 0, responseTokens: 0, creditsUsed: 0 });

  if (tokenSummary.tokens === 0 && tokenSummary.creditsUsed === 0) {
    return undefined;
  }

  return {
    agentId: profile.id,
    filePath,
    tokens: tokenSummary.tokens,
    promptTokens: tokenSummary.promptTokens,
    responseTokens: tokenSummary.responseTokens,
    creditsUsed: tokenSummary.creditsUsed || estimateCredits(tokenSummary.tokens),
    messages,
    note,
    readAt: Date.now()
  };
}

function usageMessageFromObject(agentId: string, filePath: string, row: unknown, fallbackCreatedAt: number): MessageRecord | undefined {
  const usage = usageNumbersFromObject(row);
  const modelName = objectString(row, ['model', 'modelName', 'model_name', 'provider_model', 'providerModel']);

  if (usage.totalTokens === 0 && usage.creditsUsed === 0) {
    return undefined;
  }

  return usageFileMessage(
    agentId,
    objectString(row, ['message_id', 'messageId', 'id', 'request_id', 'requestId']) || path.basename(filePath),
    usage.promptTokens,
    usage.responseTokens,
    usage.totalTokens,
    usage.creditsUsed || estimateCredits(usage.totalTokens),
    objectTime(row) || fallbackCreatedAt,
    modelName
  );
}

function usageFileMessage(
  agentId: string,
  note: string,
  promptTokens: number,
  responseTokens: number,
  totalTokens: number,
  creditsUsed: number,
  createdAt: number,
  modelName?: string,
  tokensKnown = true,
  content?: string,
  userQuestion?: string,
  agentThinking?: string,
  agentResponse?: string
): MessageRecord {
  return {
    id: `usage-file:${agentId}:${createdAt}:${note}`,
    agentId,
    promptTokens,
    responseTokens,
    totalTokens,
    creditsUsed,
    note,
    content,
    userQuestion,
    agentThinking,
    agentResponse,
    modelName,
    tokensKnown,
    createdAt
  };
}

function usageNumbersFromObject(row: unknown): Pick<MessageRecord, 'promptTokens' | 'responseTokens' | 'totalTokens' | 'creditsUsed'> {
  const usage = objectValue(row, ['usage', 'usageMetadata', 'usage_metadata', 'token_usage', 'tokenUsage', 'tokens']) || row;
  const promptTokens = objectNumber(usage, [
    'prompt_tokens',
    'promptTokens',
    'promptTokenCount',
    'input_tokens',
    'inputTokens',
    'inputTokenCount',
    'cachedInputTokens',
    'input',
    'prompt'
  ]);
  const responseTokens = objectNumber(usage, [
    'completion_tokens',
    'completionTokens',
    'completionTokenCount',
    'output_tokens',
    'outputTokens',
    'outputTokenCount',
    'response_tokens',
    'responseTokens',
    'responseTokenCount',
    'candidatesTokenCount',
    'reasoningOutputTokens',
    'output',
    'completion'
  ]);
  const totalTokens = objectNumber(usage, [
    'total_tokens',
    'totalTokens',
    'totalTokenCount',
    'tokens_used',
    'tokensUsed',
    'used_tokens',
    'usedTokens',
    'consumed_tokens',
    'consumedTokens',
    'total'
  ])
    || promptTokens + responseTokens;
  const creditsUsed = objectNumber(row, ['credits_used', 'creditsUsed', 'credit_used', 'creditUsed', 'credits', 'cost', 'cost_usd', 'costUsd', 'costUSD']);

  return {
    promptTokens,
    responseTokens,
    totalTokens,
    creditsUsed
  };
}

function rowMatchesProfile(row: unknown, profile: AgentProfile): boolean {
  const model = objectString(row, ['agent', 'agentId', 'agent_id', 'provider', 'model', 'modelName', 'model_name', 'source']);

  if (!model) {
    return false;
  }

  return profileMatches(profile, model);
}

function objectTime(row: unknown): number | undefined {
  const value = objectString(row, ['created_at', 'createdAt', 'timestamp', 'time', 'date']);

  if (!value) {
    return undefined;
  }

  const parsed = Number(value);

  if (Number.isFinite(parsed)) {
    return parsed > 100000000000 ? parsed : parsed * 1000;
  }

  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? dateMs : undefined;
}

function objectValue(row: unknown, keys: string[]): unknown {
  if (!row || typeof row !== 'object') {
    return undefined;
  }

  const record = row as Record<string, unknown>;

  for (const key of keys) {
    if (record[key] !== undefined) {
      return record[key];
    }
  }

  return undefined;
}

function objectNumber(row: unknown, keys: string[]): number {
  const value = objectValue(row, keys);

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function objectString(row: unknown, keys: string[]): string | undefined {
  const value = objectValue(row, keys);

  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number') {
    return value.toString();
  }

  return undefined;
}

function firstNumber(content: string, patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const match = content.match(pattern);

    if (match?.[1]) {
      const value = Number(match[1]);

      if (Number.isFinite(value)) {
        return value;
      }
    }
  }

  return 0;
}

function firstString(content: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = content.match(pattern);

    if (match?.[1]) {
      return match[1];
    }
  }

  return undefined;
}

function firstTimestamp(content: string): number | undefined {
  const match = content.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}/);

  if (!match) {
    return undefined;
  }

  const parsed = Date.parse(match[0].replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function estimateCredits(tokens: number): number {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const creditsPerThousandTokens = config.get<number>('creditsPerThousandTokens', 0);
  return (tokens / 1000) * Math.max(0, creditsPerThousandTokens);
}

function getPermissionSnapshot(includeOpenDocuments: boolean, hasUsageFiles: boolean, hasLocalStatusApi = false): PermissionSnapshot {
  return {
    workspaceRead: true,
    documentTextRead: includeOpenDocuments,
    terminalNamesRead: true,
    networkAccess: hasLocalStatusApi,
    persistentStorage: hasUsageFiles,
    privateProviderTelemetry: hasLocalStatusApi
  };
}

function getOpenDocumentDetails(): AgentDetail[] {
  const visibleUris = new Set(vscode.window.visibleTextEditors.map((editor) => editor.document.uri.toString()));

  return vscode.workspace.textDocuments
    .filter((document) => document.uri.scheme === 'file' || document.uri.scheme === 'untitled')
    .filter((document) => !document.isClosed)
    .map((document) => {
      const visible = visibleUris.has(document.uri.toString());
      const label = document.fileName ? vscode.workspace.asRelativePath(document.fileName) : document.uri.toString();

      return {
        label,
        tokens: estimateTokens(document.getText()),
        note: visible ? 'Visible editor context' : 'Open editor context'
      };
    })
    .filter((detail) => detail.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 24);
}

function getModelAccessTelemetry(includeOpenDocuments: boolean): ModelAccessTelemetry {
  const folders = (vscode.workspace.workspaceFolders || [])
    .map((folder) => folder.uri.fsPath || folder.uri.toString())
    .filter(Boolean);

  if (!includeOpenDocuments) {
    return {
      folders,
      files: [],
      visibilityMode: 'disabled',
      note: 'Open-document text estimates are disabled. Workspace folders are listed, but no file text is read for context estimates.'
    };
  }

  const visibleUris = new Set(vscode.window.visibleTextEditors.map((editor) => editor.document.uri.toString()));
  const files = vscode.workspace.textDocuments
    .filter((document) => document.uri.scheme === 'file' || document.uri.scheme === 'untitled')
    .filter((document) => !document.isClosed)
    .map((document) => ({
      label: document.fileName ? vscode.workspace.asRelativePath(document.fileName) : document.uri.toString(),
      filePath: document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString(),
      tokens: estimateTokens(document.getText()),
      visible: visibleUris.has(document.uri.toString()),
      scheme: document.uri.scheme
    }))
    .filter((file) => file.tokens > 0)
    .sort((a, b) => Number(b.visible) - Number(a.visible) || b.tokens - a.tokens)
    .slice(0, 40);

  return {
    folders,
    files,
    visibilityMode: 'open-documents',
    note: 'This lists the workspace folders and open editor documents Agent Inspector can see locally. It is the estimated context visible to a model session, not proof that a provider sent every file remotely.'
  };
}

function estimateManualSessionTokens(agentId: string): number {
  const session = manualSessions.get(agentId);

  if (!session) {
    return 0;
  }

  const minutes = Math.max(1, Math.round((Date.now() - session.createdAt) / 60000));
  return minutes * 75;
}

function estimateTokens(text: string): number {
  const config = vscode.workspace.getConfiguration('agentInspector');
  const charactersPerToken = config.get<number>('charactersPerToken', 4);
  return Math.ceil(text.length / Math.max(1, charactersPerToken));
}

function renderDashboard(snapshots: AgentSnapshot[], trustLayerHtml: string): string {
  const nonce = createNonce();
  const logoUri = dashboard?.webview.asWebviewUri(vscode.Uri.joinPath(extensionContext.extensionUri, 'media', 'icon.png')).toString() || '';
  const activeSnapshots = snapshots.filter((agent) => agent.isActive);
  const totalUsed = activeSnapshots.reduce((sum, agent) => sum + agent.contextPressureTokens, 0);
  const totalRemaining = activeSnapshots.reduce((sum, agent) => sum + agent.remainingTokens, 0);
  const totalCredits = activeSnapshots.reduce((sum, agent) => sum + agent.creditsUsed, 0);
  const updatedAt = new Date().toLocaleString();
  const messageDetails = getDashboardMessageDetails(snapshots);
  const policy = getPolicy(extensionContext);
  const localInsight = getLlmInsight(extensionContext);
  const urgentItems = getUrgentPrecheckItems(snapshots);
  const workspaceNames = (vscode.workspace.workspaceFolders || []).map((folder) => folder.name).join(', ') || 'No workspace folder';
  const localVerdictPanel = renderLocalVerdictPanel(
    policy.localLlm.endpoint,
    policy.localLlm.model,
    localInsight,
    localVerdictAnalyzing,
    urgentItems,
    workspaceNames
  );
  const usedTokensHelp = `Sum of current context pressure for active agents. For Codex this comes from the newest token_count.last_token_usage event in ~/.codex/sessions, not the lifetime cumulative session total.`;
  const remainingTokensHelp = `Sum of context window tokens left for active agents: context window minus current context pressure. This is separate from rate limits and provider quota.`;
  const activeAgentsHelp = `Agents shown as active because this IDE detected a matching extension, terminal/manual session, provider status API row, usage log, or workspace estimate.`;
  const creditsUsedHelp = `Credits reported by accessible provider metadata when available. Antigravity prompt/flow credits are exact from the local status API; Codex/OpenAI credits are only shown when exposed or configured, otherwise token-only accounting is used.`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${dashboard?.webview.cspSource || 'vscode-resource:'} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Agent Inspector</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0e1016;
      --panel: #171a22;
      --panel-2: #1f2430;
      --text: #f2f4f8;
      --muted: #a7afbf;
      --soft: #d6dbea;
      --line: #2d3340;
      --green: #55c48b;
      --yellow: #e4b64b;
      --red: #ee6b6e;
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      font-family: var(--vscode-font-family), system-ui, sans-serif;
      background:
        radial-gradient(circle at top left, rgba(101, 214, 173, 0.14), transparent 34rem),
        radial-gradient(circle at top right, rgba(122, 168, 255, 0.12), transparent 32rem),
        var(--bg);
      color: var(--text);
    }

    main {
      max-width: 1280px;
      margin: 0 auto;
      padding: 18px;
    }

    header {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      align-items: center;
      padding: 16px;
      border: 1px solid color-mix(in srgb, var(--green), var(--line) 72%);
      border-radius: 8px;
      background:
        linear-gradient(135deg, rgba(85, 196, 139, 0.12), rgba(122, 168, 255, 0.08) 45%, rgba(238, 107, 110, 0.04)),
        color-mix(in srgb, var(--panel), transparent 4%);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.06),
        0 16px 42px rgba(0, 0, 0, 0.22);
      overflow: hidden;
      position: relative;
    }

    header::before {
      content: "";
      position: absolute;
      inset: -80px auto auto -70px;
      width: 180px;
      height: 180px;
      border-radius: 50%;
      background: rgba(85, 196, 139, 0.18);
      filter: blur(28px);
      pointer-events: none;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 13px;
      min-width: 0;
      position: relative;
      z-index: 1;
    }

    .brand-mark {
      width: 58px;
      height: 58px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border: 1px solid color-mix(in srgb, var(--green), var(--line) 35%);
      border-radius: 8px;
      background:
        linear-gradient(145deg, rgba(255, 255, 255, 0.11), rgba(255, 255, 255, 0.015)),
        rgba(14, 16, 22, 0.58);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.12),
        0 12px 28px rgba(85, 196, 139, 0.16);
    }

    .brand-mark img {
      width: 42px;
      height: 42px;
      display: block;
      filter: drop-shadow(0 4px 10px rgba(85, 196, 139, 0.25));
    }

    .brand-copy {
      min-width: 0;
    }

    .brand-kicker {
      display: inline-flex;
      align-items: center;
      min-height: 20px;
      padding: 0 7px;
      margin-bottom: 6px;
      border: 1px solid color-mix(in srgb, var(--green), var(--line) 48%);
      border-radius: 999px;
      color: #a8edc9;
      background: rgba(85, 196, 139, 0.08);
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0;
      white-space: nowrap;
    }

    .brand-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .brand-status {
      color: var(--muted);
      font-size: 11px;
      font-weight: 650;
      border: 1px solid var(--line);
      border-radius: 999px;
      padding: 3px 7px;
      background: rgba(255, 255, 255, 0.035);
    }

    header .subtle {
      max-width: 680px;
      color: color-mix(in srgb, var(--soft), var(--muted) 28%);
    }

    header .actions {
      position: relative;
      z-index: 1;
    }

    header .badge {
      border-color: color-mix(in srgb, var(--green), var(--line) 35%);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    }

    .actions {
      display: flex;
      flex-wrap: nowrap;
      justify-content: flex-end;
      gap: 8px;
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      padding-bottom: 2px;
      scrollbar-gutter: stable;
    }

    button {
      appearance: none;
      flex: 0 0 auto;
      border: 1px solid color-mix(in srgb, var(--accent, #65d6ad), var(--line) 42%);
      border-radius: 8px;
      background: color-mix(in srgb, var(--accent, #65d6ad), #171a22 80%);
      color: var(--text);
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      min-height: 28px;
      padding: 0 10px;
    }

    button:hover {
      background: color-mix(in srgb, var(--accent, #65d6ad), #242a36 68%);
    }

    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      font-weight: 720;
      letter-spacing: 0;
    }

    .subtle {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.35;
    }

    .summary {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
      margin: 14px 0;
    }

    .tabs {
      display: flex;
      flex-wrap: nowrap;
      gap: 8px;
      margin: 0 0 12px;
      overflow-x: auto;
      overflow-y: hidden;
      padding-bottom: 2px;
      scrollbar-gutter: stable;
    }

    .tab-button[aria-selected="true"] {
      background: color-mix(in srgb, var(--accent, #65d6ad), #2a3342 52%);
      border-color: var(--accent, #65d6ad);
    }

    .tab-panel {
      display: none;
    }

    .tab-panel.active {
      display: block;
    }

    .metric,
    .agent {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
    }

    .metric {
      padding: 10px 12px;
      position: relative;
      overflow: hidden;
      cursor: help;
    }

    .metric::before {
      content: "";
      position: absolute;
      inset: 0;
      border-top: 3px solid var(--metric-accent, #65d6ad);
      opacity: 0.9;
    }

    .metric-label {
      color: var(--muted);
      font-size: 10px;
      text-transform: uppercase;
    }

    .metric-value {
      margin-top: 6px;
      font-size: 18px;
      font-weight: 700;
    }

    .agents {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      align-items: start;
    }

    .privacy-panel {
      display: grid;
      gap: 10px;
    }

    .agent {
      overflow: hidden;
      border-color: color-mix(in srgb, var(--accent), var(--line) 64%);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
      display: flex;
      flex-direction: column;
      max-height: min(560px, calc(100vh - 150px));
      min-width: 0;
    }

    .agent-head {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(118px, auto);
      gap: 10px;
      padding: 10px 12px;
      background:
        linear-gradient(135deg, color-mix(in srgb, var(--accent), transparent 82%), transparent),
        var(--panel-2);
      flex: 0 0 auto;
      min-width: 0;
    }

    .agent-body {
      overflow-y: auto;
      overflow-x: hidden;
      min-height: 0;
      scrollbar-gutter: stable;
    }

    .agent-name {
      font-size: 15px;
      font-weight: 700;
      margin-bottom: 5px;
      overflow-wrap: anywhere;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      height: 24px;
      padding: 0 7px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--accent, #65d6ad), #273140 72%);
      color: var(--soft);
      font-size: 10px;
      text-transform: uppercase;
      white-space: nowrap;
    }

    .agent-title {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 5px;
    }

    .usage {
      text-align: right;
      min-width: 118px;
      overflow-wrap: anywhere;
    }

    .usage strong {
      display: block;
      font-size: 14px;
    }

    .bar {
      height: 7px;
      background: #2c3038;
      overflow: hidden;
    }

    .bar-fill {
      height: 100%;
      background: var(--accent);
      width: var(--value);
      min-width: 2px;
    }

    .bar-fill.warn {
      background: var(--yellow);
    }

    .bar-fill.hot {
      background: var(--red);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }

    .explain {
      padding: 9px 12px;
      border-top: 1px solid var(--line);
      color: var(--soft);
      font-size: 12px;
      line-height: 1.35;
      background: rgba(255, 255, 255, 0.02);
      overflow-wrap: anywhere;
    }

    .module {
      border-top: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.012);
    }

    .module > summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      min-height: 34px;
      padding: 8px 12px;
      cursor: pointer;
      color: var(--soft);
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      list-style: none;
      overflow-wrap: anywhere;
    }

    .module > summary::-webkit-details-marker {
      display: none;
    }

    .module > summary::after {
      content: "+";
      display: inline-grid;
      place-items: center;
      width: 18px;
      height: 18px;
      border: 1px solid var(--line);
      border-radius: 999px;
      color: var(--muted);
      flex: 0 0 auto;
    }

    .module[open] > summary::after {
      content: "-";
    }

    .module > summary:hover {
      background: rgba(255, 255, 255, 0.035);
    }

    .local-verdict {
      border: 1px solid var(--line);
      border-radius: 8px;
      margin: 0 0 12px;
      padding: 0;
      background: rgba(255, 255, 255, 0.025);
      overflow: hidden;
    }

    .local-verdict > summary {
      border-top: 0;
      background: rgba(255, 255, 255, 0.03);
    }

    .local-verdict-summary {
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
      text-transform: none;
      overflow-wrap: anywhere;
    }

    .local-verdict-content {
      padding: 12px;
    }

    .module-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }

    .module-head h2 {
      margin: 0 0 4px;
      font-size: 15px;
    }

    .local-verdict-body {
      color: var(--soft);
      font-size: 12px;
      line-height: 1.45;
    }

    .local-verdict-body h3 {
      margin: 10px 0 4px;
      font-size: 13px;
    }

    .local-verdict-body p {
      margin: 6px 0;
    }

    .token-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1px;
      background: var(--line);
      border-top: 1px solid var(--line);
    }

    .token-cell {
      background: var(--panel);
      padding: 8px 10px;
      min-width: 0;
    }

    .token-label {
      color: var(--muted);
      font-size: 9px;
      text-transform: uppercase;
      margin-bottom: 4px;
    }

    .token-value {
      font-size: 14px;
      font-weight: 720;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .token-value.clock {
      display: grid;
      gap: 2px;
      line-height: 1.2;
    }

    .token-value.clock small {
      color: var(--muted);
      font-size: 10px;
      font-weight: 500;
    }

    .privacy-grid,
    .model-list,
    .message-list {
      display: grid;
      gap: 6px;
      padding: 8px 10px;
      border-top: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.015);
    }

    .model-list {
      overflow-x: auto;
      overscroll-behavior-x: contain;
      scrollbar-gutter: stable;
    }

    .privacy-grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }

    .pill {
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 7px 8px;
      background: rgba(255, 255, 255, 0.025);
      min-width: 0;
    }

    .pill-label {
      color: var(--muted);
      font-size: 9px;
      text-transform: uppercase;
      margin-bottom: 4px;
    }

    .pill-value {
      color: var(--soft);
      font-size: 12px;
      overflow-wrap: anywhere;
      min-width: 0;
    }

    .message-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 45%);
      gap: 10px;
      align-items: center;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 8px;
      background: rgba(255, 255, 255, 0.025);
      min-width: 0;
    }

    .model-row {
      display: grid;
      grid-template-columns: minmax(170px, 1.45fr) repeat(5, minmax(96px, 0.85fr));
      gap: 8px;
      align-items: center;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 8px;
      background: rgba(255, 255, 255, 0.025);
      min-width: 760px;
    }

    .model-card {
      display: grid;
      gap: 6px;
      min-width: 760px;
    }

    .model-card .model-row {
      min-width: 0;
    }

    .model-messages {
      display: grid;
      gap: 5px;
      padding-left: 10px;
      border-left: 2px solid color-mix(in srgb, var(--accent, #65d6ad), var(--line) 36%);
    }

    .access-grid {
      display: grid;
      grid-template-columns: minmax(180px, 0.85fr) minmax(0, 1.15fr);
      gap: 6px;
      padding-left: 10px;
      border-left: 2px solid color-mix(in srgb, var(--accent, #65d6ad), var(--line) 50%);
    }

    .access-list {
      display: grid;
      gap: 4px;
      max-height: 150px;
      overflow: auto;
    }

    .access-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 6px 7px;
      background: rgba(255, 255, 255, 0.02);
      min-width: 0;
    }

    .access-row.visible {
      border-color: color-mix(in srgb, var(--accent, #65d6ad), var(--line) 38%);
    }

    .privacy-agent {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
      overflow: hidden;
    }

    .privacy-head {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--line);
    }

    .risk-safe {
      border-color: color-mix(in srgb, var(--green), var(--line) 48%);
      background: color-mix(in srgb, var(--green), transparent 90%);
    }

    .risk-sensitive {
      border-color: color-mix(in srgb, var(--yellow), var(--line) 32%);
      background: color-mix(in srgb, var(--yellow), transparent 88%);
    }

    .risk-danger {
      border-color: color-mix(in srgb, var(--red), var(--line) 22%);
      background: color-mix(in srgb, var(--red), transparent 84%);
      box-shadow: inset 3px 0 0 var(--red);
    }

    .risk-danger .pill-label,
    .risk-danger .pill-value {
      color: #ffd9dc;
    }

    .risk-sensitive .pill-label,
    .risk-sensitive .pill-value {
      color: #ffe7ad;
    }

    .risk-tag {
      display: inline-flex;
      align-items: center;
      min-height: 18px;
      padding: 0 6px;
      border-radius: 999px;
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
      margin-right: 6px;
      border: 1px solid currentColor;
    }

    .risk-tag.danger {
      color: #ffb5bb;
    }

    .risk-tag.sensitive {
      color: #ffe19a;
    }

    .risk-tag.safe {
      color: #a8edc9;
    }

    .definition {
      display: block;
      margin-top: 4px;
      color: var(--muted);
      font-size: 11px;
      line-height: 1.35;
    }

    .evidence {
      display: block;
      margin-top: 5px;
      font-family: var(--vscode-editor-font-family), ui-monospace, monospace;
      font-size: 11px;
      overflow-wrap: anywhere;
    }

    th,
    td {
      padding: 8px 10px;
      border-top: 1px solid var(--line);
      text-align: left;
      font-size: 12px;
      vertical-align: top;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    th {
      color: var(--muted);
      font-weight: 600;
    }

    td:last-child,
    th:last-child {
      text-align: right;
      white-space: normal;
    }

    .empty {
      padding: 54px 20px;
      text-align: center;
      color: var(--muted);
      border: 1px dashed var(--line);
      border-radius: 8px;
    }

    .message-row.clickable {
      cursor: pointer;
    }

    .access-row.clickable {
      cursor: pointer;
    }

    .message-row.clickable:hover,
    .access-row.clickable:hover {
      border-color: color-mix(in srgb, var(--accent, #65d6ad), var(--line) 30%);
      background: rgba(255, 255, 255, 0.045);
    }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      display: none;
      place-items: center;
      padding: 18px;
      background: rgba(5, 7, 10, 0.72);
      z-index: 20;
    }

    .modal-backdrop.open {
      display: grid;
    }

    .modal {
      width: min(760px, 100%);
      max-height: min(720px, calc(100vh - 36px));
      display: flex;
      flex-direction: column;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
      box-shadow: 0 18px 50px rgba(0, 0, 0, 0.38);
      overflow: hidden;
    }

    .modal-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 14px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--line);
    }

    .modal-title {
      font-size: 15px;
      font-weight: 700;
      overflow-wrap: anywhere;
    }

    .modal-body {
      padding: 12px 14px;
      overflow: auto;
      display: grid;
      gap: 10px;
    }

    .modal-content {
      margin: 0;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.025);
      color: var(--soft);
      font-family: var(--vscode-editor-font-family), ui-monospace, monospace;
      font-size: 12px;
      line-height: 1.45;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    @media (max-width: 720px) {
      main {
        padding: 18px;
      }

      .agent {
        max-height: min(720px, calc(100vh - 150px));
      }

      header,
      .agent-head {
        grid-template-columns: 1fr;
        display: grid;
      }

      .brand {
        align-items: flex-start;
      }

      .brand-mark {
        width: 50px;
        height: 50px;
      }

      .brand-mark img {
        width: 36px;
        height: 36px;
      }

      .actions {
        justify-content: flex-start;
      }

      .summary {
        grid-template-columns: 1fr;
      }

      .agents {
        grid-template-columns: 1fr;
      }

      .usage {
        text-align: left;
        min-width: 0;
      }

      .token-strip {
        grid-template-columns: 1fr;
      }

      .privacy-grid,
      .message-row {
        grid-template-columns: 1fr;
      }

      .model-card,
      .model-row {
        min-width: 640px;
      }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="brand">
        ${logoUri ? `<div class="brand-mark" aria-hidden="true"><img src="${escapeHtml(logoUri)}" alt=""></div>` : ''}
        <div class="brand-copy">
        <div class="brand-kicker">Local security analytics</div>
        <div class="brand-title-row">
          <h1>Agent Inspector</h1>
          <span class="brand-status">${activeSnapshots.length} active</span>
        </div>
        <div class="subtle">Token usage for agents detected in this IDE. Updated ${escapeHtml(updatedAt)}.</div>
        </div>
      </div>
      <div class="actions">
        <button type="button" style="--accent: #65d6ad" data-command="refresh">Refresh</button>
        <button type="button" style="--accent: #0f766e" data-command="agentInspector.analyzeLocalVerdict"${localVerdictAnalyzing ? ' disabled' : ''}>${localVerdictAnalyzing ? 'Analyzing...' : 'Analyse Local Verdict'}</button>
        <button type="button" style="--accent: #7aa8ff" data-command="recordMessage">Record message</button>
        <button type="button" style="--accent: #ff9f6e" data-command="resetUsage">Reset</button>
        <div class="badge" style="--accent: #65d6ad">${activeSnapshots.length} active / ${snapshots.length} shown</div>
      </div>
    </header>

    <section class="summary">
      <div class="metric" style="--metric-accent: #65d6ad" title="${escapeHtml(usedTokensHelp)}" aria-label="${escapeHtml(usedTokensHelp)}">
        <div class="metric-label">Used tokens</div>
        <div class="metric-value">${formatTokenCount(totalUsed)}</div>
      </div>
      <div class="metric" style="--metric-accent: #7aa8ff" title="${escapeHtml(remainingTokensHelp)}" aria-label="${escapeHtml(remainingTokensHelp)}">
        <div class="metric-label">Remaining tokens</div>
        <div class="metric-value">${formatTokenCount(totalRemaining)}</div>
      </div>
      <div class="metric" style="--metric-accent: #ff9f6e" title="${escapeHtml(activeAgentsHelp)}" aria-label="${escapeHtml(activeAgentsHelp)}">
        <div class="metric-label">Active agents</div>
        <div class="metric-value">${activeSnapshots.length}</div>
      </div>
      <div class="metric" style="--metric-accent: #c084fc" title="${escapeHtml(creditsUsedHelp)}" aria-label="${escapeHtml(creditsUsedHelp)}">
        <div class="metric-label">Credits used</div>
        <div class="metric-value">${formatCreditCount(totalCredits)}</div>
      </div>
    </section>

    <nav class="tabs" aria-label="Dashboard views">
      <button type="button" class="tab-button" style="--accent: #65d6ad" data-tab="usage" aria-selected="true">Usage</button>
      <button type="button" class="tab-button" style="--accent: #7aa8ff" data-tab="privacy" aria-selected="false">Privacy telemetry</button>
      <button type="button" class="tab-button" style="--accent: #0f766e" data-tab="trust" aria-selected="false">Trust Layer</button>
    </nav>

    <section class="tab-panel active" data-tab-panel="usage">
      ${localVerdictPanel}
      <div class="agents">
        ${snapshots.length === 0 ? '<div class="empty">No matching agent extensions, terminals, manual sessions, or usage logs detected in this IDE.</div>' : snapshots.map(renderAgent).join('')}
      </div>
    </section>

    <section class="tab-panel" data-tab-panel="privacy">
      ${localVerdictPanel}
      ${renderPrivacyTelemetry(snapshots)}
    </section>

    <section class="tab-panel" data-tab-panel="trust">
      ${localVerdictPanel}
      ${trustLayerHtml}
    </section>
  </main>
  <div class="modal-backdrop" id="messageModal" role="dialog" aria-modal="true" aria-labelledby="messageModalTitle">
    <div class="modal">
      <div class="modal-head">
        <div>
          <div class="modal-title" id="messageModalTitle">Message details</div>
          <div class="subtle" id="messageModalMeta"></div>
        </div>
        <button type="button" id="messageModalClose" aria-label="Close">Close</button>
      </div>
      <div class="modal-body">
        <div class="privacy-grid" id="messageModalStats"></div>
        <pre class="modal-content" id="messageModalContent"></pre>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const messageDetails = ${jsonForScript(messageDetails)};
    const savedState = vscode.getState() || {};
    const setSavedState = (patch) => {
      vscode.setState({ ...(vscode.getState() || {}), ...patch });
    };
    const saveScrollState = () => {
      setSavedState({
        scrollY: window.scrollY,
        cardScroll: Array.from(document.querySelectorAll('.agent-body')).map((body) => body.scrollTop)
      });
    };
    let activePing = 0;
    const markUserActive = () => {
      const now = Date.now();
      if (now - activePing > 1500) {
        activePing = now;
        vscode.postMessage({ command: 'userActive' });
      }
    };
    document.querySelectorAll('[data-command]').forEach((button) => {
      button.addEventListener('click', () => {
        vscode.postMessage({
          command: button.getAttribute('data-command'),
          filePath: button.getAttribute('data-file-path') || undefined,
          lineNumber: button.getAttribute('data-line-number') ? Number(button.getAttribute('data-line-number')) : undefined
        });
      });
    });
    const activateTab = (tabName) => {
      document.querySelectorAll('[data-tab]').forEach((button) => {
        button.setAttribute('aria-selected', String(button.getAttribute('data-tab') === tabName));
      });
      document.querySelectorAll('[data-tab-panel]').forEach((panel) => {
        panel.classList.toggle('active', panel.getAttribute('data-tab-panel') === tabName);
      });
      setSavedState({ activeTab: tabName });
      markUserActive();
    };
    document.querySelectorAll('[data-tab]').forEach((button) => {
      button.addEventListener('click', () => activateTab(button.getAttribute('data-tab')));
    });
    if (savedState.activeTab) {
      activateTab(savedState.activeTab);
    }
    const modal = document.getElementById('messageModal');
    const modalTitle = document.getElementById('messageModalTitle');
    const modalMeta = document.getElementById('messageModalMeta');
    const modalStats = document.getElementById('messageModalStats');
    const modalContent = document.getElementById('messageModalContent');
    const closeModal = () => {
      modal.classList.remove('open');
      setSavedState({ openMessageId: undefined });
      vscode.postMessage({ command: 'modalClosed' });
    };
    document.getElementById('messageModalClose').addEventListener('click', closeModal);
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeModal();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeModal();
    });
    document.querySelectorAll('[data-message-id]').forEach((row) => {
      const open = () => {
        const messageId = row.getAttribute('data-message-id');
        const detail = messageDetails[messageId];
        if (!detail) return;
        markUserActive();
        saveScrollState();
        modalTitle.textContent = detail.title;
        modalMeta.textContent = detail.meta;
        modalStats.replaceChildren(...detail.stats.map((item) => {
          const pill = document.createElement('div');
          const label = document.createElement('div');
          const value = document.createElement('div');
          pill.className = 'pill';
          label.className = 'pill-label';
          value.className = 'pill-value';
          label.textContent = item.label;
          value.textContent = item.value;
          pill.append(label, value);
          return pill;
        }));
        modalContent.textContent = detail.content || 'No source message text was exposed for this row.';
        modal.classList.add('open');
        setSavedState({ openMessageId: messageId });
        vscode.postMessage({ command: 'modalOpen' });
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
    });
    document.querySelectorAll('[data-access-path]').forEach((row) => {
      const open = () => {
        const pathValue = row.getAttribute('data-access-path') || '';
        const kind = row.getAttribute('data-access-kind') || 'Access path';
        markUserActive();
        saveScrollState();
        modalTitle.textContent = kind;
        modalMeta.textContent = 'Full folder path visible to this workspace context';
        modalStats.replaceChildren();
        modalContent.textContent = pathValue || 'No folder path available.';
        modal.classList.add('open');
        setSavedState({ openMessageId: undefined });
        vscode.postMessage({ command: 'modalOpen' });
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
    });
    let scrollSaveTimer;
    window.addEventListener('scroll', () => {
      markUserActive();
      clearTimeout(scrollSaveTimer);
      scrollSaveTimer = setTimeout(saveScrollState, 120);
    }, { passive: true });
    document.querySelectorAll('.agent-body').forEach((body) => {
      body.addEventListener('scroll', () => {
        markUserActive();
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(saveScrollState, 120);
      }, { passive: true });
    });
    document.addEventListener('pointerdown', markUserActive);
    requestAnimationFrame(() => {
      if (Array.isArray(savedState.cardScroll)) {
        document.querySelectorAll('.agent-body').forEach((body, index) => {
          body.scrollTop = savedState.cardScroll[index] || 0;
        });
      }
      if (typeof savedState.scrollY === 'number') {
        window.scrollTo(0, savedState.scrollY);
      }
      if (savedState.openMessageId) {
        const row = document.querySelector('[data-message-id="' + CSS.escape(savedState.openMessageId) + '"]');
        if (row) {
          row.click();
        }
      }
    });
  </script>
</body>
</html>`;
}

function renderAgent(agent: AgentSnapshot): string {
  const fillClass = agent.contextUsedPercent >= 85 ? 'hot' : agent.contextUsedPercent >= 65 ? 'warn' : '';
  const statusLabel = agent.source === 'editor' ? 'estimated' : agent.isActive ? 'active' : 'idle';
  const presenceLabel = agent.isInstalled ? 'installed' : 'not detected';
  const quotaUsedLabel = agent.quotaUsedPercentage !== undefined ? `${Math.round(agent.quotaUsedPercentage)}%` : 'Not exposed';
  const quotaLeftLabel = agent.quotaRemainingPercentage !== undefined ? `${Math.round(agent.quotaRemainingPercentage)}%` : 'Not exposed';
  const rows = agent.details.map((detail) => `
    <tr>
      <td>${escapeHtml(detail.label)}</td>
      <td>${escapeHtml(detail.note)}</td>
      <td>${formatTokenCount(detail.tokens)}</td>
    </tr>
  `).join('');

  return `
    <article class="agent" style="--accent: ${agent.accent}">
      <div class="agent-head">
        <div>
          <div class="agent-title">
            <div class="agent-name">${escapeHtml(agent.name)}</div>
            <div class="badge">${statusLabel}</div>
            <div class="badge">${presenceLabel}</div>
          </div>
          <div class="subtle">${escapeHtml(agent.modelHint)} · ${escapeHtml(agent.source)} signal · refreshed ${escapeHtml(agent.lastUpdated)}</div>
        </div>
        <div class="usage">
          <strong>${agent.contextUsedPercent}% context used</strong>
          <span class="subtle">${formatTokenCount(agent.remainingTokens)} left of ${formatTokenCount(agent.contextWindow)}</span>
        </div>
      </div>
      <div class="agent-body">
      <div class="bar" aria-label="${agent.contextUsedPercent}% context used">
        <div class="bar-fill ${fillClass}" style="--value: ${agent.contextUsedPercent}%"></div>
      </div>
      <div class="token-strip">
        <div class="token-cell">
          <div class="token-label">Context used</div>
          <div class="token-value">${agent.contextUsedPercent}%</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Context pressure</div>
          <div class="token-value">${formatTokenCount(agent.contextPressureTokens)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Context left</div>
          <div class="token-value">${formatTokenCount(agent.remainingTokens)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Context window</div>
          <div class="token-value">${formatTokenCount(agent.contextWindow)}</div>
        </div>
      </div>
      <div class="token-strip">
        <div class="token-cell">
          <div class="token-label">Total consumed</div>
          <div class="token-value">${formatTokenCount(agent.usedTokens)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Context estimate</div>
          <div class="token-value">${formatTokenCount(agent.observedTokens)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Message tokens</div>
          <div class="token-value">${formatTokenCount(agent.messageTokens)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Credits used</div>
          <div class="token-value">${formatCreditCount(agent.creditsUsed)}</div>
        </div>
      </div>
      <div class="token-strip">
        <div class="token-cell">
          <div class="token-label">Rate limit used</div>
          <div class="token-value">${renderRateLimitUsed(agent)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Rate reset</div>
          <div class="token-value clock">${renderRateLimitClock(agent)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Quota used</div>
          <div class="token-value">${escapeHtml(quotaUsedLabel)}</div>
        </div>
        <div class="token-cell">
          <div class="token-label">Quota left</div>
          <div class="token-value">${escapeHtml(quotaLeftLabel)}</div>
        </div>
      </div>
      ${renderModule('Agent notes', `
        <div class="explain">${escapeHtml(agent.explanation)}</div>
        <div class="explain">${agent.isInstalled ? `Detected extension host presence: ${escapeHtml(agent.installedExtensions.join(', '))}` : 'No matching installed extension was reported by this editor extension host.'}</div>
      `)}
      ${renderModels(agent.models, agent.access)}
      ${renderDiagnostics(agent.diagnostics)}
      ${renderPermissions(agent.permissions, agent.access)}
      ${renderMessages(agent.messages)}
      ${renderModule('Sources', `
        <table>
          <thead>
            <tr>
              <th>Where this came from</th>
              <th>Why it counts</th>
              <th>Tokens</th>
            </tr>
          </thead>
          <tbody>
            ${rows || '<tr><td colspan="3">No open editor context captured for this agent.</td></tr>'}
          </tbody>
        </table>
      `)}
      </div>
    </article>
  `;
}

function renderModels(models: ModelBreakdown[], fallbackAccess: ModelAccessTelemetry): string {
  if (models.length === 0) {
    return renderModule('Models', `
      <div class="model-list">
        <div class="pill">
          <div class="pill-label">Models</div>
          <div class="pill-value">No model-specific records or configured Antigravity models found for this provider.</div>
        </div>
        ${renderModelAccessTelemetry(fallbackAccess)}
      </div>
    `);
  }

  return renderModule('Models', `
    <div class="model-list" aria-label="Model usage">
      ${models.map((model) => `
        <div class="model-card">
          <div class="model-row">
            <div>
              <div class="pill-label">${escapeHtml(model.source)}</div>
              <div class="pill-value">${escapeHtml(model.name)}</div>
            </div>
            <div class="pill-value">${model.quotaRemainingPercentage !== undefined ? `${Math.round(100 - model.quotaRemainingPercentage)}% quota used` : `${formatTokenCount(model.tokens)} used`}</div>
            <div class="pill-value">${model.quotaRemainingPercentage !== undefined ? `${Math.round(model.quotaRemainingPercentage)}% left` : `${formatTokenCount(model.promptTokens)} in`}</div>
            <div class="pill-value">${model.quotaResetAt ? `reset ${escapeHtml(formatResetCountdown(Date.parse(model.quotaResetAt)))}` : `${formatTokenCount(model.responseTokens)} out`}</div>
            <div class="pill-value">${model.messages} queries${model.unknownTokenMessages > 0 ? `, ${model.unknownTokenMessages} unknown` : ''}</div>
            <div class="pill-value">${formatModelUsageScope(model)}</div>
          </div>
          ${renderModelRecentMessages(model)}
          ${renderModelAccessTelemetry(model.access)}
        </div>
      `).join('')}
    </div>
  `);
}

function renderModelAccessTelemetry(access: ModelAccessTelemetry): string {
  const folderRows = access.folders.length > 0
    ? access.folders.map((folder) => `
      <div class="access-row clickable" role="button" tabindex="0" data-access-kind="Permitted folder" data-access-path="${escapeHtml(folder)}" title="Show full permitted folder path">
        <div>
          <div class="pill-value">${escapeHtml(path.basename(folder) || folder)}</div>
          <div class="pill-label">${escapeHtml(folder)}</div>
        </div>
        <div class="pill-label">Open</div>
      </div>
    `).join('')
    : '<div class="pill-value">No workspace folders are open.</div>';
  const fileRows = access.files.length > 0
    ? access.files.map((file) => `
      <div class="access-row ${file.visible ? 'visible' : ''}">
        <div>
          <div class="pill-value">${escapeHtml(file.label)}</div>
          <div class="pill-label">${escapeHtml(file.filePath)}</div>
        </div>
        <div class="pill-value">${file.visible ? 'visible' : 'open'} · ${formatTokenCount(file.tokens)}</div>
      </div>
    `).join('')
    : `<div class="pill-value">${access.visibilityMode === 'disabled' ? 'Open-document estimates are off.' : 'No open editor files are visible.'}</div>`;

  return `
    <div class="access-grid" aria-label="Model file and folder access telemetry">
      <div class="pill">
        <div class="pill-label">Folders exposed to workspace</div>
        <div class="access-list">${folderRows}</div>
      </div>
      <div class="pill">
        <div class="pill-label">Files visible to model context estimate</div>
        <div class="access-list">${fileRows}</div>
        <div class="subtle">${escapeHtml(access.note)}</div>
      </div>
    </div>
  `;
}

function renderModelRecentMessages(model: ModelBreakdown): string {
  if (model.recentMessages.length === 0) {
    return `
      <div class="model-messages">
        <div class="pill-value">No recent message-level token records exposed for this model.</div>
      </div>
    `;
  }

  return `
    <div class="model-messages" aria-label="Recent model interactions">
      ${model.recentMessages.map((message) => `
        <div class="message-row clickable" role="button" tabindex="0" data-message-id="${escapeHtml(message.id)}" title="Open message details">
          <div>
            <div class="pill-label">${escapeHtml(new Date(message.createdAt).toLocaleTimeString())}</div>
            <div class="pill-value">${escapeHtml(message.note)}</div>
          </div>
          <div class="pill-value">${message.tokensKnown ? `${formatTokenCount(message.promptTokens)} in + ${formatTokenCount(message.responseTokens)} out · ${formatTokenCount(message.totalTokens)} total` : 'tokens not exposed'}</div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderRateLimitUsed(agent: AgentSnapshot): string {
  if (agent.rateLimitUsedPercent === undefined) {
    return '<span>Not exposed</span>';
  }

  return `<span>${Math.round(agent.rateLimitUsedPercent)}%</span><small>${escapeHtml(agent.rateLimitLabel || 'Rate limit')}</small>`;
}

function renderRateLimitClock(agent: AgentSnapshot): string {
  if (!agent.rateLimitResetAt) {
    return '<span>Not exposed</span><small>local source unavailable</small>';
  }

  return `<span>${escapeHtml(formatResetCountdown(agent.rateLimitResetAt))}</span><small>${escapeHtml(agent.rateLimitLabel || 'Rate limit')} · ${escapeHtml(new Date(agent.rateLimitResetAt).toLocaleTimeString())}</small>`;
}

function renderDiagnostics(diagnostics: SourceDiagnostic[]): string {
  return renderModule('Source diagnostics', `
    <div class="model-list" aria-label="Source diagnostics">
      ${diagnostics.map((diagnostic) => `
        <div class="message-row">
          <div>
            <div class="pill-label">${escapeHtml(diagnostic.status)}</div>
            <div class="pill-value">${escapeHtml(diagnostic.label)}</div>
          </div>
          <div class="pill-value">${escapeHtml(diagnostic.note)}</div>
        </div>
      `).join('')}
    </div>
  `);
}

function renderPrivacyTelemetry(snapshots: AgentSnapshot[]): string {
  if (snapshots.length === 0) {
    return '<div class="empty">No agent telemetry sources are currently detected.</div>';
  }

  return `
    <div class="privacy-panel" aria-label="Privacy telemetry">
      <div class="explain risk-danger"><span class="risk-tag danger">Private</span>This view answers: what private or secret-like information did Agent Inspector observe locally, and could a provider agent have sent similar content to a cloud model? Raw secret values are redacted so the dashboard does not become another leak.</div>
      <div class="explain risk-sensitive"><span class="risk-tag sensitive">Meaning</span><strong>Local-only</strong> means Agent Inspector only read it from local IDE/log metadata. <strong>Provider-cloud possible</strong> means an active provider agent or extension may have sent prompts, selected files, snippets, or tool output to its service, but this extension cannot inspect the exact remote payload. <strong>Confirmed</strong> is only shown when a local source explicitly exposes such a transfer.</div>
      ${snapshots.map((agent) => renderAgentPrivacyTelemetry(agent)).join('')}
    </div>
  `;
}

function renderAgentPrivacyTelemetry(agent: AgentSnapshot): string {
  const filesRead = agent.details
    .filter((detail) => detail.label.includes(path.sep) || detail.note.toLowerCase().includes('document') || detail.note.toLowerCase().includes('file'))
    .slice(0, 10);
  const logsRead = agent.diagnostics
    .filter((diagnostic) => diagnostic.label.toLowerCase().includes('log') || diagnostic.note.toLowerCase().includes('usage') || diagnostic.note.toLowerCase().includes('session'))
    .slice(0, 10);
  const recentMessages = agent.messages.slice(0, 6);
  const networkLabel = agent.permissions.networkAccess
    ? 'Local status request used; Agent Inspector does not send model prompts off-device.'
    : 'No network request used by Agent Inspector for this agent.';
  const providerTransferLabel = agent.permissions.privateProviderTelemetry
      ? 'Provider telemetry is available locally, but remote provider transfer is not observable by this extension.'
    : 'Provider and model telemetry are not exposed to this extension.';
  const outgoingRisk: PrivacyRisk = agent.permissions.networkAccess || agent.permissions.privateProviderTelemetry ? 'danger' : 'safe';
  const localSourceRisk: PrivacyRisk = filesRead.length > 0 || recentMessages.length > 0 ? 'sensitive' : 'safe';
  const findings = getPrivacyFindings(agent);

  return `
    <section class="privacy-agent" style="--accent: ${agent.accent}">
      <div class="privacy-head">
        <div>
          <div class="agent-name">${escapeHtml(agent.name)}</div>
          <div class="subtle">${escapeHtml(agent.source)} signal · ${agent.isInstalled ? 'extension detected' : 'extension not detected'}</div>
        </div>
        <div class="badge">${agent.isActive ? 'active' : 'idle'}</div>
      </div>
      <div class="privacy-grid">
        <div class="pill ${riskClass(agent.permissions.documentTextRead ? 'sensitive' : 'safe')}">
          <div class="pill-label">Workspace/files</div>
          <div class="pill-value">${riskTag(agent.permissions.documentTextRead ? 'sensitive' : 'safe')}${agent.permissions.workspaceRead ? 'Workspace access available.' : 'Workspace access not used.'} ${agent.permissions.documentTextRead ? 'Open document text may include source code, private notes, file paths, customer data, or secrets and should stay local.' : 'Open document text estimates are disabled.'}</div>
        </div>
        <div class="pill ${riskClass(agent.permissions.terminalNamesRead ? 'sensitive' : 'safe')}">
          <div class="pill-label">Terminal names</div>
          <div class="pill-value">${riskTag(agent.permissions.terminalNamesRead ? 'sensitive' : 'safe')}${agent.permissions.terminalNamesRead ? 'Terminal names are scanned for agent keywords; terminal contents are not read. Names can still reveal project, branch, client, repo, or task details.' : 'Terminal names not read.'}</div>
        </div>
        <div class="pill ${riskClass(outgoingRisk)}">
          <div class="pill-label">Data left device</div>
          <div class="pill-value">${riskTag(outgoingRisk)}${escapeHtml(networkLabel)} Provider agents may separately send prompts, selected files, tool output, and conversation text to remote model services.</div>
        </div>
        <div class="pill ${riskClass(outgoingRisk)}">
          <div class="pill-label">Provider telemetry</div>
          <div class="pill-value">${riskTag(outgoingRisk)}${escapeHtml(providerTransferLabel)}</div>
        </div>
        <div class="pill ${riskClass(agent.permissions.persistentStorage ? 'sensitive' : 'safe')}">
          <div class="pill-label">Persistent storage</div>
          <div class="pill-value">${riskTag(agent.permissions.persistentStorage ? 'sensitive' : 'safe')}${agent.permissions.persistentStorage ? 'Reset markers and in-memory/manual counters may be kept by the extension session. Do not store secrets in manual notes.' : 'No persistent storage reported.'}</div>
        </div>
        <div class="pill ${riskClass(localSourceRisk)}">
          <div class="pill-label">Collected summary</div>
          <div class="pill-value">${riskTag(localSourceRisk)}${formatTokenCount(agent.contextPressureTokens)} context pressure, ${agent.messages.length} message record(s), ${agent.models.length} model row(s). Message text may include private prompts and responses.</div>
        </div>
      </div>
      ${renderPrivacyFindings(findings)}
      ${renderPrivacyRows('Private information that should not leave this computer', sensitiveDataInventory(agent), 'danger')}
      ${renderModelAccessPrivacy(agent.models, agent.access)}
      ${renderPrivacyRows('Files, folders, and local sources read', filesRead.map((detail) => [detail.label, detail.note, 'sensitive']))}
      ${renderPrivacyRows('Usage logs and status sources', agent.diagnostics.map((diagnostic) => [diagnostic.label, `${diagnostic.status}: ${diagnostic.note}`, diagnostic.status === 'exact' ? 'sensitive' : 'safe']))}
      ${renderPrivacyRows('Recent model interactions collected', recentMessages.map((message) => [
        `${new Date(message.createdAt).toLocaleString()}${message.modelName ? ` · ${message.modelName}` : ''}`,
        `${message.note} · ${message.tokensKnown ? `${formatTokenCount(message.promptTokens)} input + ${formatTokenCount(message.responseTokens)} output` : 'tokens not exposed'}`,
        'danger'
      ]))}
      ${logsRead.length === 0 ? '<div class="explain">No local usage log/session file was found for this agent.</div>' : ''}
    </section>
  `;
}

function renderModelAccessPrivacy(models: ModelBreakdown[], fallbackAccess: ModelAccessTelemetry): string {
  if (models.length === 0) {
    const folderRows: Array<[string, string, PrivacyRisk]> = fallbackAccess.folders.map((folder) => [
      'Provider default model · folder',
      folder,
      'sensitive'
    ]);
    const fileRows: Array<[string, string, PrivacyRisk]> = fallbackAccess.files.slice(0, 12).map((file) => [
      `Provider default model · ${file.visible ? 'visible editor' : 'open file'}`,
      `${file.label} · ${formatTokenCount(file.tokens)} estimated tokens`,
      file.visible ? 'danger' : 'sensitive'
    ]);

    return renderPrivacyRows('Per-model visible file and folder access', folderRows.length > 0 || fileRows.length > 0
      ? [...folderRows, ...fileRows]
      : [['Provider default model', fallbackAccess.note, 'safe']]);
  }

  return renderPrivacyRows('Per-model visible file and folder access', models.flatMap((model) => {
    const folderRows: Array<[string, string, PrivacyRisk]> = model.access.folders.map((folder) => [
      `${model.name} · folder`,
      folder,
      'sensitive'
    ]);
    const fileRows: Array<[string, string, PrivacyRisk]> = model.access.files.slice(0, 12).map((file) => [
      `${model.name} · ${file.visible ? 'visible editor' : 'open file'}`,
      `${file.label} · ${formatTokenCount(file.tokens)} estimated tokens`,
      file.visible ? 'danger' : 'sensitive'
    ]);

    if (folderRows.length === 0 && fileRows.length === 0) {
      return [[
        model.name,
        model.access.visibilityMode === 'disabled'
          ? 'Open-document estimates are disabled; no file text is included in model context telemetry.'
          : 'No open editor files are currently visible to this model context estimate.',
        'safe'
      ] as [string, string, PrivacyRisk]];
    }

    return [...folderRows, ...fileRows];
  }));
}

function sensitiveDataInventory(agent: AgentSnapshot): Array<[string, string, PrivacyRisk]> {
  const rows: Array<[string, string, PrivacyRisk]> = [
    ['Prompts and responses', 'User questions, agent responses, chain/tool summaries, and message notes can contain proprietary code, business data, credentials, links, incident details, or customer information.', 'danger'],
    ['Source code and open files', 'Open editor documents and workspace estimates may include private repositories, unreleased product logic, secrets in config files, API keys, tokens, certificates, or local paths.', agent.permissions.documentTextRead ? 'danger' : 'sensitive'],
    ['Local usage/session logs', 'Codex, Antigravity, Gemini, Claude, and similar logs can contain prompts, model names, timestamps, token counts, quota state, and sometimes excerpts of conversations.', agent.diagnostics.length > 0 ? 'danger' : 'sensitive'],
    ['Provider model transfer', 'Any active provider extension or agent may send selected context, prompts, files, terminal/tool output, and telemetry to a remote model service. Agent Inspector cannot fully verify those remote payloads.', agent.permissions.privateProviderTelemetry || agent.permissions.networkAccess ? 'danger' : 'sensitive'],
    ['Terminal/project metadata', 'Terminal names, workspace names, branch names, file paths, and task labels can reveal client names, internal projects, issue IDs, or security-sensitive workflows.', agent.permissions.terminalNamesRead ? 'danger' : 'sensitive']
  ];

  return rows;
}

function getPrivacyFindings(agent: AgentSnapshot): PrivacyFinding[] {
  const exposure = agent.permissions.privateProviderTelemetry || agent.permissions.networkAccess
    ? 'provider-cloud-possible'
    : 'local-only';
  const findings: PrivacyFinding[] = [];
  const seen = new Set<string>();

  const addFinding = (finding: PrivacyFinding): void => {
    const key = `${finding.label}|${finding.source}|${finding.evidence}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    findings.push(finding);
  };

  const sources: Array<{ source: string; text: string; defaultRisk: PrivacyRisk }> = [
    ...agent.messages.flatMap((message) => [
      { source: `Message question${message.modelName ? ` · ${message.modelName}` : ''}`, text: message.userQuestion || message.content || message.note, defaultRisk: 'danger' as const },
      { source: `Message response${message.modelName ? ` · ${message.modelName}` : ''}`, text: message.agentResponse || '', defaultRisk: 'danger' as const },
      { source: `Message thinking${message.modelName ? ` · ${message.modelName}` : ''}`, text: message.agentThinking || '', defaultRisk: 'danger' as const }
    ]),
    ...agent.details.map((detail) => ({
      source: detail.label,
      text: `${detail.label}\n${detail.note}`,
      defaultRisk: 'sensitive' as const
    })),
    ...agent.diagnostics.map((diagnostic) => ({
      source: diagnostic.label,
      text: `${diagnostic.label}\n${diagnostic.note}`,
      defaultRisk: diagnostic.status === 'exact' ? 'sensitive' as const : 'safe' as const
    }))
  ];

  for (const item of sources) {
    for (const detected of detectSensitiveText(item.text)) {
      addFinding({
        ...detected,
        source: item.source,
        exposure,
        risk: detected.risk === 'danger' ? 'danger' : item.defaultRisk
      });
    }
  }

  if (agent.permissions.documentTextRead) {
    addFinding({
      label: 'Open editor text',
      definition: 'Text currently open in the IDE. This can include source code, configs, secrets, proprietary notes, or customer data.',
      source: 'VS Code open documents',
      evidence: `${formatTokenCount(agent.observedTokens)} estimated context tokens read locally`,
      exposure,
      risk: exposure === 'provider-cloud-possible' ? 'danger' : 'sensitive'
    });
  }

  if (agent.messages.length > 0) {
    addFinding({
      label: 'Conversation content',
      definition: 'User prompts, agent replies, and any exposed thinking/tool summaries. This is often the most sensitive thing shared with an agent.',
      source: 'Local usage/session records',
      evidence: `${agent.messages.length} message record(s), ${formatTokenCount(agent.messageTokens)} message tokens`,
      exposure,
      risk: exposure === 'provider-cloud-possible' ? 'danger' : 'sensitive'
    });
  }

  if (agent.diagnostics.some((diagnostic) => diagnostic.status === 'exact')) {
    addFinding({
      label: 'Provider usage metadata',
      definition: 'Model names, timestamps, token counts, quota/rate-limit state, and local account/status metadata. Usually not a secret, but useful operational telemetry.',
      source: 'Local provider status/log source',
      evidence: agent.diagnostics.filter((diagnostic) => diagnostic.status === 'exact').map((diagnostic) => diagnostic.label).join(', '),
      exposure: 'local-only',
      risk: 'sensitive'
    });
  }

  return findings.sort((a, b) => riskWeight(b.risk) - riskWeight(a.risk) || a.label.localeCompare(b.label)).slice(0, 18);
}

interface SensitiveDetectionRule {
  label: string;
  definition: string;
  risk: PrivacyRisk;
  pattern: RegExp;
}

function getSensitiveDetectionRules(): SensitiveDetectionRule[] {
  return [
    {
      label: 'API key or access token',
      definition: 'Credential-like string used to authenticate to a service. These should never be sent to model providers unless intentionally required.',
      risk: 'danger',
      pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer|secret|client[_-]?secret|password|passwd|pwd)\b\s*[:=]\s*["']?([A-Za-z0-9._~+/=-]{8,})/gi
    },
    {
      label: 'OpenAI-style key',
      definition: 'OpenAI API key pattern. Treat as a credential even when shown in logs or examples.',
      risk: 'danger',
      pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g
    },
    {
      label: 'Private key material',
      definition: 'Private certificate/SSH/JWT signing key material. This must stay local.',
      risk: 'danger',
      pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g
    },
    {
      label: 'Environment variable secret',
      definition: 'Environment assignment that appears to contain a secret, token, credential, or password.',
      risk: 'danger',
      pattern: /\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*["']?[^"'\s]{6,}/g
    },
    {
      label: 'Email address',
      definition: 'Personal or account identifier. Not always secret, but private and often tied to provider accounts or customers.',
      risk: 'sensitive',
      pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
    },
    {
      label: 'Local file path',
      definition: 'Local username, workspace, repository, or machine path. Can reveal project names, customers, and filesystem layout.',
      risk: 'sensitive',
      pattern: /(?:\/Users\/[^\s"'<>]+|\/home\/[^\s"'<>]+|[A-Za-z]:\\[^\s"'<>]+)/g
    },
    {
      label: 'Private config file',
      definition: 'Configuration file names often contain credentials, provider settings, local endpoints, or internal infrastructure details.',
      risk: 'sensitive',
      pattern: /\b(?:\.env(?:\.[A-Za-z0-9_-]+)?|mcp_config\.json|settings\.json|credentials\.json|config\.json)\b/g
    },
    {
      label: 'URL or endpoint',
      definition: 'Service endpoint, local server, repository, or internal URL. May expose infrastructure or private app routes.',
      risk: 'sensitive',
      pattern: /\bhttps?:\/\/[^\s"'<>]+/gi
    }
  ];
}

function detectSensitiveText(text: string): Array<Omit<PrivacyFinding, 'source' | 'exposure'>> {
  if (!text.trim()) {
    return [];
  }

  return getSensitiveDetectionRules().flatMap((rule) => {
    const matches = [...text.matchAll(rule.pattern)].slice(0, 3);
    return matches.map((match) => ({
      label: rule.label,
      definition: rule.definition,
      evidence: redactEvidence(match[0]),
      risk: rule.risk
    }));
  });
}

function detectSensitiveTextWithLocation(
  text: string
): Array<Omit<PrivacyFinding, 'source' | 'exposure'> & { lineNumber: number; snippet: string }> {
  if (!text.trim()) {
    return [];
  }

  const lineStarts = getLineStarts(text);
  const lines = text.split(/\r?\n/);

  return getSensitiveDetectionRules().flatMap((rule) => {
    const matches = [...text.matchAll(rule.pattern)].slice(0, 8);
    return matches.map((match) => {
      const index = typeof match.index === 'number' ? match.index : 0;
      const lineNumber = lineNumberForIndex(lineStarts, index);
      const start = Math.max(0, lineNumber - 2);
      const end = Math.min(lines.length, lineNumber + 1);
      const snippet = lines
        .slice(start, end)
        .map((line, offset) => `${start + offset + 1}: ${redactEvidence(line)}`)
        .join('\n');
      return {
        label: rule.label,
        definition: rule.definition,
        evidence: redactEvidence(match[0]),
        risk: rule.risk,
        lineNumber,
        snippet
      };
    });
  });
}

function getLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

function lineNumberForIndex(lineStarts: number[], index: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (lineStarts[mid] <= index) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(1, high + 1);
}

function renderPrivacyFindings(findings: PrivacyFinding[]): string {
  if (findings.length === 0) {
    return renderModule('Detected private or secret material', `
      <div class="message-list">
        <div class="pill risk-safe">
          <div class="pill-label">Detected private or secret material</div>
          <div class="pill-value">${riskTag('safe')}No obvious secret patterns were detected in the local telemetry Agent Inspector can read. This does not prove the provider agent saw no private data.</div>
        </div>
      </div>
    `);
  }

  return renderModule('Detected private or secret material', `
    <div class="message-list" aria-label="Detected private or secret information">
      <div class="pill-label">Detected private or secret material and cloud exposure meaning</div>
      ${findings.map((finding) => `
        <div class="message-row ${riskClass(finding.risk)}">
          <div class="pill-value">
            ${riskTag(finding.risk)}${escapeHtml(finding.label)}
            <span class="definition">${escapeHtml(finding.definition)}</span>
            <span class="evidence">Evidence: ${escapeHtml(finding.evidence)}</span>
          </div>
          <div class="pill-value">
            <strong>${escapeHtml(exposureLabel(finding.exposure))}</strong>
            <span class="definition">${escapeHtml(exposureDefinition(finding.exposure))}</span>
            <span class="evidence">Source: ${escapeHtml(finding.source)}</span>
          </div>
        </div>
      `).join('')}
    </div>
  `);
}

function renderPrivacyRows(
  title: string,
  rows: Array<[string, string, PrivacyRisk?]>,
  defaultRisk: PrivacyRisk = 'safe'
): string {
  if (rows.length === 0) {
    return renderModule(title, `
      <div class="message-list">
        <div class="pill ${riskClass(defaultRisk)}">
          <div class="pill-label">${escapeHtml(title)}</div>
          <div class="pill-value">${riskTag(defaultRisk)}Nothing exposed or collected for this category.</div>
        </div>
      </div>
    `);
  }

  return renderModule(title, `
    <div class="message-list" aria-label="${escapeHtml(title)}">
      <div class="pill-label">${escapeHtml(title)}</div>
      ${rows.map(([label, value, risk]) => `
        <div class="message-row ${riskClass(risk || defaultRisk)}">
          <div class="pill-value">${riskTag(risk || defaultRisk)}${escapeHtml(label)}</div>
          <div class="pill-value">${escapeHtml(value)}</div>
        </div>
      `).join('')}
    </div>
  `);
}

function renderModule(title: string, content: string): string {
  return `
    <details class="module">
      <summary>${escapeHtml(title)}</summary>
      ${content}
    </details>
  `;
}

function riskClass(risk: PrivacyRisk): string {
  return `risk-${risk}`;
}

function riskTag(risk: PrivacyRisk): string {
  const label = risk === 'danger' ? 'private' : risk === 'sensitive' ? 'sensitive' : 'local';
  return `<span class="risk-tag ${risk}">${label}</span>`;
}

function riskWeight(risk: PrivacyRisk): number {
  return risk === 'danger' ? 3 : risk === 'sensitive' ? 2 : 1;
}

function exposureLabel(exposure: ExposureStatus): string {
  switch (exposure) {
    case 'provider-cloud-confirmed':
      return 'Confirmed sent to provider/cloud';
    case 'provider-cloud-possible':
      return 'Provider/cloud possible';
    case 'not-observable':
      return 'Remote transfer not observable';
    case 'local-only':
    default:
      return 'Observed locally only';
  }
}

function exposureDefinition(exposure: ExposureStatus): string {
  switch (exposure) {
    case 'provider-cloud-confirmed':
      return 'A local source explicitly reported that this data or its containing event was sent to a remote provider.';
    case 'provider-cloud-possible':
      return 'An active provider agent/model may have sent similar prompt, file, or tool context to its cloud service. Agent Inspector cannot see the exact remote payload.';
    case 'not-observable':
      return 'The extension cannot determine whether this left the device from available local metadata.';
    case 'local-only':
    default:
      return 'Agent Inspector observed this in local IDE, log, or status metadata. No outgoing transfer by Agent Inspector was detected.';
  }
}

function redactEvidence(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();

  if (normalized.length <= 12) {
    return normalized.replace(/.(?=.{3})/g, '*');
  }

  if (normalized.includes('@')) {
    return normalized.replace(/\b([^@\s]{1,2})[^@\s]*@([^.\s]{1,2})[^.\s]*(\.[A-Z]{2,})\b/gi, '$1***@$2***$3');
  }

  if (normalized.startsWith('/')) {
    const parts = normalized.split('/').filter(Boolean);
    return `/${parts.slice(0, 2).join('/')}/.../${parts.slice(-1)[0] || ''}`;
  }

  if (/^[A-Za-z]:\\/.test(normalized)) {
    const parts = normalized.split('\\').filter(Boolean);
    return `${parts.slice(0, 2).join('\\')}\\...\\${parts.slice(-1)[0] || ''}`;
  }

  return `${normalized.slice(0, 6)}...${normalized.slice(-4)}`;
}

function formatModelUsageScope(model: ModelBreakdown): string {
  if (model.quotaRemainingPercentage !== undefined) {
    return `${model.percentUsed}% quota`;
  }

  if (model.tokens > model.contextWindow) {
    return 'cumulative total';
  }

  return `${model.percentUsed}% of ${formatTokenCount(model.contextWindow)}`;
}

function renderPermissions(permissions: PermissionSnapshot, access: ModelAccessTelemetry): string {
  const policy = getPolicy(extensionContext);
  const writeFolders = policy.scopeLocks.length > 0 ? policy.scopeLocks : access.folders;
  const writeAccessLabel = policy.scopeLocks.length > 0
    ? 'Limited to scope locks after explicit Safe Agent apply'
    : 'All workspace folders after explicit Safe Agent apply';
  const readFolderRows = access.folders.length > 0
    ? access.folders.map((folder) => renderAccessFolderRow('Read access folder', folder, 'Read')).join('')
    : '<div class="pill-value">No workspace folder is open.</div>';
  const writeFolderRows = writeFolders.length > 0
    ? writeFolders.map((folder) => renderAccessFolderRow('Write access folder', folder, 'Write')).join('')
    : '<div class="pill-value">No write folder is currently available.</div>';
  const rows = [
    ['Workspace read', permissions.workspaceRead ? 'Granted by VS Code workspace access' : 'Not granted'],
    ['Open documents', permissions.documentTextRead ? 'Granted, used for estimates' : 'Off in settings'],
    ['Project folder read', access.folders.length > 0 ? `${access.folders.length} folder(s). Click a folder below to view the full path.` : 'No workspace folder is open'],
    ['Safe Agent write', writeAccessLabel],
    ['Terminal names', permissions.terminalNamesRead ? 'Granted, names only' : 'Not granted'],
    ['Network', permissions.networkAccess ? 'Used' : 'Not used'],
    ['Persistent storage', permissions.persistentStorage ? 'Used' : 'Not used'],
    ['Private provider telemetry', permissions.privateProviderTelemetry ? 'Available' : 'Not available']
  ];

  return renderModule('Permissions', `
    <div class="privacy-grid" aria-label="Privacy and permissions">
      ${rows.map(([label, value]) => `
        <div class="pill">
          <div class="pill-label">${escapeHtml(label)}</div>
          <div class="pill-value">${escapeHtml(value)}</div>
        </div>
      `).join('')}
    </div>
    <div class="access-grid" aria-label="Read and write folder access">
      <div class="pill">
        <div class="pill-label">Read access folders</div>
        <div class="access-list">${readFolderRows}</div>
      </div>
      <div class="pill">
        <div class="pill-label">Write access folders</div>
        <div class="access-list">${writeFolderRows}</div>
        <div class="subtle">Write access only applies when you run Safe Agent and choose Apply.</div>
      </div>
    </div>
  `);
}

function renderAccessFolderRow(kind: string, folder: string, accessType: string): string {
  return `
    <div class="access-row clickable" role="button" tabindex="0" data-access-kind="${escapeHtml(kind)}" data-access-path="${escapeHtml(folder)}" title="Show full ${accessType.toLowerCase()} folder path">
      <div>
        <div class="pill-value">${escapeHtml(path.basename(folder) || folder)}</div>
        <div class="pill-label">${escapeHtml(folder)}</div>
      </div>
      <div class="pill-label">${escapeHtml(accessType)}</div>
    </div>
  `;
}

function renderMessages(messages: MessageRecord[]): string {
  if (messages.length === 0) {
    return renderModule('Messages', `
      <div class="message-list">
        <div class="pill">
          <div class="pill-label">Message-specific usage</div>
          <div class="pill-value">No manual message token entries recorded for this agent.</div>
        </div>
      </div>
    `);
  }

  return renderModule('Messages', `
    <div class="message-list" aria-label="Message token usage">
      ${messages.slice(0, 8).map((message) => `
        <div class="message-row clickable" role="button" tabindex="0" data-message-id="${escapeHtml(message.id)}" title="Open message details">
          <div>
            <div class="pill-label">${escapeHtml(new Date(message.createdAt).toLocaleTimeString())}${message.modelName ? ` · ${escapeHtml(message.modelName)}` : ''}</div>
            <div class="pill-value">${escapeHtml(message.note)}</div>
          </div>
          <div class="pill-value">${message.tokensKnown ? `${formatTokenCount(message.promptTokens)} in + ${formatTokenCount(message.responseTokens)} out · ${formatTokenCount(message.totalTokens)} total · ${formatCreditCount(message.creditsUsed)}` : 'tokens not exposed'}</div>
        </div>
      `).join('')}
    </div>
  `);
}

function getDashboardMessageDetails(snapshots: AgentSnapshot[]): Record<string, {
  title: string;
  meta: string;
  content: string;
  stats: Array<{ label: string; value: string }>;
}> {
  const details: Record<string, {
    title: string;
    meta: string;
    content: string;
    stats: Array<{ label: string; value: string }>;
  }> = {};

  for (const agent of snapshots) {
    for (const message of agent.messages.slice(0, 24)) {
      details[message.id] = {
        title: message.note,
        meta: `${agent.name}${message.modelName ? ` · ${message.modelName}` : ''} · ${new Date(message.createdAt).toLocaleString()}`,
        content: formatMessageDetailContent(message),
        stats: [
          { label: 'Agent', value: agent.name },
          { label: 'Input', value: formatTokenCount(message.promptTokens) },
          { label: 'Output', value: formatTokenCount(message.responseTokens) },
          { label: 'Total', value: formatTokenCount(message.totalTokens) },
          { label: 'Credits', value: formatCreditCount(message.creditsUsed) },
          { label: 'Tokens', value: message.tokensKnown ? 'Exact' : 'Not exposed' }
        ]
      };
    }
  }

  return details;
}

function formatMessageDetailContent(message: MessageRecord): string {
  const sections = [
    ['User question', message.userQuestion || message.content],
    ['Agent thinking', message.agentThinking],
    ['Agent response', message.agentResponse],
    ['Raw note', message.note]
  ]
    .filter(([, value]) => Boolean(value))
    .map(([label, value]) => `## ${label}\n${value}`);

  return sections.length > 0
    ? sections.join('\n\n')
    : 'No source message text was exposed for this row.';
}

function renderLocalVerdictPanel(
  endpoint: string,
  model: string,
  insight: LlmInsight | undefined,
  analyzing: boolean,
  urgentItems: UrgentPrecheckItem[],
  workspaceNames: string
): string {
  const hasModel = model.trim().length > 0;
  const urgentPrecheck = renderUrgentPrecheck(urgentItems);
  const openState = analyzing ? ' open' : '';
  const urgentSummary = urgentItems.length > 0 ? `${urgentItems.length} urgent` : 'No urgent leaks';
  const modelSummary = hasModel ? model : 'No model selected';
  const body = insight
    ? `<div class="subtle">Generated locally with ${escapeHtml(insight.model)} at ${escapeHtml(new Date(insight.timestamp).toLocaleString())}</div>
       ${urgentPrecheck}
       <div class="local-verdict-body">${renderMarkdownish(insight.summary)}</div>`
    : `<div class="subtle">Local verdict is ready when a local LLM server and model are selected.</div>
       ${urgentPrecheck}
       <div class="privacy-grid">
         <div class="pill">
           <div class="pill-label">Local LLM server</div>
           <div class="pill-value">${escapeHtml(endpoint)}</div>
         </div>
         <div class="pill">
           <div class="pill-label">Selected model</div>
           <div class="pill-value">${hasModel ? escapeHtml(model) : 'Not selected'}</div>
         </div>
       </div>`;

  return `
    <details class="module local-verdict"${openState} aria-label="Local LLM final verdict">
      <summary>
        <span>Local Final Verdict</span>
        <span class="local-verdict-summary">${escapeHtml(modelSummary)} · ${escapeHtml(urgentSummary)}</span>
      </summary>
      <div class="local-verdict-content">
        <div class="module-head">
          <div>
            <h2>Local Final Verdict</h2>
            <div class="subtle">Analyse Usage, Privacy telemetry, Trust Layer signals, and current workspace files with your local model.</div>
            <div class="subtle">Workspace: ${escapeHtml(workspaceNames)}</div>
          </div>
          <div class="actions">
            <button type="button" style="--accent: #7aa8ff" data-command="aiTrustLayer.configureLocalLlm"${analyzing ? ' disabled' : ''}>Select LLM</button>
            <button type="button" style="--accent: #0f766e" data-command="agentInspector.analyzeLocalVerdict"${hasModel && !analyzing ? '' : ' disabled'}>${analyzing ? 'Analyzing...' : 'Analyse'}</button>
          </div>
        </div>
        ${body}
      </div>
    </details>
  `;
}

function renderUrgentPrecheck(items: UrgentPrecheckItem[]): string {
  if (items.length === 0) {
    return `
      <div class="pill risk-safe">
        <div class="pill-label">Urgent precheck before LLM or git push</div>
        <div class="pill-value">${riskTag('safe')}No obvious passwords, API keys, access tokens, or private key markers were detected in local telemetry Agent Inspector can read.</div>
      </div>
    `;
  }

  return `
    <div class="message-list" aria-label="Urgent items before LLM or git push">
      <div class="pill risk-danger">
        <div class="pill-label">Urgent precheck before LLM or git push</div>
        <div class="pill-value">${riskTag('danger')}${items.length} secret-like item(s) need review before sending context to a model or pushing to git.</div>
      </div>
      ${items.slice(0, 8).map((item) => `
        <div class="pill risk-danger">
          <div class="pill-label">${escapeHtml(item.label)} · ${escapeHtml(formatUrgentLocation(item))}</div>
          <div class="pill-value">
            ${escapeHtml(item.evidence)}. ${escapeHtml(item.action)}
            ${item.snippet ? `<div class="evidence">${escapeHtml(item.snippet)}</div>` : ''}
            ${item.filePath ? `<button type="button" style="--accent: #ee6b6e" data-command="agentInspector.openUrgentLeak" data-file-path="${escapeHtml(item.filePath)}" data-line-number="${item.lineNumber || 1}">Open file</button>` : ''}
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function formatUrgentLocation(item: UrgentPrecheckItem): string {
  if (item.filePath) {
    return `${item.filePath}${item.lineNumber ? `:${item.lineNumber}` : ''}`;
  }
  return item.source;
}

function renderMarkdownish(input: string): string {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let listOpen = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (listOpen) {
        out.push('</ul>');
        listOpen = false;
      }
      continue;
    }

    const heading = trimmed.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      if (listOpen) {
        out.push('</ul>');
        listOpen = false;
      }
      out.push(`<h3>${escapeHtml(heading[1])}</h3>`);
      continue;
    }

    const bullet = trimmed.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      if (!listOpen) {
        out.push('<ul>');
        listOpen = true;
      }
      out.push(`<li>${escapeHtml(bullet[1])}</li>`);
      continue;
    }

    if (listOpen) {
      out.push('</ul>');
      listOpen = false;
    }
    out.push(`<p>${escapeHtml(trimmed)}</p>`);
  }

  if (listOpen) {
    out.push('</ul>');
  }

  return out.join('');
}

async function refreshWorkspaceUrgentPrecheck(force = false): Promise<void> {
  const folders = vscode.workspace.workspaceFolders || [];
  const key = folders.map((folder) => folder.uri.fsPath).sort().join('|');
  const fresh = key === workspaceUrgentScanKey && Date.now() - workspaceUrgentScanAt < WORKSPACE_URGENT_SCAN_TTL_MS;

  if (!force && fresh) {
    return;
  }

  if (workspaceUrgentScanPromise) {
    await workspaceUrgentScanPromise;
    return;
  }

  workspaceUrgentScanPromise = scanWorkspaceUrgentItems(folders)
    .then((items) => {
      workspaceUrgentItems = items;
      workspaceUrgentScanKey = key;
      workspaceUrgentScanAt = Date.now();
    })
    .finally(() => {
      workspaceUrgentScanPromise = undefined;
    });

  await workspaceUrgentScanPromise;
}

async function scanWorkspaceUrgentItems(folders: readonly vscode.WorkspaceFolder[]): Promise<UrgentPrecheckItem[]> {
  const out: UrgentPrecheckItem[] = [];
  const seen = new Set<string>();
  let visitedFiles = 0;

  const addItem = (item: UrgentPrecheckItem): void => {
    const key = `${item.label}|${item.source}|${item.evidence}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(item);
  };

  const scanFile = async (filePath: string): Promise<void> => {
    if (visitedFiles >= WORKSPACE_URGENT_MAX_FILES || !isWorkspaceSecretScanCandidate(filePath)) {
      return;
    }

    visitedFiles += 1;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      return;
    }
    if (stat.size > WORKSPACE_URGENT_MAX_BYTES) {
      return;
    }

    let text = '';
    try {
      text = await fs.promises.readFile(filePath, 'utf8');
    } catch {
      return;
    }

    for (const finding of detectSensitiveTextWithLocation(text)) {
      if (finding.risk !== 'danger') {
        continue;
      }
      addItem({
        label: finding.label,
        source: `Workspace file: ${filePath}`,
        evidence: finding.evidence,
        action: urgentActionForFinding(finding.label),
        filePath,
        lineNumber: finding.lineNumber,
        snippet: finding.snippet
      });
    }
  };

  const walk = async (dir: string): Promise<void> => {
    if (visitedFiles >= WORKSPACE_URGENT_MAX_FILES) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visitedFiles >= WORKSPACE_URGENT_MAX_FILES) {
        return;
      }

      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipWorkspaceSecretDir(entry.name)) {
          continue;
        }
        await walk(full);
      } else if (entry.isFile()) {
        await scanFile(full);
      }
    }
  };

  for (const folder of folders) {
    await walk(folder.uri.fsPath);
  }

  return out.slice(0, 40);
}

function shouldSkipWorkspaceSecretDir(name: string): boolean {
  return ['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'coverage', 'out', 'vendor'].includes(name);
}

function isWorkspaceSecretScanCandidate(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (base.includes('.env') || ['.npmrc', '.pypirc', 'credentials', 'credentials.json', 'secrets.json'].includes(base)) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|py|java|go|rb|sh|bash|zsh|ps1|toml|ini|cfg|env|md|txt|properties)$/i.test(filePath);
}

function getUrgentPrecheckItems(snapshots: AgentSnapshot[]): UrgentPrecheckItem[] {
  const items: UrgentPrecheckItem[] = [];
  const seen = new Set<string>();
  const addItem = (item: UrgentPrecheckItem): void => {
    const key = `${item.label}|${item.source}|${item.evidence}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    items.push(item);
  };

  for (const item of workspaceUrgentItems) {
    addItem(item);
  }

  for (const agent of snapshots) {
    const sources: Array<{ source: string; text: string }> = [
      ...agent.messages.flatMap((message) => [
        { source: `${agent.name} message note`, text: message.note },
        { source: `${agent.name} user question`, text: message.userQuestion || message.content || '' },
        { source: `${agent.name} agent response`, text: message.agentResponse || '' },
        { source: `${agent.name} agent thinking`, text: message.agentThinking || '' }
      ]),
      ...agent.details.map((detail) => ({
        source: `${agent.name} detail: ${detail.label}`,
        text: `${detail.label}\n${detail.note}`
      })),
      ...agent.diagnostics.map((diagnostic) => ({
        source: `${agent.name} source: ${diagnostic.label}`,
        text: `${diagnostic.label}\n${diagnostic.note}`
      })),
      ...agent.access.files.map((file) => ({
        source: `${agent.name} visible file`,
        text: `${file.label}\n${file.filePath}`
      }))
    ];

    for (const source of sources) {
      for (const finding of detectSensitiveText(source.text)) {
        if (finding.risk !== 'danger') {
          continue;
        }
        addItem({
          label: finding.label,
          source: source.source,
          evidence: finding.evidence,
          action: urgentActionForFinding(finding.label)
        });
      }
    }
  }

  return items.slice(0, 24);
}

function urgentActionForFinding(label: string): string {
  if (label.includes('Private key')) {
    return 'Remove the private key from the context/repo, rotate it if it was exposed, and add the file to ignore rules before pushing.';
  }
  if (label.includes('API key') || label.includes('token') || label.includes('secret') || label.includes('Environment')) {
    return 'Remove or redact the credential, rotate it if real, and verify it is not staged before sending to an LLM or pushing.';
  }
  return 'Review and redact this item before sending context to an LLM or pushing to git.';
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function createNonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

function formatTokenCount(value: number): string {
  if (value >= 1000000) {
    return `${(value / 1000000).toFixed(1)}M`;
  }

  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}k`;
  }

  return value.toString();
}

function formatCreditCount(value: number): string {
  if (value === 0) {
    return '0';
  }

  if (value < 0.01) {
    return value.toFixed(4);
  }

  return value.toFixed(2);
}

function formatResetTime(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString();
}

function formatResetCountdown(value: number): string {
  if (!Number.isFinite(value)) {
    return 'Unknown';
  }

  const diffMs = value - Date.now();

  if (diffMs <= 0) {
    return 'Ready';
  }

  const totalMinutes = Math.ceil(diffMs / 60000);

  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours < 24) {
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }

  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours === 0 ? `${days}d` : `${days}d ${remainingHours}h`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
