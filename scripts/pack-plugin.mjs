import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const pluginJson = JSON.parse(
  fs.readFileSync(path.join(rootDir, "plugin.json"), "utf8"),
);
const version = String(pluginJson.version || "1.0.0").trim();
const pluginName = String(pluginJson.name || "code-reviewer").trim();

const filesToPack = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "UI_CONTRACT.md",
  "wait_job.py",
  path.join("rules", "AGENTS.md"),
  path.join("assets", "logo.svg"),
  path.join("dist", "server.cjs"),
  path.join("dist", "ui.html"),
];

const releaseDir = path.join(rootDir, "release");
const stagingRoot = path.join(releaseDir, `.staging-${Date.now()}`);
const stagedPluginDir = path.join(stagingRoot, pluginName);
const zipName = `${pluginName}-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);

fs.mkdirSync(stagedPluginDir, { recursive: true });

try {
  for (const rel of filesToPack) {
    const src = path.join(rootDir, rel);
    const dst = path.join(stagedPluginDir, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required distributable asset: ${src}`);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }

  // Write POSIX forward-slash zip entries via Python's stdlib zipfile so macOS/Linux unzip cleanly without backslash warnings
  const pyBin = process.platform === "win32" ? "python" : "python3";
  const pyScript = [
    "import os, sys, zipfile",
    "src_root, dst_zip = sys.argv[1], sys.argv[2]",
    "with zipfile.ZipFile(dst_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:",
    "    for root, _, files in os.walk(src_root):",
    "        for name in sorted(files):",
    "            full = os.path.join(root, name)",
    "            arc = os.path.relpath(full, os.path.dirname(src_root)).replace(os.sep, '/')",
    "            zf.write(full, arc)",
  ].join("\n");
  execFileSync(pyBin, ["-c", pyScript, stagedPluginDir, zipPath], {
    stdio: "inherit",
  });

  const stat = fs.statSync(zipPath);
  const sha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(zipPath))
    .digest("hex");

  console.log(`\nPacked release archive: ${zipPath}`);
  console.log(`Files included : ${filesToPack.length}`);
  console.log(`Archive size   : ${(stat.size / 1024).toFixed(1)} KB`);
  console.log(`SHA-256        : ${sha256}`);
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}
