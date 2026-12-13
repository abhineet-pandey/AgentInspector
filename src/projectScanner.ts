import * as fs from "fs/promises";
import * as path from "path";
import { CustomSecurityRule, ProjectAnalysis, ProjectFinding } from "./types";
import { compileUserRegex } from "./userRegex";

const DOMAIN_REGEX = /https?:\/\/([a-zA-Z0-9.-]+)(?:\/[\w\-./?%&=]*)?/g;

/** Files larger than this are not read, to bound memory and scan time. */
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

const FINDING_PATTERNS: Array<{ regex: RegExp; severity: "high" | "medium" | "low"; category: string; detail: string }> = [
  { regex: /process\.env/g, severity: "medium", category: "Env Access", detail: "Reads environment variables" },
  { regex: /child_process|exec\(|spawn\(/g, severity: "high", category: "Shell", detail: "Executes shell commands" },
  { regex: /fetch\(|axios\.|https?\.request\(/g, severity: "medium", category: "Network", detail: "Sends outbound network traffic" },
  { regex: /readFileSync|readFile\(/g, severity: "low", category: "File Read", detail: "Reads project files" },
  { regex: /writeFileSync|writeFile\(|appendFile\(/g, severity: "medium", category: "File Write", detail: "Writes project files" },
  { regex: /vscode\.env\.clipboard|clipboard/g, severity: "medium", category: "Clipboard", detail: "Accesses clipboard data" },
  { regex: /\.git\/|\bgit\s+(status|diff|log|show)\b/g, severity: "low", category: "Git", detail: "Reads git metadata" },
  { regex: /\/etc\/|\/var\/|\/proc\/|\.ssh\//g, severity: "high", category: "System Path", detail: "References sensitive system paths" },
  { regex: /sudo\s+|chmod\s+|chown\s+/g, severity: "high", category: "Privilege", detail: "Uses privileged command patterns" },
  {
    // Requires an actual quoted literal of 8+ chars, so type declarations (`token: string`)
    // and lookups (`apiKey = config.get(...)`) are not flagged. The optional quote after the
    // name also covers JSON/YAML keys such as "token": "...".
    regex: /\b(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["'][^"'\s]{8,}["']/gi,
    severity: "high",
    category: "Secrets",
    detail: "Contains secret-like assignments"
  }
];

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "token.json",
  "service-account.json"
]);
const DOTENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"]);

const TEXT_EXTENSION_REGEX =
  /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|rb|go|java|kt|kts|scala|cs|php|rs|swift|c|h|cpp|hpp|m|sh|bash|zsh|ps1|bat|cmd|json|jsonc|yaml|yml|toml|ini|cfg|conf|env|properties|xml|gradle|tf|tfvars|sql|md|txt)$/i;

export async function scanProjectTarget(
  targetPath: string,
  maxFiles: number,
  exclusions: string[],
  customRules: CustomSecurityRule[] = []
): Promise<ProjectAnalysis> {
  const files: string[] = [];
  const excluded = exclusions.map(normalizeFsPath);
  let targetStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    targetStat = await fs.stat(targetPath);
  } catch (error) {
    throw new Error(`Cannot read scan target ${targetPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (targetStat.isFile()) {
    if (!isExcluded(targetPath, excluded)) {
      files.push(targetPath);
    }
  } else {
    await walk(targetPath, files, maxFiles, excluded);
  }

  const projectRules = customRules
    .filter((r) => r.target === "project" || r.target === "both")
    .map((rule) => ({ rule, regex: compileUserRegex(rule.pattern) }))
    .filter((entry): entry is { rule: CustomSecurityRule; regex: RegExp } => entry.regex !== undefined);

  const findings: ProjectFinding[] = [];
  const domains = new Set<string>();
  const permissionSet = new Set<string>();
  const fileAccessSignals = new Set<string>();

  for (const filePath of files) {
    const basename = path.basename(filePath).toLowerCase();
    if (isSensitiveFileName(basename)) {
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
      const stat = await fs.stat(filePath);
      if (stat.size > MAX_SCAN_FILE_BYTES) {
        continue;
      }
      text = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }

    DOMAIN_REGEX.lastIndex = 0;
    let domainMatch: RegExpExecArray | null;
    while ((domainMatch = DOMAIN_REGEX.exec(text)) !== null) {
      domains.add(domainMatch[1].toLowerCase());
    }
    DOMAIN_REGEX.lastIndex = 0;

    for (const pattern of FINDING_PATTERNS) {
      pattern.regex.lastIndex = 0;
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

    for (const { rule, regex } of projectRules) {
      regex.lastIndex = 0;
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
      regex.lastIndex = 0;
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

/** Dependency, build-output, cache and VCS folders: large, generated, and not the project's own code. */
const SKIPPED_DIRECTORIES = new Set([
  "node_modules", "bower_components", "jspm_packages",
  ".git", ".hg", ".svn",
  ".next", ".nuxt", ".svelte-kit", ".angular", ".turbo", ".parcel-cache", ".cache",
  "dist", "build", "out", "coverage", ".nyc_output",
  ".venv", "venv", "__pycache__", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".gradle", ".idea", ".terraform", "target"
]);

async function walk(dir: string, out: string[], max: number, exclusions: string[]): Promise<void> {
  if (out.length >= max) {
    return;
  }

  if (isExcluded(dir, exclusions)) {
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
      if (SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      await walk(full, out, max, exclusions);
    } else if (entry.isFile()) {
      // Only files that will be read count toward the cap.
      if (isTextCandidate(full) && !isExcluded(full, exclusions)) {
        out.push(full);
      }
    }
  }
}

/** True when `fsPath` is one of the (already normalized) exclusions or lies under one. */
function isExcluded(fsPath: string, normalizedExclusions: string[]): boolean {
  if (normalizedExclusions.length === 0) {
    return false;
  }
  const norm = normalizeFsPath(fsPath);
  return normalizedExclusions.some((ex) => norm === ex || norm.startsWith(`${ex}/`));
}

function isSensitiveFileName(basename: string): boolean {
  const name = basename.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(name)) {
    return true;
  }
  if (name.startsWith(".env.") && !DOTENV_TEMPLATE_NAMES.has(name)) {
    return true;
  }
  return SENSITIVE_EXTENSIONS.has(path.extname(name));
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
  const normalized = path.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "");
  // Windows and (by default) macOS file systems are case-insensitive; Linux is not.
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function severityRank(level: "high" | "medium" | "low"): number {
  if (level === "high") return 3;
  if (level === "medium") return 2;
  return 1;
}

function isTextCandidate(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  return TEXT_EXTENSION_REGEX.test(base);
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
