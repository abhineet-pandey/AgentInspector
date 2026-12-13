import * as vscode from "vscode";
import { appendMessageAuditEntry, appendOutboundEvent } from "./audit";
import { domainAllowed, getPolicy } from "./policy";
import { redactText } from "./redaction";
import { ExtensionRisk, LlmInsight, MessageAuditEntry, OutboundEvent, ProjectAnalysis } from "./types";

interface OllamaTagResponse {
  models?: Array<{ name?: string; model?: string }>;
}

interface OllamaGenerateResponse {
  response?: string;
  error?: string;
}

export async function configureLocalLlm(context: vscode.ExtensionContext): Promise<boolean> {
  const cfg = vscode.workspace.getConfiguration("aiTrustLayer");
  const current = getPolicy(context).localLlm;
  const endpointPick = await vscode.window.showQuickPick(
    [
      {
        label: current.endpoint,
        description: "Current Ollama server",
        endpoint: current.endpoint
      },
      {
        label: "http://localhost:11434",
        description: "Default local Ollama server",
        endpoint: "http://localhost:11434"
      },
      {
        label: "Custom server...",
        description: "Enter another Ollama-compatible URL",
        endpoint: ""
      }
    ],
    {
      title: "Select Local LLM Server",
      placeHolder: "Choose where Agent Inspector should send local analysis requests"
    }
  );

  if (!endpointPick) {
    return false;
  }

  let endpoint = endpointPick.endpoint;
  if (!endpoint) {
    const customEndpoint = await vscode.window.showInputBox({
      title: "Local LLM Server",
      prompt: "Ollama server URL",
      value: current.endpoint,
      ignoreFocusOut: true,
      validateInput: validateEndpoint
    });
    if (!customEndpoint) {
      return false;
    }
    endpoint = customEndpoint;
  }

  if (!endpoint) {
    return false;
  }

  const normalizedEndpoint = endpoint.replace(/\/+$/, "");
  const policy = getPolicy(context);
  const endpointVerdict = localEndpointAllowed(normalizedEndpoint, policy);
  if (!endpointVerdict.ok) {
    void vscode.window.showErrorMessage(`Agent Inspector: ${endpointVerdict.reason || "This endpoint is blocked by the domain policy"}.`);
    return false;
  }
  let model = await pickOllamaModel(normalizedEndpoint, current.model, policy);
  if (!model) {
    model = await vscode.window.showInputBox({
      title: "Local LLM Model",
      prompt: "Ollama model name",
      value: current.model,
      ignoreFocusOut: true
    });
  }

  if (!model) {
    return false;
  }

  await cfg.update("ollamaEndpoint", normalizedEndpoint, vscode.ConfigurationTarget.Global);
  await cfg.update("ollamaModel", model, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(`Local LLM set to ${model} at ${normalizedEndpoint}.`);
  return true;
}

export async function generateLlmInsight(
  context: vscode.ExtensionContext,
  project: ProjectAnalysis | undefined,
  risks: ExtensionRisk[],
  events: OutboundEvent[],
  messageAudit: MessageAuditEntry[]
): Promise<LlmInsight> {
  return generateLocalInsightFromPayload(context, "Agent Inspector Trust Layer Results", {
    project: buildProjectSummary(project),
    extensions: risks.slice(0, 20).map((risk) => ({
      extension: risk.displayName,
      id: risk.id,
      riskScore: risk.riskScore,
      systemPermissions: risk.systemPermissions,
      fileAccessSignals: risk.fileAccessSignals.slice(0, 8),
      messageSignals: risk.messageSignals,
      domains: risk.domains.slice(0, 8),
      flags: risk.flags.slice(0, 8)
    })),
    outboundEvents: events.slice(0, 20).map((event) => ({
      time: event.timestamp,
      provider: event.provider,
      endpoint: event.endpoint,
      blocked: event.blocked,
      reason: event.reason
    })),
    messageAudit: messageAudit.slice(0, 20).map((entry) => ({
      time: entry.timestamp,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      destination: entry.destination,
      status: entry.status,
      summary: entry.summary,
      detail: entry.detail
    }))
  }, {
    projectFindings: project?.findings.length ?? 0,
    extensionRisks: risks.length,
    outboundEvents: events.length,
    messageAuditEntries: messageAudit.length
  });
}

export async function generateLocalInsightFromPayload(
  context: vscode.ExtensionContext,
  title: string,
  payload: unknown,
  counts: LlmInsight["inputs"]
): Promise<LlmInsight> {
  const policy = getPolicy(context);
  const selected = getConfiguredLocalLlm(policy.localLlm.endpoint, policy.localLlm.model);
  const prompt = buildInsightPrompt(title, payload);
  const redacted = redactText(prompt, policy.redactionPatterns);
  const body = JSON.stringify({
    model: selected.model,
    prompt: redacted.text,
    stream: false,
    options: {
      temperature: 0.2
    }
  });

  const endpoint = `${selected.endpoint}/api/generate`;
  const payloadBytes = Buffer.byteLength(body, "utf8");
  const redactionCount = redacted.redactions.reduce((sum, item) => sum + item.count, 0);
  const logEvent = (blocked: boolean, reason: string): void => {
    appendOutboundEvent(context, {
      timestamp: new Date().toISOString(),
      endpoint,
      provider: "local",
      payloadBytes,
      redactions: redactionCount,
      blocked,
      reason
    });
  };

  const verdict = localEndpointAllowed(endpoint, policy);
  if (!verdict.ok) {
    logEvent(true, verdict.reason || "Blocked by domain policy");
    throw new Error(`Local LLM call blocked: ${verdict.reason || "domain policy"}.`);
  }

  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    }, policy.localLlm.timeoutSeconds * 1000);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent(false, `Local Ollama analysis failed: ${message}`);
    throw new Error(`Could not reach the local LLM at ${selected.endpoint}: ${message}`);
  }

  logEvent(false, response.ok ? "Local Ollama analysis" : `Local Ollama analysis failed: HTTP ${response.status}`);

  if (!response.ok) {
    let detail = "";
    try {
      detail = ((await response.json()) as OllamaGenerateResponse).error || "";
    } catch {
      // No JSON body.
    }
    if (response.status === 404 && /model/i.test(detail)) {
      throw new Error(`The model "${selected.model}" is not installed in Ollama. Run "Agent Inspector: Configure Local LLM" to pick an installed model, or run "ollama pull ${selected.model}".`);
    }
    throw new Error(`Ollama responded with ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}.`);
  }

  const json = (await response.json()) as OllamaGenerateResponse;
  if (json.error) {
    throw new Error(json.error);
  }

  const summary = (json.response || "").trim();
  if (!summary) {
    throw new Error("Ollama returned an empty analysis.");
  }

  appendMessageAuditEntry(context, {
    timestamp: new Date().toISOString(),
    sourceType: "api",
    sourceId: "local-llm-analysis",
    destination: endpoint,
    status: "observed",
    summary: "Local LLM generated a human-readable scan explanation",
    detail: `Model: ${selected.model}; project findings: ${counts.projectFindings}; extension risks: ${counts.extensionRisks}`
  });

  return {
    timestamp: new Date().toISOString(),
    provider: "ollama",
    endpoint: selected.endpoint,
    model: selected.model,
    summary,
    inputs: {
      ...counts
    }
  };
}

