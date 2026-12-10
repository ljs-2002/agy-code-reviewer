import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const outFile = path.join(rootDir, "dist", "server.cjs");

fs.mkdirSync(path.dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "server", "src", "index.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: false,
  logLevel: "info",
});

// Rename Vite's index.html -> ui.html if present later, handled in sync/build
console.log(`Built server bundle: ${outFile}`);
