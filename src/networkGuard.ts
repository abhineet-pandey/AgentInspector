import * as vscode from "vscode";
import { appendMessageAuditEntry, appendOutboundEvent } from "./audit";
import { domainAllowed, getPolicy } from "./policy";
import { redactTextReversible } from "./redaction";

export async function guardedCloudCall(
  context: vscode.ExtensionContext,
  endpoint: string,
  prompt: string,
  apiKey?: string
): Promise<string> {
  const policy = getPolicy(context);
  // Reversible redaction: secrets go out as placeholders and are put back into the reply
  // locally, so the model's output never writes "[REDACTED]" over real values in the file.
  const redactResult = redactTextReversible(prompt, policy.redactionPatterns);
  const redactionCount = redactResult.count;
  const payloadBytes = Buffer.byteLength(redactResult.text, "utf8");
  const domainCheck = domainAllowed(endpoint, policy);

  if (!domainCheck.ok) {
    appendOutboundEvent(context, {
      timestamp: new Date().toISOString(),
      endpoint,
      provider: "cloud",
      payloadBytes,
      redactions: redactionCount,
      blocked: true,
      reason: domainCheck.reason
    });
    appendMessageAuditEntry(context, {
      timestamp: new Date().toISOString(),
      sourceType: "api",
      sourceId: "safe-agent-cloud",
      destination: endpoint,
      status: "blocked",
      summary: "Cloud API call blocked by domain policy",
      detail: domainCheck.reason
    });
    throw new Error(domainCheck.reason);
  }

  if (policy.privacyMode) {
    const pick = await vscode.window.showWarningMessage(
      `Privacy mode is ON. Send ${payloadBytes} bytes to ${new URL(endpoint).hostname}?`,
      { modal: true },
      "Allow Once",
      "Cancel"
    );
    if (pick !== "Allow Once") {
      appendOutboundEvent(context, {
        timestamp: new Date().toISOString(),
        endpoint,
        provider: "cloud",
        payloadBytes,
        redactions: redactionCount,
        blocked: true,
        reason: "Privacy mode blocked request"
      });
      appendMessageAuditEntry(context, {
        timestamp: new Date().toISOString(),
        sourceType: "api",
        sourceId: "safe-agent-cloud",
        destination: endpoint,
        status: "blocked",
        summary: "Cloud API call blocked by privacy mode",
        detail: "User canceled request in privacy mode prompt"
      });
      throw new Error("Cloud call canceled by privacy mode");
    }
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json"
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const body = JSON.stringify({
    model: policy.cloudModel,
    input: `Return only the updated file content for this request. No markdown and no commentary.\n${redactResult.text}`
  });

  const resp = await fetch(endpoint, {
    method: "POST",
    headers,
    body
  });

  appendOutboundEvent(context, {
    timestamp: new Date().toISOString(),
    endpoint,
    provider: "cloud",
    payloadBytes: Buffer.byteLength(body, "utf8"),
    redactions: redactionCount,
    blocked: false
  });
  appendMessageAuditEntry(context, {
    timestamp: new Date().toISOString(),
    sourceType: "api",
    sourceId: "safe-agent-cloud",
    destination: endpoint,
    status: "allowed",
    summary: "Cloud API request sent",
    detail: `Payload bytes: ${Buffer.byteLength(body, "utf8")}, redactions: ${redactionCount}`
  });

  if (!resp.ok) {
    throw new Error(`Cloud response error: ${resp.status} ${resp.statusText}`);
  }

  const json = (await resp.json()) as Record<string, unknown>;
  const outputText = extractOutputText(json);
  if (!outputText) {
    throw new Error("Cloud response missing text output in a supported format.");
  }

  return redactResult.restore(outputText);
}

function extractOutputText(json: Record<string, unknown>): string | undefined {
  if (typeof json.output_text === "string" && json.output_text.trim().length > 0) {
    return json.output_text;
  }

  const choices = json.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const message = (choice as Record<string, unknown>).message;
      if (typeof message !== "object" || message === null) continue;
      const content = (message as Record<string, unknown>).content;
      if (typeof content === "string" && content.trim().length > 0) {
        return content;
      }
    }
  }

  const output = json.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (typeof item !== "object" || item === null) continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (typeof c !== "object" || c === null) continue;
        const text = (c as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim().length > 0) {
          return text;
        }
      }
    }
  }

  return undefined;
}
