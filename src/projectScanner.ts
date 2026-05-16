import * as fs from "fs/promises";
import * as path from "path";
import { CustomSecurityRule, ProjectAnalysis, ProjectFinding } from "./types";

const DOMAIN_REGEX = /https?:\/\/([a-zA-Z0-9.-]+)(?:\/[\w\-./?%&=]*)?/g;

const FINDING_PATTERNS: Array<{ regex: RegExp; severity: "high" | "medium" | "low"; category: string; detail: string }> = [
  { regex: /process\.env/g, severity: "medium", category: "Env Access", detail: "Reads environment variables" },
  { regex: /child_process|exec\(|spawn\(/g, severity: "high", category: "Shell", detail: "Executes shell commands" },
  { regex: /fetch\(|axios\.|https?\.request\(/g, severity: "medium", category: "Network", detail: "Sends outbound network traffic" },
  { regex: /readFileSync|readFile\(/g, severity: "low", category: "File Read", detail: "Reads project files" },
  { regex: /writeFileSync|writeFile\(|appendFile\(/g, severity: "medium", category: "File Write", detail: "Writes project files" },
  { regex: /vscode\.env\.clipboard|clipboard/g, severity: "medium", category: "Clipboard", detail: "Accesses clipboard data" },
  { regex: /\.git|git\s+(status|diff|log|show)/g, severity: "low", category: "Git", detail: "Reads git metadata" },
  { regex: /\/etc\/|\/var\/|\/proc\/|\.ssh\//g, severity: "high", category: "System Path", detail: "References sensitive system paths" },
  { regex: /sudo\s+|chmod\s+|chown\s+/g, severity: "high", category: "Privilege", detail: "Uses privileged command patterns" },
  { regex: /api[_-]?key\s*[:=]|token\s*[:=]|secret\s*[:=]/gi, severity: "high", category: "Secrets", detail: "Contains secret-like assignments" }
];

const SENSITIVE_FILE_NAMES = [".env", ".npmrc", "id_rsa", "id_ed25519", "credentials", "secrets", "token"];

export async function scanProjectTarget(
  targetPath: string,
  maxFiles: number,
  exclusions: string[],
  customRules: CustomSecurityRule[] = []
): Promise<ProjectAnalysis> {
  const files: string[] = [];
  const excluded = exclusions.map(normalizeFsPath);
  const normalizedTarget = normalizeFsPath(targetPath);
  const targetStat = await fs.stat(targetPath);

  if (targetStat.isFile()) {
    const isExcluded = excluded.some((ex) => normalizedTarget === ex || normalizedTarget.startsWith(`${ex}/`));
    if (!isExcluded) {
      files.push(targetPath);
    }
  } else {
    await walk(targetPath, files, maxFiles, excluded);
  }

  const findings: ProjectFinding[] = [];
  const domains = new Set<string>();
  const permissionSet = new Set<string>();
  const fileAccessSignals = new Set<string>();

  for (const filePath of files) {
    const basename = path.basename(filePath).toLowerCase();
    if (SENSITIVE_FILE_NAMES.some((name) => basename.includes(name))) {
      findings.push({
        severity: "high",
        category: "Sensitive File",
        filePath,
        detail: "Sensitive file discovered in scan scope",
        snippet: basename
      });
      permissionSet.add("Read potentially sensitive project secrets");
    }

    if (!isTextCandidate(filePath)) {
      continue;
    }

    let text = "";
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }

    let domainMatch: RegExpExecArray | null;
    while ((domainMatch = DOMAIN_REGEX.exec(text)) !== null) {
      domains.add(domainMatch[1].toLowerCase());
    }
    DOMAIN_REGEX.lastIndex = 0;

    for (const pattern of FINDING_PATTERNS) {
      if (pattern.regex.test(text)) {
        const context = extractMatchContext(text, pattern.regex);
        findings.push({
          severity: pattern.severity,
          category: pattern.category,
          filePath,
          detail: pattern.detail,
          lineNumber: context.lineNumber,
          snippet: context.snippet
        });
        mapPatternToPermission(pattern.category, permissionSet, fileAccessSignals, filePath);
      }
      pattern.regex.lastIndex = 0;
    }

    for (const rule of customRules.filter((r) => r.target === "project" || r.target === "both")) {
      let regex: RegExp;
      try {
        regex = new RegExp(rule.pattern, "g");
      } catch {
        continue;
      }
      if (regex.test(text)) {
        const context = extractMatchContext(text, regex);
        findings.push({
          severity: rule.severity,
          category: rule.category || "Custom Rule",
          filePath,
          detail: `Custom rule matched: ${rule.name}`,
          lineNumber: context.lineNumber,
          snippet: context.snippet
        });
      }
    }
  }

  const severityWeight = findings.reduce((sum, f) => {
    if (f.severity === "high") return sum + 8;
    if (f.severity === "medium") return sum + 4;
    return sum + 1;
  }, 0);

  const riskScore = Math.min(100, severityWeight + domains.size);

  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

  return {
    timestamp: new Date().toISOString(),
    rootPath: targetPath,
    scannedFiles: files.length,
    excludedPaths: exclusions,
    riskScore,
    systemPermissions: Array.from(permissionSet).sort(),
    fileAccessSignals: Array.from(fileAccessSignals).sort(),
    outboundDomains: Array.from(domains).sort(),
    findings: findings.slice(0, 400)
  };
}

export async function scanProjectFolder(
  rootPath: string,
  maxFiles: number,
  exclusions: string[],
  customRules: CustomSecurityRule[] = []
): Promise<ProjectAnalysis> {
  return scanProjectTarget(rootPath, maxFiles, exclusions, customRules);
}

async function walk(dir: string, out: string[], max: number, exclusions: string[]): Promise<void> {
  if (out.length >= max) {
    return;
  }

  const norm = normalizeFsPath(dir);
  if (exclusions.some((ex) => norm === ex || norm.startsWith(`${ex}/`))) {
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
      if (["node_modules", ".git", ".next", "dist", "build"].includes(entry.name)) {
        continue;
      }
      await walk(full, out, max, exclusions);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function mapPatternToPermission(
  category: string,
  permissions: Set<string>,
  fileAccessSignals: Set<string>,
  filePath: string
): void {
  const fileName = path.basename(filePath);
  if (["File Read", "Sensitive File"].includes(category)) {
    permissions.add("Read project files and folders");
    fileAccessSignals.add(fileName);
  }
  if (category === "File Write") {
    permissions.add("Write/modify project files");
    fileAccessSignals.add(fileName);
  }
  if (category === "Env Access") {
    permissions.add("Read environment variables");
  }
  if (category === "Shell") {
    permissions.add("Execute local shell commands");
  }
  if (category === "Network") {
    permissions.add("Send outbound network traffic");
  }
  if (category === "Clipboard") {
    permissions.add("Access clipboard data");
  }
  if (category === "Git") {
    permissions.add("Read git metadata and diffs");
  }
  if (category === "System Path") {
    permissions.add("Reference system-level directories");
  }
  if (category === "Privilege") {
    permissions.add("Use privileged command patterns");
  }
}

function normalizeFsPath(input: string): string {
  return path.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function severityRank(level: "high" | "medium" | "low"): number {
  if (level === "high") return 3;
  if (level === "medium") return 2;
  return 1;
}

function isTextCandidate(filePath: string): boolean {
  return /\.(ts|js|mjs|cjs|json|yaml|yml|py|java|go|rb|sh|bash|zsh|ps1|toml|ini|cfg|env|md|txt)$/i.test(filePath);
}

function extractMatchContext(text: string, regex: RegExp): { lineNumber?: number; snippet?: string } {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const localRegex = new RegExp(regex.source, flags);
  const match = localRegex.exec(text);
  if (!match || typeof match.index !== "number") {
    return {};
  }

  const before = text.slice(0, match.index);
  const lineNumber = before.split(/\r?\n/).length;
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, lineNumber - 2);
  const end = Math.min(lines.length, lineNumber + 1);
  const snippet = lines.slice(start, end).join("\n");

  return { lineNumber, snippet };
}
