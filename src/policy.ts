import * as path from "path";
import * as vscode from "vscode";
import { CustomSecurityRule, TrustPolicy } from "./types";

const SCOPE_LOCKS_KEY = "scopeLocks";

export function getPolicy(context: vscode.ExtensionContext): TrustPolicy {
  const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
  const scopeLocks = context.globalState.get<string[]>(SCOPE_LOCKS_KEY, []);

  return {
    domainAllowlist: cfg.get<string[]>("domainAllowlist", []),
    domainDenylist: cfg.get<string[]>("domainDenylist", []),
    redactionPatterns: cfg.get<string[]>("redactionPatterns", []),
    privacyMode: cfg.get<boolean>("privacyMode", true),
    defaultModelProvider: cfg.get<"local" | "cloud">("defaultModelProvider", "local"),
    cloudEndpoint: cfg.get<string>("cloudEndpoint", "https://api.openai.com/v1/responses"),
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

export async function setScopeLocks(context: vscode.ExtensionContext, paths: string[]): Promise<void> {
  await context.globalState.update(SCOPE_LOCKS_KEY, paths);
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

function normalizeFsPath(input: string): string {
  return path.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