/**
 * The denylist always applies. The allowlist is written for cloud endpoints, so a
 * loopback Ollama server is not blocked just because localhost is missing from it.
 */
function localEndpointAllowed(url: string, policy: ReturnType<typeof getPolicy>): { ok: boolean; reason?: string } {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return { ok: false, reason: "Invalid endpoint URL" };
  }
  const loopback = host === "localhost" || host === "::1" || /^127\./.test(host);
  if (!loopback) {
    return domainAllowed(url, policy);
  }
  const denied = policy.domainDenylist.some((d) => host === d || host.endsWith(`.${d}`));
  return denied ? { ok: false, reason: `Domain denied by policy: ${host}` } : { ok: true };
}

function getConfiguredLocalLlm(
  endpoint: string,
  model: string
): { endpoint: string; model: string } {
  const normalizedEndpoint = endpoint.replace(/\/+$/, "");
  const trimmedModel = model.trim();
  if (!normalizedEndpoint || !trimmedModel) {
    throw new Error("Select a local LLM server and model before running analysis.");
  }
  return { endpoint: normalizedEndpoint, model: trimmedModel };
}

async function pickOllamaModel(endpoint: string, currentModel: string, policy: ReturnType<typeof getPolicy>): Promise<string | undefined> {
  if (!localEndpointAllowed(endpoint, policy).ok) {
    return undefined;
  }
  try {
    const response = await fetchWithTimeout(`${endpoint}/api/tags`, { method: "GET" }, 3500);
    if (!response.ok) {
      return undefined;
    }
    const json = (await response.json()) as OllamaTagResponse;
    const models = (json.models || [])
      .map((model) => model.name || model.model)
      .filter((name): name is string => Boolean(name));
    if (models.length === 0) {
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(models, {
      title: "Local LLM Model",
      placeHolder: currentModel
    });
    return picked;
  } catch {
    return undefined;
  }
}

function validateEndpoint(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? undefined : "Use http or https.";
  } catch {
    return "Enter a valid URL, for example http://localhost:11434.";
  }
}

function buildProjectSummary(project: ProjectAnalysis | undefined): unknown {
  return project
    ? {
        rootPath: project.rootPath,
        scannedFiles: project.scannedFiles,
        riskScore: project.riskScore,
        systemPermissions: project.systemPermissions,
        outboundDomains: project.outboundDomains.slice(0, 20),
        topFindings: project.findings.slice(0, 35).map((finding) => ({
          severity: finding.severity,
          category: finding.category,
          filePath: finding.filePath,
          lineNumber: finding.lineNumber,
          detail: finding.detail
        }))
      }
    : { note: "No project scan has been run yet." };
}

function buildInsightPrompt(title: string, payload: unknown): string {
  return [
    `You are helping a developer understand ${title}.`,
    "Give a clear local final verdict plus practical suggestions to correct issues where needed. Avoid alarmism.",
    "Return concise markdown with these sections: Final verdict, Highest priority risks, What looks normal, Suggested corrections.",
    "Mention uncertainty when a signal is pattern-based rather than confirmed behavior.",
    "Do not invent files, domains, or capabilities not present in the JSON.",
    "",
    JSON.stringify(payload, null, 2)
  ].join("\n");
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 180000
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(
        `Local Ollama analysis timed out after ${Math.round(timeoutMs / 1000)} seconds. ` +
          "The model may still be loading or the prompt may be too large; try again or increase aiTrustLayer.ollamaTimeoutSeconds."
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof DOMException && error.name === "AbortError" ||
    error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"))
  );
}
