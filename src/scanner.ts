import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import { getPolicy } from "./policy";
import { CustomSecurityRule, ExtensionRisk, MessageAuditEntry } from "./types";
import { compileUserRegex } from "./userRegex";

/** Files larger than this are not read, to bound memory and scan time. */
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

const DOMAIN_REGEX = /https?:\/\/([a-zA-Z0-9.-]+)(?:\/[\w\-./?%&=]*)?/g;
const FILE_ACCESS_HINTS = [/(?<![\w$)\]])\.env\b/g, /id_rsa|id_ed25519/g, /\/etc\//g, /\/var\//g, /\.ssh\//g, /readFileSync|readFile\(/g];
const SUSPICIOUS_CODE_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /process\.env/g, reason: "Reads env vars" },
  { regex: /(?<![\w$)\]])\.env\b/g, reason: "Touches .env-like content" },
  { regex: /readFileSync|readFile\(/g, reason: "Reads local files" },
  { regex: /writeFileSync|writeFile\(|appendFile\(/g, reason: "Writes local files" },
  { regex: /clipboard|vscode\.env\.clipboard/g, reason: "Reads clipboard" },
  { regex: /child_process|exec\(|spawn\(/g, reason: "Executes shell commands" },
  { regex: /fetch\(|axios\.|https?\.request\(/g, reason: "Makes network requests" },
  { regex: /Authorization\s*[:=]|Bearer\s+[A-Za-z0-9\-_.]+/g, reason: "Handles token-like strings" },
  { regex: /(?<![\w$)\]])\.git(?!\w)|\bgit\s+(status|diff|log|show)\b/g, reason: "Reads git metadata" }
];

export async function analyzeInstalledExtensions(context: vscode.ExtensionContext): Promise<ExtensionRisk[]> {
  const policy = getPolicy(context);
  const all = vscode.extensions.all;
  const risks: ExtensionRisk[] = [];
  const extensionRules = policy.customSecurityRules.filter((r) => r.target === "extension" || r.target === "both");
  const appRoot = normalizeForCompare(vscode.env.appRoot);

  for (const ext of all) {
    if (ext.id === context.extension.id) {
      continue;
    }

    const packageJson = ext.packageJSON as Record<string, unknown>;
    // Built-in extensions ship inside the VS Code install and never carry marketplace __metadata.
    const isBuiltin = isUnder(normalizeForCompare(ext.extensionPath), appRoot);
    const scans = await scanExtensionFiles(ext.extensionPath, policy.maxScanFilesPerExtension, extensionRules);
    const disclosures = buildDisclosures(packageJson, scans.patternReasons);
    const flags = buildRiskFlags(packageJson, ext.id, scans, Boolean(packageJson.__metadata) || isBuiltin);
    const domains = Array.from(scans.domains).sort();
    const systemPermissions = buildSystemPermissions(scans.patternReasons);
    const customRuleHits = Array.from(scans.customRuleHits);

    if (scans.minifiedFiles > 0) {
      disclosures.push("Ships bundled/minified code (harder to review by hand)");
    }
    const riskScore = scoreExtensionRisk({
      flags,
      domains: domains.length,
      disclosures: disclosures.length,
      systemPermissions: systemPermissions.length,
      customRuleHits: customRuleHits.length
    });

    risks.push({
      id: ext.id,
      displayName: asString(packageJson.displayName) || ext.id,
      publisher: asString(packageJson.publisher) || "unknown",
      version: asString(packageJson.version) || "unknown",
      fromMarketplace: Boolean(packageJson.__metadata),
      disclosures,
      domains,
      flags,
      systemPermissions,
      fileAccessSignals: Array.from(scans.fileAccessSignals).sort(),
      messageSignals: Array.from(scans.messageSignals).sort(),
      customRuleHits,
      scanTruncated: scans.truncated,
      riskScore
    });
  }

  return risks.sort((a, b) => b.riskScore - a.riskScore);
}

export function buildExtensionMessageAuditEntries(risks: ExtensionRisk[]): MessageAuditEntry[] {
  const timestamp = new Date().toISOString();
  return risks
    .filter((r) => r.messageSignals.length > 0 || r.domains.length > 0)
    .slice(0, 120)
    .map((r) => ({
      timestamp,
      sourceType: "extension" as const,
      sourceId: r.id,
      destination: r.domains.slice(0, 6).join(", ") || "local-only",
      status: "observed" as const,
      summary: "Detected message/API communication patterns",
      detail: `Signals: ${r.messageSignals.join(", ") || "-"}; Rules: ${r.customRuleHits.join(", ") || "-"}`
    }));
}

async function scanExtensionFiles(
  root: string,
  maxFiles: number,
  customRules: CustomSecurityRule[]
): Promise<{
  domains: Set<string>;
  patternReasons: Set<string>;
  obfuscatedHits: number;
  minifiedFiles: number;
  fileAccessSignals: Set<string>;
  messageSignals: Set<string>;
  customRuleHits: Set<string>;
  truncated: boolean;
}> {
  const domains = new Set<string>();
  const patternReasons = new Set<string>();
  const fileAccessSignals = new Set<string>();
  const messageSignals = new Set<string>();
  let obfuscatedHits = 0;
  let minifiedFiles = 0;
  const customRuleHits = new Set<string>();
  const files: string[] = [];
  const compiledRules = customRules
    .map((rule) => ({ rule, regex: compileUserRegex(rule.pattern) }))
    .filter((entry): entry is { rule: CustomSecurityRule; regex: RegExp } => entry.regex !== undefined);

  await walk(root, files, maxFiles);

  for (const file of files) {

    let text = "";
    try {
      const stat = await fs.stat(file);
      if (stat.size > MAX_SCAN_FILE_BYTES) {
        continue;
      }
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }

    // Long lines only mean the file was bundled or minified, which nearly every published
    // extension is. Obfuscation is judged on patterns that minifiers do not produce.
    const lines = text.split(/\r?\n/);
    if (lines.some((line) => line.length > 1500)) {
      minifiedFiles += 1;
    }
    if (looksObfuscated(text)) {
      obfuscatedHits += 1;
    }

    DOMAIN_REGEX.lastIndex = 0;
    let domainMatch: RegExpExecArray | null;
    while ((domainMatch = DOMAIN_REGEX.exec(text)) !== null) {
      domains.add(domainMatch[1].toLowerCase());
    }
    DOMAIN_REGEX.lastIndex = 0;

    for (const p of SUSPICIOUS_CODE_PATTERNS) {
      p.regex.lastIndex = 0;
      if (p.regex.test(text)) {
        patternReasons.add(p.reason);
      }
      p.regex.lastIndex = 0;
    }

    for (const pattern of FILE_ACCESS_HINTS) {
      pattern.lastIndex = 0;
      if (pattern.test(text)) {
        fileAccessSignals.add(path.basename(file));
      }
      pattern.lastIndex = 0;
    }

    if (/postMessage\(|send\(|emit\(/.test(text)) {
      messageSignals.add("Inter-process messaging");
    }
    if (/fetch\(|axios\.|https?\.request\(/.test(text)) {
      messageSignals.add("API call patterns");
    }
    if (/Authorization|Bearer\s+/i.test(text)) {
      messageSignals.add("Credential transport patterns");
    }

    for (const { rule, regex } of compiledRules) {
      regex.lastIndex = 0;
      if (regex.test(text)) {
        customRuleHits.add(`${rule.name} (${rule.severity})`);
      }
      regex.lastIndex = 0;
    }
  }

  return {
    domains,
    patternReasons,
    obfuscatedHits,
    minifiedFiles,
    fileAccessSignals,
    messageSignals,
    customRuleHits,
    truncated: files.length >= maxFiles
  };
}

/** Files an extension can execute or configure itself with. */
const EXTENSION_CODE_FILE = /\.(js|mjs|cjs|ts|mts|cts|json|yaml|yml|sh|bash|ps1|psm1|bat|cmd|py)$/i;

async function walk(dir: string, out: string[], max: number): Promise<void> {
  if (out.length >= max) {
    return;
  }

  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true })) as Array<{
      name: string;
      isDirectory: () => boolean;
      isFile: () => boolean;
    }>;
  } catch {
    return;
  }

  for (const entry of entries) {
    if (out.length >= max) {
      break;
    }

    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Hidden folders are scanned: they are a natural place to tuck code away.
      // Only bundled dependencies and VCS metadata are skipped.
      if (entry.name === "node_modules" || entry.name === ".git") {
        continue;
      }
      await walk(full, out, max);
    } else if (entry.isFile() && EXTENSION_CODE_FILE.test(entry.name)) {
      // Filtering before the cap keeps images and docs from using up the file budget.
      out.push(full);
    }
  }
}

function buildDisclosures(packageJson: Record<string, unknown>, patternReasons: Set<string>): string[] {
  const disclosures = new Set<string>();

  const activationEvents = Array.isArray(packageJson.activationEvents)
    ? (packageJson.activationEvents as string[])
    : [];
  if (activationEvents.some((e) => e === "*" || e === "onStartupFinished")) {
    disclosures.add("Always-on activation");
  }

  for (const reason of patternReasons) {
    disclosures.add(reason);
  }

  if (hasNested(packageJson, ["contributes", "commands"])) {
    disclosures.add("Registers executable editor commands");
  }

  if (hasNested(packageJson, ["contributes", "debuggers"])) {
    disclosures.add("Contributes debugger integrations");
  }

  if (hasNested(packageJson, ["contributes", "taskDefinitions"])) {
    disclosures.add("Contributes task execution definitions");
  }

  return Array.from(disclosures);
}

function buildSystemPermissions(patternReasons: Set<string>): string[] {
  const permissions = new Set<string>();

  if (patternReasons.has("Reads local files")) permissions.add("Read workspace files");
  if (patternReasons.has("Writes local files")) permissions.add("Write workspace files");
  if (patternReasons.has("Reads env vars")) permissions.add("Read environment variables");
  if (patternReasons.has("Executes shell commands")) permissions.add("Execute local shell commands");
  if (patternReasons.has("Makes network requests")) permissions.add("Send outbound network traffic");
  if (patternReasons.has("Reads clipboard")) permissions.add("Access clipboard");
  if (patternReasons.has("Reads git metadata")) permissions.add("Read git repository metadata");

  return Array.from(permissions);
}

const FLAG_IMPERSONATION = "Possible publisher impersonation pattern";
const FLAG_OBFUSCATED = "Obfuscated code patterns (hex identifiers, encoded eval or long escaped strings)";
const FLAG_EXFILTRATION = "Potential env-to-network exfiltration risk";
const FLAG_SHELL = "Can execute shell commands";
const FLAG_ALT_CHANNEL = "Uses alternative extension distribution channels; verify supply chain trust";
const FLAG_NON_MARKETPLACE = "Non-marketplace extension with code-execution/network signals; verify source trust";
const FLAG_TRUNCATED = "Scan truncated by file cap; review with a higher maxScanFilesPerExtension";
const FLAG_NON_PRODUCTION = "Non-production naming pattern";

/** Points per flag, by how strongly it suggests a malicious or tampered extension. */
const FLAG_WEIGHTS: Record<string, number> = {
  [FLAG_IMPERSONATION]: 40,
  [FLAG_OBFUSCATED]: 25,
  [FLAG_NON_MARKETPLACE]: 20,
  [FLAG_EXFILTRATION]: 15,
  [FLAG_SHELL]: 10,
  [FLAG_ALT_CHANNEL]: 8,
  [FLAG_NON_PRODUCTION]: 6,
  [FLAG_TRUNCATED]: 3
};

/**
 * 0-100. Flags carry most of the weight; capability signals add a little each, capped so a
 * large bundle that mentions many URLs or APIs cannot reach a high score on volume alone.
 */
export function scoreExtensionRisk(input: {
  flags: string[];
  domains: number;
  disclosures: number;
  systemPermissions: number;
  customRuleHits: number;
}): number {
  const flagPoints = input.flags.reduce((sum, flag) => sum + (FLAG_WEIGHTS[flag] ?? 10), 0);
  const signalPoints = Math.min(10, input.domains) + Math.min(8, input.disclosures * 2) + Math.min(8, input.systemPermissions * 2);
  return Math.min(100, flagPoints + signalPoints + input.customRuleHits * 8);
}

/** Patterns obfuscators produce and minifiers do not. */
export function looksObfuscated(text: string): boolean {
  const hexIdentifiers = text.match(/\b_0x[0-9a-f]{4,}\b/gi);
  if (hexIdentifiers && hexIdentifiers.length >= 20) {
    return true;
  }
  if (/(?:\\x[0-9a-f]{2}){40,}/i.test(text)) {
    return true;
  }
  if (/\b(?:eval|Function)\s*\(\s*(?:atob|Buffer\.from|unescape|decodeURIComponent)\s*\(/.test(text)) {
    return true;
  }
  return false;
}

function buildRiskFlags(
  packageJson: Record<string, unknown>,
  id: string,
  scan: { domains: Set<string>; patternReasons: Set<string>; obfuscatedHits: number; truncated: boolean },
  fromMarketplace: boolean
): string[] {
  const flags: string[] = [];
  const publisher = asString(packageJson.publisher).toLowerCase();
  const name = (asString(packageJson.displayName) || asString(packageJson.name)).toLowerCase();

  if (
    (name.includes("microsoft") || name.includes("github") || name.includes("openai")) &&
    !publisher.includes("microsoft") &&
    !publisher.includes("github") &&
    !publisher.includes("openai")
  ) {
    flags.push(FLAG_IMPERSONATION);
  }

  if (scan.obfuscatedHits > 0) {
    flags.push(FLAG_OBFUSCATED);
  }

  if (scan.patternReasons.has("Reads env vars") && scan.domains.size > 10) {
    flags.push(FLAG_EXFILTRATION);
  }

  if (scan.patternReasons.has("Executes shell commands")) {
    flags.push(FLAG_SHELL);
  }

  if (scan.domains.has("open-vsx.org")) {
    flags.push(FLAG_ALT_CHANNEL);
  }

  if (!fromMarketplace && scan.patternReasons.size > 0) {
    flags.push(FLAG_NON_MARKETPLACE);
  }

  if (scan.truncated) {
    flags.push(FLAG_TRUNCATED);
  }

  if (id.includes("sample") || id.includes("test")) {
    flags.push(FLAG_NON_PRODUCTION);
  }

  return flags;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hasNested(obj: Record<string, unknown>, pathKeys: string[]): boolean {
  let cur: unknown = obj;
  for (const key of pathKeys) {
    if (typeof cur !== "object" || cur === null || !(key in (cur as Record<string, unknown>))) {
      return false;
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  return true;
}

/** Resolved, forward-slashed, no trailing slash; lowercased only where the file system is case-insensitive. */
function normalizeForCompare(input: string): string {
  const normalized = path.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function isUnder(candidate: string, root: string): boolean {
  return root.length > 0 && (candidate === root || candidate.startsWith(`${root}/`));
}
