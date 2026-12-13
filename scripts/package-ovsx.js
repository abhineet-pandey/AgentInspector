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
  // dist/ was compiled before this script ran and is copied above; the temporary folder has
  // no tsconfig.json, so vsce must not run the compile step again there.
  if (openVsxManifest.scripts) {
    openVsxManifest.scripts = { ...openVsxManifest.scripts };
    delete openVsxManifest.scripts["vscode:prepublish"];
  }
  fs.writeFileSync(path.join(tempRoot, "package.json"), `${JSON.stringify(openVsxManifest, null, 2)}\n`);

  // Run vsce's JavaScript entry with Node itself: Windows refuses to spawn .cmd shims
  // without a shell (EINVAL), and this works the same on every platform.
  const vsceEntry = require.resolve("@vscode/vsce/vsce", { paths: [root] });
  execFileSync(process.execPath, [vsceEntry, "package", "--out", outFile], {
    cwd: tempRoot,
    stdio: "inherit"
  });
  console.log(`Open VSX package written to ${path.relative(root, outFile)} with publisher "${namespace}".`);

  // "--publish" uploads the file just built, so the version never has to be typed by hand.
  if (process.argv.includes("--publish")) {
    if (!process.env.OVSX_PAT) {
      fail("Set OVSX_PAT to publish to Open VSX.");
    }
    const ovsxEntry = require.resolve("ovsx/bin/ovsx", { paths: [root] });
    execFileSync(process.execPath, [ovsxEntry, "publish", outFile], { cwd: root, stdio: "inherit" });
  }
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
