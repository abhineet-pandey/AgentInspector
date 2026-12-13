export type ModelProvider = "local" | "cloud";

export interface LocalLlmConfig {
  provider: "ollama";
  endpoint: string;
  model: string;
  timeoutSeconds: number;
}

export interface TrustPolicy {
  domainAllowlist: string[];
  domainDenylist: string[];
  redactionPatterns: string[];
  privacyMode: boolean;
  defaultModelProvider: ModelProvider;
  cloudEndpoint: string;
  cloudModel: string;
  localLlm: LocalLlmConfig;
  maxScanFilesPerExtension: number;
  maxProjectScanFiles: number;
  projectScanExclusions: string[];
  customSecurityRules: CustomSecurityRule[];
  scopeLocks: string[];
}

export interface RedactionResult {
  originalLength: number;
  redactedLength: number;
  redactions: Array<{ pattern: string; count: number }>;
  text: string;
}

export interface OutboundEvent {
  timestamp: string;
  endpoint: string;
  provider: ModelProvider;
  payloadBytes: number;
  redactions: number;
  blocked: boolean;
  reason?: string;
  payloadPreview?: string;
}

export interface ExtensionRisk {
  id: string;
  displayName: string;
  publisher: string;
  version: string;
  fromMarketplace: boolean;
  disclosures: string[];
  domains: string[];
  flags: string[];
  systemPermissions: string[];
  fileAccessSignals: string[];
  messageSignals: string[];
  customRuleHits: string[];
  scanTruncated: boolean;
  riskScore: number;
}

export interface CustomSecurityRule {
  name: string;
  pattern: string;
  severity: "high" | "medium" | "low";
  category: string;
  target: "project" | "extension" | "both";
}

export interface ProjectFinding {
  severity: "high" | "medium" | "low";
  category: string;
  filePath: string;
  detail: string;
  lineNumber?: number;
  snippet?: string;
}

export interface ProjectAnalysis {
  timestamp: string;
  rootPath: string;
  scannedFiles: number;
  excludedPaths: string[];
  riskScore: number;
  systemPermissions: string[];
  fileAccessSignals: string[];
  outboundDomains: string[];
  findings: ProjectFinding[];
}

export interface LlmInsight {
  timestamp: string;
  provider: "ollama";
  endpoint: string;
  model: string;
  summary: string;
  inputs: {
    projectFindings: number;
    extensionRisks: number;
    outboundEvents: number;
    messageAuditEntries: number;
  };
}

export interface MessageAuditEntry {
  timestamp: string;
  sourceType: "api" | "extension";
  sourceId: string;
  destination: string;
  status: "allowed" | "blocked" | "observed";
  summary: string;
  detail?: string;
}

export interface DiffEditSnapshot {
  filePath: string;
  before: string;
  after: string;
  timestamp: string;
}

export interface SafeAgentResult {
  planned: string[];
  diffPreview: string;
  applied: boolean;
  verifyNotes: string[];
  rollbackToken?: string;
}
