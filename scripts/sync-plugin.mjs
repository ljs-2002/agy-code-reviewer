import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const distDir = path.join(rootDir, "dist");

// Normalize Vite output dist/index.html -> dist/ui.html
const viteHtml = path.join(distDir, "index.html");
const targetUiHtml = path.join(distDir, "ui.html");
if (fs.existsSync(viteHtml)) {
  fs.copyFileSync(viteHtml, targetUiHtml);
}

const pluginDest =
  process.env.AGY_PLUGIN_DEST ||
  path.join(os.homedir(), ".gemini", "config", "plugins", "code-reviewer");

fs.mkdirSync(pluginDest, { recursive: true });

const filesToCopy = [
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

for (const rel of filesToCopy) {
  const src = path.join(rootDir, rel);
  const dst = path.join(pluginDest, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required plugin asset: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

console.log(`Synced code-reviewer plugin to: ${pluginDest}`);
