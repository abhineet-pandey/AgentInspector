#!/usr/bin/env node

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const vscodePublisher = String(process.env.VSCE_PUBLISHER || manifest.publisher || "").trim();
const openVsxNamespace = String(process.env.OVSX_NAMESPACE || manifest.openvsx?.namespace || manifest.publisher || "").trim();

if (!vscodePublisher) {
  fail("package.json is missing the required publisher field.");
}

if (!openVsxNamespace) {
  fail("package.json is missing openvsx.namespace, or OVSX_NAMESPACE is not set.");
}

if (isPlaceholder(vscodePublisher)) {
  fail(`VS Code Marketplace publisher "${vscodePublisher}" looks like a placeholder.`);
}

if (isPlaceholder(openVsxNamespace)) {
  fail(`Open VSX namespace "${openVsxNamespace}" looks like a placeholder.`);
}

const vscePat = process.env.VSCE_PAT;
const ovsxPat = process.env.OVSX_PAT;

if (!vscePat) {
  fail("Set VSCE_PAT to a VS Code Marketplace token with publish rights for this publisher.");
}

if (!ovsxPat) {
  fail("Set OVSX_PAT to an Open VSX token with publish rights for this namespace.");
}

// Node runs each CLI's JavaScript entry directly: "npx" is a .cmd shim on Windows, which
// execFileSync cannot start without a shell.
run(require.resolve("@vscode/vsce/vsce", { paths: [root] }), ["verify-pat", vscodePublisher, "--pat", vscePat], "VS Code Marketplace publisher", vscodePublisher);
run(require.resolve("ovsx/bin/ovsx", { paths: [root] }), ["--pat", ovsxPat, "verify-pat", openVsxNamespace], "Open VSX namespace", openVsxNamespace);

console.log(`Publisher checks passed: VS Code Marketplace "${vscodePublisher}", Open VSX "${openVsxNamespace}".`);

function run(entry, args, label, id) {
  try {
    execFileSync(process.execPath, [entry, ...args], {
      cwd: root,
      stdio: "inherit"
    });
  } catch {
    fail(`${label} verification failed for "${id}". Confirm the publisher/namespace exists and your token has publish rights.`);
  }
}

function isPlaceholder(value) {
  return ["publisher", "your-publisher", "agent-inspector-placeholder", "agent-inspector"].includes(value.toLowerCase());
}

function fail(message) {
  console.error(`Publisher verification failed: ${message}`);
  process.exit(1);
}
