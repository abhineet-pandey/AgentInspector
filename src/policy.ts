import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { CustomSecurityRule, TrustPolicy } from "./types";
import { validateUserRegex } from "./userRegex";
import { DEFAULT_REDACTION_PATTERNS } from "./redaction";

/** Scope locks are absolute paths of one project, so they live in workspace state. */
const SCOPE_LOCKS_KEY = "scopeLocks";

export function getPolicy(context: vscode.ExtensionContext): TrustPolicy {
  const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
  const scopeLocks = getScopeLocks(context);

  return {
    domainAllowlist: cfg.get<string[]>("domainAllowlist", []),
    domainDenylist: cfg.get<string[]>("domainDenylist", []),
    redactionPatterns: cfg.get<string[]>("redactionPatterns", [...DEFAULT_REDACTION_PATTERNS]),
    privacyMode: cfg.get<boolean>("privacyMode", true),
    defaultModelProvider: cfg.get<"local" | "cloud">("defaultModelProvider", "local"),
    cloudEndpoint: cfg.get<string>("cloudEndpoint", "https://api.openai.com/v1/responses"),
    cloudModel: cfg.get<string>("cloudModel", "gpt-4.1-mini").trim() || "gpt-4.1-mini",
    localLlm: {
      provider: "ollama",
      endpoint: normalizeEndpoint(cfg.get<string>("ollamaEndpoint", "http://localhost:11434")),
      model: cfg.get<string>("ollamaModel", "llama3.1"),
      timeoutSeconds: Math.max(10, cfg.get<number>("ollamaTimeoutSeconds", 180))
    },
    maxScanFilesPerExtension: cfg.get<number>("maxScanFilesPerExtension", 120),
    maxProjectScanFiles: cfg.get<number>("maxProjectScanFiles", 3000),
    projectScanExclusions: cfg.get<string[]>("projectScanExclusions", []),
    customSecurityRules: parseCustomRules(cfg.get<unknown[]>("customSecurityRules", [])),
    scopeLocks
  };
}

function normalizeEndpoint(input: string): string {
  return input.replace(/\/+$/, "");
}

function parseCustomRules(input: unknown[]): CustomSecurityRule[] {
  const out: CustomSecurityRule[] = [];
  for (const raw of input) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const target = typeof obj.target === "string" ? obj.target : "both";
    const sev = typeof obj.severity === "string" ? obj.severity : "medium";
    if (
      typeof obj.name === "string" &&
      typeof obj.pattern === "string" &&
      // Rules typed straight into settings get the same checks as added or imported ones.
      !validateUserRegex(obj.pattern) &&
      typeof obj.category === "string" &&
      (target === "project" || target === "extension" || target === "both") &&
      (sev === "high" || sev === "medium" || sev === "low")
    ) {
      out.push({
        name: obj.name,
        pattern: obj.pattern,
        category: obj.category,
        severity: sev,
        target
      });
    }
  }
  return out;
}

export function getScopeLocks(context: vscode.ExtensionContext): string[] {
  return context.workspaceState.get<string[]>(SCOPE_LOCKS_KEY, []);
}

export async function setScopeLocks(context: vscode.ExtensionContext, paths: string[]): Promise<void> {
  await context.workspaceState.update(SCOPE_LOCKS_KEY, paths);
}

export function domainAllowed(url: string, policy: TrustPolicy): { ok: boolean; reason?: string } {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return { ok: false, reason: "Invalid endpoint URL" };
  }

  const denied = policy.domainDenylist.some((d) => host === d || host.endsWith(`.${d}`));
  if (denied) {
    return { ok: false, reason: `Domain denied by policy: ${host}` };
  }

  if (policy.domainAllowlist.length > 0) {
    const allowed = policy.domainAllowlist.some((d) => host === d || host.endsWith(`.${d}`));
    if (!allowed) {
      return { ok: false, reason: `Domain not in allowlist: ${host}` };
    }
  }

  return { ok: true };
}

export function pathWithinScope(filePath: string, policy: TrustPolicy): boolean {
  if (policy.scopeLocks.length === 0) {
    return true;
  }

  const target = normalizeFsPath(filePath);
  return policy.scopeLocks.some((root) => {
    const base = normalizeFsPath(root);
    return target === base || target.startsWith(`${base}/`);
  });
}

/**
 * Real path with forward slashes and no trailing slash, so a symlink inside an allowed
 * folder that points outside it is judged by where it really leads. Case is folded only
 * on platforms whose default file systems are case-insensitive.
 */
function normalizeFsPath(input: string): string {
  const normalized = resolveRealPath(input).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

/**
 * fs.realpathSync.native of `input`; for a path that does not exist yet (a file about to
 * be created), the real path of its nearest existing ancestor plus the remaining segments.
 */
function resolveRealPath(input: string): string {
  const resolved = path.resolve(input);
  const remaining: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...remaining);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      remaining.unshift(path.basename(current));
      current = parent;
    }
  }
}
