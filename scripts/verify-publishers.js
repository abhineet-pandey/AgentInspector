#!/usr/bin/env node

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const publisher = String(manifest.publisher || "").trim();

if (!publisher) {
  fail("package.json is missing the required publisher field.");
}

if (["publisher", "your-publisher", "agent-inspector-placeholder"].includes(publisher.toLowerCase())) {
  fail(`package.json publisher "${publisher}" looks like a placeholder.`);
}

const vscePat = process.env.VSCE_PAT;
const ovsxPat = process.env.OVSX_PAT;

if (!vscePat) {
  fail("Set VSCE_PAT to a VS Code Marketplace token with publish rights for this publisher.");
}

if (!ovsxPat) {
  fail("Set OVSX_PAT to an Open VSX token with publish rights for this namespace.");
}

run("npx", ["vsce", "verify-pat", publisher, "--pat", vscePat], "VS Code Marketplace publisher");
run("npx", ["ovsx", "--pat", ovsxPat, "verify-pat", publisher], "Open VSX namespace");

console.log(`Publisher checks passed for "${publisher}".`);

function run(command, args, label) {
  try {
    execFileSync(command, args, {
      cwd: root,
      stdio: "inherit"
    });
  } catch {
    fail(`${label} verification failed for "${publisher}". Confirm the namespace exists and your token has publish rights.`);
  }
}

function fail(message) {
  console.error(`Publisher verification failed: ${message}`);
  process.exit(1);
}
