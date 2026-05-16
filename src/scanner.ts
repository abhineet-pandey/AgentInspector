import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import { getPolicy } from "./policy";
import { CustomSecurityRule, ExtensionRisk, MessageAuditEntry } from "./types";

const DOMAIN_REGEX = /https?:\/\/([a-zA-Z0-9.-]+)(?:\/[\w\-./?%&=]*)?/g;
const FILE_ACCESS_HINTS = [/\.env/g, /id_rsa|id_ed25519/g, /\/etc\//g, /\/var\//g, /\.ssh\//g, /readFileSync|readFile\(/g];
const SUSPICIOUS_CODE_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /process\.env/g, reason: "Reads env vars" },
  { regex: /\.env/g, reason: "Touches .env-like content" },
  { regex: /readFileSync|readFile\(/g, reason: "Reads local files" },
  { regex: /writeFileSync|writeFile\(|appendFile\(/g, reason: "Writes local files" },
  { regex: /clipboard|vscode\.env\.clipboard/g, reason: "Reads clipboard" },
  { regex: /child_process|exec\(|spawn\(/g, reason: "Executes shell commands" },
  { regex: /fetch\(|axios\.|https?\.request\(/g, reason: "Makes network requests" },
  { regex: /Authorization\s*[:=]|Bearer\s+[A-Za-z0-9\-_\.]+/g, reason: "Handles token-like strings" },
  { regex: /\.git|git\s+(status|diff|log|show)/g, reason: "Reads git metadata" }
];

export async function analyzeInstalledExtensions(context: vscode.ExtensionContext): Promise<ExtensionRisk[]> {
  const policy = getPolicy(context);
  const all = vscode.extensions.all;
  const risks: ExtensionRisk[] = [];

  for (const ext of all) {
    if (ext.id === context.extension.id) {
      continue;
    }

    const packageJson = ext.packageJSON as Record<string, unknown>;
    const scans = await scanExtensionFiles(ext.extensionPath, policy.maxScanFilesPerExtension);
    const disclosures = buildDisclosures(packageJson, scans.patternReasons);
    const flags = buildRiskFlags(packageJson, ext.id, scans, Boolean(packageJson.__metadata));
    const domains = Array.from(scans.domains).sort();
    const systemPermissions = buildSystemPermissions(scans.patternReasons);
    const customRuleHits = applyCustomRules(
      scans.fileText,
      policy.customSecurityRules.filter((r) => r.target === "extension" || r.target === "both")
    );

    const riskScore = Math.min(
      100,
      flags.length * 14 +
        domains.length * 2 +
        disclosures.length * 3 +
        systemPermissions.length * 2 +
        customRuleHits.length * 8 +
        (scans.truncated ? 4 : 0)
    );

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
  maxFiles: number
): Promise<{
  domains: Set<string>;
  patternReasons: Set<string>;
  obfuscatedHits: number;
  fileAccessSignals: Set<string>;
  messageSignals: Set<string>;
  fileText: string;
  truncated: boolean;
}> {
  const domains = new Set<string>();
  const patternReasons = new Set<string>();
  const fileAccessSignals = new Set<string>();
  const messageSignals = new Set<string>();
  let obfuscatedHits = 0;
  const files: string[] = [];
  let fileText = "";

  await walk(root, files, maxFiles, []);

  for (const file of files) {
    if (!/\.(js|mjs|cjs|ts|json|yaml|yml)$/i.test(file)) {
      continue;
    }

    let text = "";
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }

    fileText += `\n${text}`;

    const lines = text.split(/\r?\n/);
    if (lines.some((line) => line.length > 1500)) {
      obfuscatedHits += 1;
    }

    let domainMatch: RegExpExecArray | null;
    while ((domainMatch = DOMAIN_REGEX.exec(text)) !== null) {
      domains.add(domainMatch[1].toLowerCase());
    }
    DOMAIN_REGEX.lastIndex = 0;

    for (const p of SUSPICIOUS_CODE_PATTERNS) {
      if (p.regex.test(text)) {
        patternReasons.add(p.reason);
      }
      p.regex.lastIndex = 0;
    }

    for (const pattern of FILE_ACCESS_HINTS) {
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
  }

  return {
    domains,
    patternReasons,
    obfuscatedHits,
    fileAccessSignals,
    messageSignals,
    fileText,
    truncated: files.length >= maxFiles
  };
}

async function walk(dir: string, out: string[], max: number, exclusions: string[]): Promise<void> {
  if (out.length >= max) {
    return;
  }

  const normalizedDir = normalize(dir);
  if (exclusions.some((ex) => normalizedDir.startsWith(normalize(ex)))) {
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
      if (entry.name === "node_modules" || entry.name.startsWith(".")) {
        continue;
      }
      await walk(full, out, max, exclusions);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function buildDisclosures(packageJson: Record<string, unknown>, patternReasons: Set<string>): string[] {
  const disclosures = new Set<string>();

  const activationEvents = Array.isArray(packageJson.activationEvents)
    ? (packageJson.activationEvents as string[])
    : [];
  if (activationEvents.some((e) => e.includes("onStartupFinished") || e.includes("*"))) {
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
    flags.push("Possible publisher impersonation pattern");
  }

  if (scan.obfuscatedHits > 3) {
    flags.push("Obfuscated/minified bundle signals");
  }

  if (scan.patternReasons.has("Reads env vars") && scan.domains.size > 10) {
    flags.push("Potential env-to-network exfiltration risk");
  }

  if (scan.patternReasons.has("Executes shell commands")) {
    flags.push("Can execute shell commands");
  }

  if (scan.domains.has("open-vsx.org")) {
    flags.push("Uses alternative extension distribution channels; verify supply chain trust");
  }

  if (!fromMarketplace && scan.patternReasons.size > 0) {
    flags.push("Non-marketplace extension with code-execution/network signals; verify source trust");
  }

  if (scan.truncated) {
    flags.push("Scan truncated by file cap; review with a higher maxScanFilesPerExtension");
  }

  if (id.includes("sample") || id.includes("test")) {
    flags.push("Non-production naming pattern");
  }

  return flags;
}

function applyCustomRules(text: string, rules: CustomSecurityRule[]): string[] {
  const hits: string[] = [];
  for (const rule of rules) {
    let regex: RegExp;
    try {
      regex = new RegExp(rule.pattern, "g");
    } catch {
      continue;
    }
    if (regex.test(text)) {
      hits.push(`${rule.name} (${rule.severity})`);
    }
  }
  return hits;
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

function normalize(input: string): string {
  return input.replace(/\\/g, "/").toLowerCase();
}
