#!/usr/bin/env node

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.resolve(__dirname, "..");
const manifestPath = path.join(root, "package.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const namespace = String(process.env.OVSX_NAMESPACE || manifest.openvsx?.namespace || "").trim();

if (!namespace) {
  fail("Set package.json openvsx.namespace or OVSX_NAMESPACE before packaging for Open VSX.");
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-inspector-openvsx-"));
const outFile = path.join(root, `${manifest.name}-${manifest.version}-openvsx.vsix`);

try {
  copyRequiredFiles(tempRoot);

  const openVsxManifest = {
    ...manifest,
    publisher: namespace
  };
  fs.writeFileSync(path.join(tempRoot, "package.json"), `${JSON.stringify(openVsxManifest, null, 2)}\n`);

  const vsceBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "vsce.cmd" : "vsce");
  execFileSync(vsceBin, ["package", "--out", outFile], {
    cwd: tempRoot,
    stdio: "inherit"
  });
  console.log(`Open VSX package written to ${path.relative(root, outFile)} with publisher "${namespace}".`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function copyRequiredFiles(target) {
  for (const file of ["README.md", "CHANGELOG.md", "LICENSE"]) {
    fs.copyFileSync(path.join(root, file), path.join(target, file));
  }

  fs.copyFileSync(path.join(root, ".vscodeignore"), path.join(target, ".vscodeignore"));

  for (const dir of ["dist", "media"]) {
    fs.cpSync(path.join(root, dir), path.join(target, dir), { recursive: true });
  }
}

function fail(message) {
  console.error(`Open VSX packaging failed: ${message}`);
  process.exit(1);
}
