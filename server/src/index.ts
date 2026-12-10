import os from "node:os";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCodeReviewerServer } from "./mcp-server.js";

function parseArgs(argv: string[]): {
  dataDir: string;
  uiHtmlPath: string;
  pluginRoot: string;
} {
  let dataDir = process.env.CODE_REVIEWER_DATA_DIR || "";
  let uiHtmlPath = process.env.CODE_REVIEWER_APP_HTML || "";
  let pluginRoot = process.env.CODE_REVIEWER_PLUGIN_ROOT || "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--ui-html" && argv[i + 1]) {
      uiHtmlPath = argv[++i];
    } else if (arg.startsWith("--ui-html=")) {
      uiHtmlPath = arg.slice("--ui-html=".length);
    } else if (arg === "--plugin-root" && argv[i + 1]) {
      pluginRoot = argv[++i];
    } else if (arg.startsWith("--plugin-root=")) {
      pluginRoot = arg.slice("--plugin-root=".length);
    }
  }

  const scriptDir =
    typeof __dirname === "string"
      ? __dirname
      : path.dirname(path.resolve(process.argv[1] || "."));

  if (!pluginRoot) {
    // dist/server.cjs -> parent directory is plugin root
    pluginRoot = path.resolve(scriptDir, "..");
  }

  if (!dataDir) {
    dataDir = path.join(
      os.homedir(),
      ".gemini",
      "config",
      "plugin-data",
      "code-reviewer",
    );
  }

  if (!uiHtmlPath) {
    uiHtmlPath = path.join(scriptDir, "ui.html");
  }

  return { dataDir, uiHtmlPath, pluginRoot };
}

async function main(): Promise<void> {
  const { dataDir, uiHtmlPath, pluginRoot } = parseArgs(process.argv.slice(2));
  const { server } = createCodeReviewerServer({
    dataDir,
    uiHtmlPath,
    pluginRoot,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[code-reviewer] fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
