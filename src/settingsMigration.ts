import * as vscode from "vscode";

/**
 * Several settings are now read only from user (or remote machine) settings, so that a
 * repository's .vscode/settings.json cannot weaken Agent Inspector's protections. Older
 * versions wrote some of them to workspace settings, where they are now silently ignored.
 * This tells the user once per workspace which values are ignored and, for settings that
 * do not lower protection, offers to copy them to user settings after showing the values.
 */

/** Ignored in workspace settings; can be copied to user settings at the user's request. */
const COPYABLE_KEYS = [
  "aiTrustLayer.ollamaEndpoint",
  "aiTrustLayer.ollamaModel",
  "aiTrustLayer.projectScanExclusions",
  "agentInspector.usageFiles"
];

/** Ignored in workspace settings on purpose: a repository must not be able to change them. */
const PROTECTED_KEYS = [
  "aiTrustLayer.privacyMode",
  "aiTrustLayer.domainAllowlist",
  "aiTrustLayer.domainDenylist",
  "aiTrustLayer.redactionPatterns",
  "aiTrustLayer.defaultModelProvider",
  "aiTrustLayer.cloudEndpoint",
  "aiTrustLayer.cloudModel",
  "aiTrustLayer.maxScanFilesPerExtension",
  "aiTrustLayer.maxProjectScanFiles",
  "agentInspector.antigravityStatusApiPath"
];

const NOTICE_STATE_KEY = "ignoredWorkspaceSettingsNotice";

export async function checkIgnoredWorkspaceSettings(context: vscode.ExtensionContext): Promise<void> {
  const found = await readWorkspaceValues([...COPYABLE_KEYS, ...PROTECTED_KEYS]);
  if (found.size === 0) {
    return;
  }

  const copyable = COPYABLE_KEYS.filter((key) => found.has(key));
  const canCopy = copyable.length > 0 && vscode.workspace.isTrusted;
  // Shown again if the values change, or once copying becomes possible after trusting.
  const fingerprint = JSON.stringify([canCopy, [...found.entries()].sort(([a], [b]) => a.localeCompare(b))]);
  if (context.workspaceState.get<string>(NOTICE_STATE_KEY) === fingerprint) {
    return;
  }

  const protectedKeys = PROTECTED_KEYS.filter((key) => found.has(key));
  const describe = (key: string): string => `• ${key} = ${truncate(JSON.stringify(found.get(key)))}`;

  const lines = [
    "This workspace's settings contain values that Agent Inspector now reads only from your user settings, so they are ignored here."
  ];
  if (protectedKeys.length > 0) {
    lines.push("", "Ignored for your protection (a repository could use these to weaken privacy):", ...protectedKeys.map(describe));
  }
  if (copyable.length > 0) {
    lines.push("", "Ignored, but safe to keep if you set them yourself:", ...copyable.map(describe));
  }

  if (copyable.length > 0) {
    lines.push(
      "",
      canCopy
        ? "Copy these values to your user settings? Only do this if you set them yourself."
        : "Trust this workspace to copy these values to your user settings."
    );
  }

  const copyLabel = "Copy to User Settings";
  const pick = await vscode.window.showWarningMessage(
    "Agent Inspector: some workspace settings are ignored",
    { modal: true, detail: lines.join("\n") },
    ...(canCopy ? [copyLabel] : []),
    "OK"
  );

  if (pick === copyLabel) {
    for (const key of copyable) {
      const dot = key.indexOf(".");
      await vscode.workspace
        .getConfiguration(key.slice(0, dot))
        .update(key.slice(dot + 1), found.get(key), vscode.ConfigurationTarget.Global);
    }
    vscode.window.showInformationMessage(`Copied ${copyable.length} setting(s) to your user settings.`);
  }

  await context.workspaceState.update(NOTICE_STATE_KEY, fingerprint);
}

/**
 * Values for `keys` in the workspace's own settings files. Read from disk because VS Code
 * drops machine-scoped keys when it loads workspace settings, so inspect() cannot see them.
 */
async function readWorkspaceValues(keys: string[]): Promise<Map<string, unknown>> {
  const found = new Map<string, unknown>();
  const sources: Array<{ uri: vscode.Uri; nested?: string }> = [];

  for (const folder of vscode.workspace.workspaceFolders || []) {
    sources.push({ uri: vscode.Uri.joinPath(folder.uri, ".vscode", "settings.json") });
  }
  const workspaceFile = vscode.workspace.workspaceFile;
  if (workspaceFile && workspaceFile.scheme === "file") {
    sources.push({ uri: workspaceFile, nested: "settings" });
  }

  for (const source of sources) {
    let settings: Record<string, unknown> | undefined;
    try {
      const raw = new TextDecoder("utf-8").decode(await vscode.workspace.fs.readFile(source.uri));
      const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
      const value = source.nested ? parsed[source.nested] : parsed;
      settings = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
    } catch {
      continue; // missing or unparsable settings file
    }
    if (!settings) {
      continue;
    }

    for (const key of keys) {
      const dot = key.indexOf(".");
      const section = settings[key.slice(0, dot)];
      const value = key in settings
        ? settings[key]
        : section && typeof section === "object"
          ? (section as Record<string, unknown>)[key.slice(dot + 1)]
          : undefined;
      if (value !== undefined && !found.has(key)) {
        found.set(key, value);
      }
    }
  }

  return found;
}

/** Removes // and /* *\/ comments and trailing commas outside strings (settings files are JSONC). */
function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i += 1;
      }
      i += 1;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function truncate(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
