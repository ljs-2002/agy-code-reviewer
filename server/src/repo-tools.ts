import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderToolDefinition } from "./providers/types.js";

const execFileAsync = promisify(execFile);

export const MAX_DIFF_BYTES = 32 * 1024;
export const MAX_READ_BYTES = 48 * 1024;
export const MAX_READ_LINES = 800;
export const MAX_BATCH_READ_ITEMS = 10;
export const MAX_BATCH_READ_BYTES = 96 * 1024;
export const MAX_GREP_BYTES = 20 * 1024;
export const MAX_BATCH_GREP_QUERIES = 8;
export const MAX_BATCH_GREP_BYTES = 40 * 1024;
export const MAX_GREP_MATCHES = 80;
export const MAX_GREP_MS = 5_000;
export const MAX_LIST_ENTRIES = 200;
const MAX_ACCESS_PATTERNS = 100;
const MAX_ACCESS_PATTERN_LEN = 260;
const IS_WIN = process.platform === "win32";

export interface FileAccessPolicyOptions {
  profileAllowed?: string[];
  requestAllowed?: string[];
  denied?: string[];
}

interface CompiledPattern {
  raw: string;
  normalized: string;
  dirOnly: boolean;
  isBasenameGlob: boolean;
  isGlob: boolean;
  segments: string[];
  regex: RegExp;
}

/**
 * Normalizes user/model-supplied repo-relative file or glob patterns:
 * - trims, skips blanks and `#` comments
 * - converts `\` -> `/`, collapses `//`, strips leading `./` and `/`
 * - rejects `..` traversal segments and Windows drive-letter paths
 * - deduplicates and caps length/count
 */
export function normalizePathPatterns(patterns?: string[]): string[] {
  if (!Array.isArray(patterns)) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const entry of patterns) {
    if (typeof entry !== "string") continue;
    let p = entry.trim();
    if (!p || p.startsWith("#")) continue;
    if (p.includes("\0")) continue;
    p = p.replace(/\\/g, "/");
    if (/^[a-zA-Z]:/.test(p)) continue;
    const dirOnly = p.endsWith("/");
    p = p.replace(/\/+/g, "/").replace(/^\/+/, "");
    while (p.startsWith("./")) {
      p = p.slice(2);
    }
    p = p.replace(/^\/+/, "");
    if (!p || p === "." || p === "./") continue;
    const rawSegs = p.split("/").filter((s) => s.length > 0 && s !== ".");
    if (rawSegs.length === 0) continue;
    if (rawSegs.some((s) => s === "..")) continue;
    const canonical = rawSegs.join("/") + (dirOnly ? "/" : "");
    if (canonical.length > MAX_ACCESS_PATTERN_LEN) continue;
    const dedupeKey = IS_WIN ? canonical.toLowerCase() : canonical;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(canonical);
    if (out.length >= MAX_ACCESS_PATTERNS) break;
  }

  return out;
}

function globToRegexSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // Consume any extra consecutive stars
        while (glob[i + 1] === "*") i++;
        if (glob[i + 1] === "/") {
          out += "(?:.*/)?";
          i++;
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

function compilePattern(rawPattern: string): CompiledPattern {
  const dirOnly = rawPattern.endsWith("/");
  const normalized = dirOnly ? rawPattern.slice(0, -1) : rawPattern;
  const isGlob = normalized.includes("*") || normalized.includes("?");
  const isBasenameGlob = isGlob && !normalized.includes("/");
  const segments = normalized.split("/").filter(Boolean);
  const flags = IS_WIN ? "i" : "";

  let regex: RegExp;
  if (!isGlob) {
    const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(`^${escaped}(?:$|/)`, flags);
  } else if (isBasenameGlob) {
    regex = new RegExp(`^${globToRegexSource(normalized)}$`, flags);
  } else {
    regex = new RegExp(`^${globToRegexSource(normalized)}(?:$|/)`, flags);
  }

  return {
    raw: rawPattern,
    normalized,
    dirOnly,
    isBasenameGlob,
    isGlob,
    segments,
    regex,
  };
}

function normalizeRelForMatch(relPosix: string): string {
  let p = relPosix.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "");
  while (p.startsWith("./")) p = p.slice(2);
  if (p.endsWith("/")) p = p.slice(0, -1);
  return p === "." ? "" : p;
}

function patternMatchesPath(pat: CompiledPattern, rel: string, isDir: boolean): boolean {
  if (!rel) return false;
  if (pat.isBasenameGlob) {
    if (isDir) return false;
    return pat.regex.test(path.posix.basename(rel));
  }
  if (pat.dirOnly && !isDir) {
    // Only match descendants of dirOnly patterns (not a file with the same name as the dir prefix)
    return pat.regex.test(rel) && rel.includes("/") && (IS_WIN ? rel.toLowerCase() !== pat.normalized.toLowerCase() : rel !== pat.normalized);
  }
  return pat.regex.test(rel);
}

function segmentMatches(patSeg: string, dirSeg: string): boolean {
  const flags = IS_WIN ? "i" : "";
  const re = new RegExp(`^${globToRegexSource(patSeg)}$`, flags);
  return re.test(dirSeg);
}

function canSegmentsMatchDirPrefix(patSegs: string[], dirSegs: string[], pi = 0, di = 0): boolean {
  if (di >= dirSegs.length) return true;
  if (pi >= patSegs.length) return false;
  const p = patSegs[pi];
  if (p === "**") {
    // Either consume zero dir segments or consume one dir segment and keep `**`
    return (
      canSegmentsMatchDirPrefix(patSegs, dirSegs, pi + 1, di) ||
      canSegmentsMatchDirPrefix(patSegs, dirSegs, pi, di + 1)
    );
  }
  if (segmentMatches(p, dirSegs[di])) {
    return canSegmentsMatchDirPrefix(patSegs, dirSegs, pi + 1, di + 1);
  }
  return false;
}

export class FileAccessPolicy {
  private readonly profileAllowed: CompiledPattern[];
  private readonly requestAllowed: CompiledPattern[];
  private readonly denied: CompiledPattern[];

  constructor(opts: FileAccessPolicyOptions = {}) {
    this.profileAllowed = normalizePathPatterns(opts.profileAllowed).map(compilePattern);
    this.requestAllowed = normalizePathPatterns(opts.requestAllowed).map(compilePattern);
    this.denied = normalizePathPatterns(opts.denied).map(compilePattern);
  }

  hasRestrictions(): boolean {
    return (
      this.profileAllowed.length > 0 ||
      this.requestAllowed.length > 0 ||
      this.denied.length > 0
    );
  }

  describeRestrictions(): {
    profileAllowed: string[];
    requestAllowed: string[];
    denied: string[];
  } {
    return {
      profileAllowed: this.profileAllowed.map((p) => p.raw),
      requestAllowed: this.requestAllowed.map((p) => p.raw),
      denied: this.denied.map((p) => p.raw),
    };
  }

  checkFile(
    relPosix: string,
  ): { allowed: true } | { allowed: false; reason: "denied" | "not_allowed" } {
    const rel = normalizeRelForMatch(relPosix);
    if (!rel) return { allowed: true };
    if (this.denied.some((p) => patternMatchesPath(p, rel, false))) {
      return { allowed: false, reason: "denied" };
    }
    if (
      this.profileAllowed.length > 0 &&
      !this.profileAllowed.some((p) => patternMatchesPath(p, rel, false))
    ) {
      return { allowed: false, reason: "not_allowed" };
    }
    if (
      this.requestAllowed.length > 0 &&
      !this.requestAllowed.some((p) => patternMatchesPath(p, rel, false))
    ) {
      return { allowed: false, reason: "not_allowed" };
    }
    return { allowed: true };
  }

  isFileAllowed(relPosix: string): boolean {
    return this.checkFile(relPosix).allowed;
  }

  isDirDenied(relPosix: string): boolean {
    const rel = normalizeRelForMatch(relPosix);
    if (!rel) return false;
    return this.denied.some((p) => patternMatchesPath(p, rel, true));
  }

  private canLayerContainAllowed(layer: CompiledPattern[], relDir: string): boolean {
    if (layer.length === 0) return true;
    const dirSegs = relDir.split("/").filter(Boolean);
    for (const pat of layer) {
      if (pat.isBasenameGlob) return true;
      if (pat.segments[0] === "**") return true;
      if (patternMatchesPath(pat, relDir, true)) return true;
      if (canSegmentsMatchDirPrefix(pat.segments, dirSegs)) return true;
    }
    return false;
  }

  canDirContainAllowedFiles(relPosix: string): boolean {
    const rel = normalizeRelForMatch(relPosix);
    if (!rel) return true;
    if (
      this.profileAllowed.length > 0 &&
      !this.canLayerContainAllowed(this.profileAllowed, rel)
    ) {
      return false;
    }
    if (
      this.requestAllowed.length > 0 &&
      !this.canLayerContainAllowed(this.requestAllowed, rel)
    ) {
      return false;
    }
    return true;
  }
}

function hasGitMetadataSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

function isSensitiveSecretFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (
    base === ".env" ||
    (base.startsWith(".env.") &&
      !base.endsWith(".example") &&
      !base.endsWith(".sample") &&
      !base.endsWith(".template"))
  ) {
    return true;
  }
  if (
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === ".npmrc" ||
    base === ".pypirc" ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx")
  ) {
    return true;
  }
  return false;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".code-reviewer",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".tox",
  ".gradle",
  "target",
  "vendor",
  ".idea",
  ".vscode",
  "coverage",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".svgz",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".mp3",
  ".wav",
  ".flac",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".o",
  ".a",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".wasm",
  ".pt",
  ".pth",
  ".ckpt",
  ".safetensors",
  ".onnx",
  ".parquet",
  ".h5",
  ".hdf5",
  ".npy",
  ".npz",
  ".sqlite",
  ".db",
]);

export const REPO_TOOL_DEFINITIONS: ProviderToolDefinition[] = [
  {
    name: "git_diff",
    description:
      "Inspect git status and diff inside the repository. Use stat_only=true first for large diffs, then drill down by file_path.",
    parameters: {
      type: "object",
      properties: {
        git_ref: {
          type: "string",
          description:
            "Optional git ref or range (e.g. 'HEAD~1..HEAD', 'main...HEAD', or a commit SHA). Omit to inspect working tree + staged changes.",
        },
        staged: {
          type: "boolean",
          description:
            "When git_ref is omitted, set true to inspect only staged changes.",
        },
        file_path: {
          type: "string",
          description:
            "Optional relative file or directory path inside the repo to scope the diff.",
        },
        stat_only: {
          type: "boolean",
          description: "Return only --stat summary instead of full hunks.",
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read lines from a single text file inside the repository (Jupyter .ipynb files are automatically cleaned of base64 image outputs and overly long logs). Returns 1-indexed line numbers (max 800 lines per call). To read 2 or more files or line ranges, prefer read_files to avoid extra round-trips.",
    parameters: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Relative path to the file inside the repository.",
        },
        start_line: {
          type: "number",
          description: "1-indexed start line (default 1).",
        },
        end_line: {
          type: "number",
          description: "1-indexed inclusive end line (max 800 lines per call).",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "read_files",
    description:
      "Batch-read up to 10 files or multiple line ranges of large files in a single tool call (up to 96 KB total). STRONGLY preferred over calling read_file repeatedly across separate turns.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description:
            "List of file read requests (1 to 10 items). May mix different files and multiple ranges of the same file.",
          items: {
            type: "object",
            properties: {
              file_path: {
                type: "string",
                description: "Relative path to the file inside the repository.",
              },
              start_line: {
                type: "number",
                description: "1-indexed start line (default 1).",
              },
              end_line: {
                type: "number",
                description:
                  "1-indexed inclusive end line (max 800 lines per item).",
              },
            },
            required: ["file_path"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "grep_search",
    description:
      "Search for one or multiple text/regex patterns across files inside the repository. Use queries[] to batch up to 8 searches in one call, and context_lines (0-3) to inspect surrounding lines without extra read_file turns.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Single text or regular expression pattern to search for (omit when using queries[]).",
        },
        queries: {
          type: "array",
          description:
            "Optional batch of up to 8 search requests executed in one call. Each item inherits omitted flags from the top level.",
          items: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Text or regex pattern to search for.",
              },
              subpath: {
                type: "string",
                description: "Optional relative subdirectory or file.",
              },
              is_regex: { type: "boolean" },
              case_sensitive: { type: "boolean" },
              file_glob: { type: "string" },
              context_lines: {
                type: "number",
                description: "Surrounding context lines (0-3).",
              },
            },
            required: ["query"],
          },
        },
        subpath: {
          type: "string",
          description:
            "Optional relative subdirectory or file to restrict search.",
        },
        is_regex: {
          type: "boolean",
          description: "Treat query as a JS regular expression (default false).",
        },
        case_sensitive: {
          type: "boolean",
          description: "Case-sensitive match (default false).",
        },
        file_glob: {
          type: "string",
          description:
            "Optional simple filename suffix/glob filter (e.g. '*.ts', '*.py').",
        },
        context_lines: {
          type: "number",
          description:
            "Optional number of surrounding context lines before and after each match (0-3, default 0).",
        },
      },
    },
  },
  {
    name: "list_files",
    description:
      "List files and directories under the repository root or a relative subdirectory.",
    parameters: {
      type: "object",
      properties: {
        subpath: {
          type: "string",
          description: "Optional relative subdirectory path (default repo root).",
        },
        max_depth: {
          type: "number",
          description: "Directory traversal depth from 1 to 4 (default 2).",
        },
      },
    },
  },
];

/**
 * Strips base64 images, heavy MIME blobs, and overly long output logs from Jupyter .ipynb JSON
 * so LLMs can inspect notebook code and concise outputs without choking on megabytes of base64.
 */
export function sanitizeIpynbContent(rawText: string): string {
  let nb: Record<string, unknown>;
  try {
    nb = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    return rawText;
  }
  if (!nb || typeof nb !== "object" || !Array.isArray(nb.cells)) {
    return rawText;
  }

  const MAX_OUT_LINES = 20;
  const MAX_OUT_CHARS = 1500;

  const truncateLines = (val: unknown): unknown => {
    if (Array.isArray(val)) {
      const joined = val.map((x) => String(x)).join("");
      return truncateText(joined, MAX_OUT_LINES, MAX_OUT_CHARS);
    }
    if (typeof val === "string") {
      return truncateText(val, MAX_OUT_LINES, MAX_OUT_CHARS);
    }
    return val;
  };

  const sanitizedCells = (nb.cells as Array<Record<string, unknown>>).map(
    (cell, idx) => {
      const cleanCell: Record<string, unknown> = {
        cell_index: idx,
        cell_type: cell.cell_type,
        ...(cell.execution_count !== undefined
          ? { execution_count: cell.execution_count }
          : {}),
        source: Array.isArray(cell.source)
          ? (cell.source as unknown[]).map((s) => String(s)).join("")
          : String(cell.source ?? ""),
      };

      if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
        cleanCell.outputs = (
          cell.outputs as Array<Record<string, unknown>>
        ).map((out) => {
          const cleanOut: Record<string, unknown> = {
            output_type: out.output_type,
          };
          if (out.name) cleanOut.name = out.name;
          if (out.ename) cleanOut.ename = out.ename;
          if (out.evalue) {
            cleanOut.evalue = truncateText(
              stripAnsi(String(out.evalue)),
              10,
              600,
            );
          }
          if (out.text !== undefined) {
            cleanOut.text = truncateLines(out.text);
          }
          if (Array.isArray(out.traceback)) {
            const tb = (out.traceback as unknown[])
              .map((line) => stripAnsi(String(line)))
              .join("\n");
            cleanOut.traceback = truncateText(tb, 25, 1800);
          }
          if (out.data && typeof out.data === "object") {
            const cleanData: Record<string, unknown> = {};
            for (const [mime, val] of Object.entries(
              out.data as Record<string, unknown>,
            )) {
              const lowerMime = mime.toLowerCase();
              if (
                lowerMime.startsWith("image/") ||
                lowerMime.startsWith("audio/") ||
                lowerMime.startsWith("video/") ||
                lowerMime === "application/pdf"
              ) {
                cleanData[mime] = `[omitted ${mime} base64 output]`;
              } else if (lowerMime === "text/html") {
                const rawHtml = Array.isArray(val)
                  ? val.map(String).join("")
                  : String(val ?? "");
                cleanData[mime] =
                  rawHtml.length > 1200 || /base64,/i.test(rawHtml)
                    ? `[omitted text/html output (${rawHtml.length} chars)]`
                    : rawHtml;
              } else {
                cleanData[mime] = truncateLines(val);
              }
            }
            cleanOut.data = cleanData;
          }
          return cleanOut;
        });
      }

      return cleanCell;
    },
  );

  return JSON.stringify(
    {
      nbformat: nb.nbformat,
      cells_count: sanitizedCells.length,
      cells: sanitizedCells,
    },
    null,
    2,
  );
}

function truncateText(text: string, maxLines: number, maxChars: number): string {
  const lines = text.split(/\r?\n/);
  let result = text;
  let truncated = false;
  if (lines.length > maxLines) {
    result = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }
  if (result.length > maxChars) {
    result = result.slice(0, maxChars);
    truncated = true;
  }
  if (truncated) {
    return `${result}\n...[output truncated: ${lines.length} lines, ${text.length} chars]`;
  }
  return result;
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
}

export class RepoSandbox {
  readonly repoRoot: string;
  readonly accessPolicy: FileAccessPolicy;

  constructor(repoPath: string, accessPolicy?: FileAccessPolicyOptions) {
    if (!repoPath || !repoPath.trim()) {
      throw new Error("repo_path is required.");
    }
    const resolved = path.resolve(repoPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`repo_path does not exist: ${repoPath}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`repo_path is not a directory: ${repoPath}`);
    }
    this.repoRoot = fs.realpathSync(resolved);
    this.accessPolicy = new FileAccessPolicy(accessPolicy);
  }

  private assertFileReadable(
    relReal: string,
    displayPath: string,
    relLexical?: string,
  ): void {
    if (relLexical) {
      const lexNorm = normalizeRelForMatch(relLexical);
      if (lexNorm) {
        const lexCheck = this.accessPolicy.checkFile(lexNorm);
        if (!lexCheck.allowed && lexCheck.reason === "denied") {
          throw new Error(
            `Access denied by file access policy (matched denied_paths): ${displayPath}`,
          );
        }
        if (this.accessPolicy.isDirDenied(lexNorm)) {
          throw new Error(
            `Access denied by file access policy (matched denied_paths): ${displayPath}`,
          );
        }
      }
    }
    const check = this.accessPolicy.checkFile(relReal);
    if (!check.allowed) {
      throw new Error(
        check.reason === "denied"
          ? `Access denied by file access policy (matched denied_paths): ${displayPath}`
          : `Access denied by file access policy (outside allowed_paths): ${displayPath}`,
      );
    }
  }

  resolveSafePath(candidate?: string): string {
    if (!candidate || candidate.trim() === "" || candidate.trim() === ".") {
      return this.repoRoot;
    }

    const cleaned = candidate.trim();
    if (cleaned.includes("\0")) {
      throw new Error("Invalid NUL byte in path.");
    }

    const joined = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(this.repoRoot, cleaned);

    const relLexical = path.relative(this.repoRoot, joined);
    if (relLexical.startsWith("..") || path.isAbsolute(relLexical)) {
      throw new Error(`Path escapes repository root: ${candidate}`);
    }

    if (hasGitMetadataSegment(relLexical)) {
      throw new Error(`Access to .git metadata is blocked: ${candidate}`);
    }

    if (!fs.existsSync(joined)) {
      throw new Error(`Path not found inside repository: ${candidate}`);
    }

    const realTarget = fs.realpathSync(joined);
    const relReal = path.relative(this.repoRoot, realTarget);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(`Symlink escapes repository root: ${candidate}`);
    }
    if (hasGitMetadataSegment(relReal)) {
      throw new Error(`Access to .git metadata is blocked: ${candidate}`);
    }

    return realTarget;
  }

  /**
   * Validates a git pathspec inside the repo, allowing deleted/historical files absent on disk.
   */
  resolveGitScopePath(candidate: string): string {
    const cleaned = candidate.trim();
    if (!cleaned || cleaned === ".") return "";
    if (cleaned.includes("\0")) {
      throw new Error("Invalid NUL byte in file_path.");
    }
    const joined = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(this.repoRoot, cleaned);
    const relLexical = path.relative(this.repoRoot, joined);
    if (relLexical.startsWith("..") || path.isAbsolute(relLexical)) {
      throw new Error(`Path escapes repository root: ${candidate}`);
    }
    if (hasGitMetadataSegment(relLexical)) {
      throw new Error(`Access to .git metadata is blocked: ${candidate}`);
    }
    if (fs.existsSync(joined)) {
      const realTarget = fs.realpathSync(joined);
      const relReal = path.relative(this.repoRoot, realTarget);
      if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
        throw new Error(`Symlink escapes repository root: ${candidate}`);
      }
      if (hasGitMetadataSegment(relReal)) {
        throw new Error(`Access to .git metadata is blocked: ${candidate}`);
      }
      return this.toRelPosix(realTarget);
    }
    return relLexical.split(path.sep).join("/");
  }

  toRelPosix(absPath: string): string {
    return path.relative(this.repoRoot, absPath).split(path.sep).join("/");
  }

  snapshotFileFingerprints(relPaths: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    const seen = new Set<string>();
    for (const raw of relPaths) {
      if (seen.size >= 60) break;
      const p = String(raw || "").trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      try {
        const abs = this.resolveSafePath(p);
        const stat = fs.statSync(abs);
        if (!stat.isFile()) continue;
        const norm = this.toRelPosix(abs);
        if (isSensitiveSecretFile(norm) || !this.accessPolicy.isFileAllowed(norm)) {
          continue;
        }
        out[norm] = `${Math.round(stat.mtimeMs)}:${stat.size}`;
      } catch {
        // skip directories, missing, or policy-denied paths
      }
    }
    return out;
  }

  diffFileFingerprints(prev: Record<string, string>): {
    unchanged: string[];
    modified: string[];
    removed: string[];
  } {
    const unchanged: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];
    for (const [relPath, oldFp] of Object.entries(prev)) {
      try {
        const abs = this.resolveSafePath(relPath);
        const stat = fs.statSync(abs);
        if (!stat.isFile()) {
          removed.push(relPath);
          continue;
        }
        const norm = this.toRelPosix(abs);
        if (isSensitiveSecretFile(norm) || !this.accessPolicy.isFileAllowed(norm)) {
          removed.push(relPath);
          continue;
        }
        const curFp = `${Math.round(stat.mtimeMs)}:${stat.size}`;
        if (curFp === oldFp) {
          unchanged.push(relPath);
        } else {
          modified.push(relPath);
        }
      } catch {
        removed.push(relPath);
      }
    }
    return { unchanged, modified, removed };
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    try {
      switch (name) {
        case "git_diff":
          return {
            output: await this.gitDiff({
              git_ref: asOptString(args.git_ref),
              staged: asOptBoolean(args.staged),
              file_path: asOptString(args.file_path),
              stat_only: asOptBoolean(args.stat_only),
              signal,
            }),
            isError: false,
          };
        case "read_file":
          return {
            output: this.readFile({
              file_path: String(args.file_path ?? ""),
              start_line: asOptNumber(args.start_line),
              end_line: asOptNumber(args.end_line),
            }),
            isError: false,
          };
        case "read_files": {
          const rawItems = Array.isArray(args.items) ? args.items : [];
          const items = rawItems
            .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
            .map((it) => ({
              file_path: String(it.file_path ?? ""),
              start_line: asOptNumber(it.start_line),
              end_line: asOptNumber(it.end_line),
            }));
          return {
            output: this.readFiles({ items }),
            isError: false,
          };
        }
        case "grep_search": {
          const rawQueries = Array.isArray(args.queries)
            ? args.queries
                .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
                .map((q) => ({
                  query: String(q.query ?? ""),
                  subpath: asOptString(q.subpath),
                  is_regex: asOptBoolean(q.is_regex),
                  case_sensitive: asOptBoolean(q.case_sensitive),
                  file_glob: asOptString(q.file_glob),
                  context_lines: asOptNumber(q.context_lines),
                }))
            : undefined;
          return {
            output: this.grepSearch({
              query: asOptString(args.query) ?? "",
              queries: rawQueries,
              subpath: asOptString(args.subpath),
              is_regex: asOptBoolean(args.is_regex),
              case_sensitive: asOptBoolean(args.case_sensitive),
              file_glob: asOptString(args.file_glob),
              context_lines: asOptNumber(args.context_lines),
            }),
            isError: false,
          };
        }
        case "list_files":
          return {
            output: this.listFiles({
              subpath: asOptString(args.subpath),
              max_depth: asOptNumber(args.max_depth),
            }),
            isError: false,
          };
        default:
          return {
            output: `Unknown read-only tool: ${name}. Available tools: git_diff, read_files, read_file, grep_search, list_files.`,
            isError: true,
          };
      }
    } catch (err) {
      return {
        output: `Tool error (${name}): ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  }

  async isGitRepo(signal?: AbortSignal): Promise<boolean> {
    try {
      const out = await this.runGit(
        ["rev-parse", "--is-inside-work-tree"],
        signal,
      );
      return out.trim() === "true";
    } catch (err) {
      if (signal?.aborted) throw err;
      return false;
    }
  }

  async gitDiff(opts: {
    git_ref?: string;
    staged?: boolean;
    file_path?: string;
    stat_only?: boolean;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const maxBytes = opts.maxBytes ?? MAX_DIFF_BYTES;
    const ref = opts.git_ref?.trim();
    if (ref) {
      validateGitRef(ref);
    }

    let relScope: string | undefined;
    if (opts.file_path && opts.file_path.trim()) {
      const scoped = this.resolveGitScopePath(opts.file_path);
      if (scoped) {
        if (isSensitiveSecretFile(scoped)) {
          throw new Error(
            `Sensitive secret file diff blocked for safety: ${opts.file_path}`,
          );
        }
        if (
          this.accessPolicy.isDirDenied(scoped) ||
          (!this.accessPolicy.isFileAllowed(scoped) &&
            !this.accessPolicy.canDirContainAllowedFiles(scoped))
        ) {
          throw new Error(
            `Access denied by file access policy: ${opts.file_path}`,
          );
        }
        relScope = scoped;
      }
    }

    // Always bind git status & diff to repoRoot (or relScope) so nested directories never leak parent repo files
    const pathSpec = relScope || ".";
    const parts: string[] = [];
    const safeDiffBase = ["diff", "--no-ext-diff", "--no-textconv"];

    if (!ref) {
      const statusOut = await this.runGit(
        ["status", "--short", "--", pathSpec],
        opts.signal,
      );
      parts.push(
        `=== git status --short ===\n${filterStatusLines(statusOut, this.accessPolicy).trim() || "(working tree clean)"}`,
      );

      if (opts.staged) {
        const diffArgs = [...safeDiffBase, "--cached"];
        if (opts.stat_only) diffArgs.push("--stat");
        diffArgs.push("--", pathSpec);
        const rawStaged = await this.runGit(diffArgs, opts.signal);
        const stagedOut = opts.stat_only
          ? filterStatOutput(rawStaged, this.accessPolicy)
          : filterDiffHunks(rawStaged, this.accessPolicy);
        parts.push(
          `=== git diff --cached ===\n${stagedOut.trim() || "(no staged diff)"}`,
        );
      } else {
        const stagedArgs = [...safeDiffBase, "--cached"];
        if (opts.stat_only) stagedArgs.push("--stat");
        stagedArgs.push("--", pathSpec);
        const rawStaged = await this.runGit(stagedArgs, opts.signal);
        const stagedOut = opts.stat_only
          ? filterStatOutput(rawStaged, this.accessPolicy)
          : filterDiffHunks(rawStaged, this.accessPolicy);
        if (stagedOut.trim()) {
          parts.push(`=== git diff --cached ===\n${stagedOut.trim()}`);
        }

        const unstagedArgs = [...safeDiffBase];
        if (opts.stat_only) unstagedArgs.push("--stat");
        unstagedArgs.push("--", pathSpec);
        const rawUnstaged = await this.runGit(unstagedArgs, opts.signal);
        const unstagedOut = opts.stat_only
          ? filterStatOutput(rawUnstaged, this.accessPolicy)
          : filterDiffHunks(rawUnstaged, this.accessPolicy);
        parts.push(
          `=== git diff (working tree) ===\n${unstagedOut.trim() || "(no unstaged diff)"}`,
        );
      }
    } else {
      const diffArgs = [...safeDiffBase, ref];
      if (opts.stat_only) diffArgs.push("--stat");
      diffArgs.push("--", pathSpec);
      const rawRef = await this.runGit(diffArgs, opts.signal);
      const refOut = opts.stat_only
        ? filterStatOutput(rawRef, this.accessPolicy)
        : filterDiffHunks(rawRef, this.accessPolicy);
      parts.push(
        `=== git diff ${ref} ===\n${refOut.trim() || "(empty diff for ref)"}`,
      );
    }

    return truncateUtf8(
      parts.join("\n\n"),
      maxBytes,
      "\n...[diff truncated; call git_diff with file_path or stat_only=true, or read_file to inspect details]",
    );
  }

  readFile(opts: {
    file_path: string;
    start_line?: number;
    end_line?: number;
    maxBytes?: number;
  }): string {
    if (!opts.file_path || !opts.file_path.trim()) {
      throw new Error("file_path is required.");
    }
    const cleanedCandidate = opts.file_path.trim();
    const joinedCandidate = path.isAbsolute(cleanedCandidate)
      ? path.resolve(cleanedCandidate)
      : path.resolve(this.repoRoot, cleanedCandidate);
    const relLexical = path
      .relative(this.repoRoot, joinedCandidate)
      .split(path.sep)
      .join("/");
    const safePath = this.resolveSafePath(opts.file_path);
    const stat = fs.statSync(safePath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${opts.file_path}`);
    }
    this.assertFileReadable(
      this.toRelPosix(safePath),
      opts.file_path,
      relLexical,
    );

    const ext = path.extname(safePath).toLowerCase();
    const isIpynb = ext === ".ipynb";

    if (isSensitiveSecretFile(safePath)) {
      throw new Error(
        `Sensitive secret file skipped for safety: ${opts.file_path}`,
      );
    }

    if (!isIpynb && BINARY_EXTENSIONS.has(ext)) {
      throw new Error(`Binary/media file skipped: ${opts.file_path}`);
    }

    // Notebooks can be large before base64 outputs are stripped
    const maxFileRead = isIpynb ? 25 * 1024 * 1024 : 2 * 1024 * 1024;
    if (stat.size > maxFileRead) {
      throw new Error(
        `File too large (${stat.size} bytes > ${isIpynb ? "25 MiB" : "2 MiB"} limit): ${opts.file_path}`,
      );
    }

    const buf = fs.readFileSync(safePath);
    if (!isIpynb) {
      const sampleLen = Math.min(buf.length, 4096);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          throw new Error(
            `Binary file cannot be read as text: ${opts.file_path}`,
          );
        }
      }
    }

    const rawText = buf.toString("utf8");
    const text = isIpynb ? sanitizeIpynbContent(rawText) : rawText;
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;

    const startLine = Math.max(1, Math.floor(opts.start_line ?? 1));
    const requestedEnd =
      opts.end_line !== undefined
        ? Math.floor(opts.end_line)
        : startLine + MAX_READ_LINES - 1;
    const endLine = Math.min(
      totalLines,
      Math.max(
        startLine,
        Math.min(requestedEnd, startLine + MAX_READ_LINES - 1),
      ),
    );

    if (startLine > totalLines) {
      return `File: ${this.toRelPosix(safePath)} (total ${totalLines} lines)\n(start_line ${startLine} exceeds file length)`;
    }

    const slice = lines.slice(startLine - 1, endLine);
    const numbered = slice
      .map((line, i) => `${startLine + i}: ${line}`)
      .join("\n");
    const note = isIpynb ? " [ipynb outputs sanitized]" : "";
    const header = `File: ${this.toRelPosix(safePath)}${note} (lines ${startLine}-${endLine} of ${totalLines})\n`;
    const maxBytes = opts.maxBytes ?? MAX_READ_BYTES;

    return truncateUtf8(
      header + numbered,
      maxBytes,
      `\n...[truncated; call read_file with a narrower start_line/end_line range]`,
    );
  }

  readFiles(opts: {
    items: Array<{ file_path: string; start_line?: number; end_line?: number }>;
  }): string {
    if (!Array.isArray(opts.items) || opts.items.length === 0) {
      throw new Error("items must be a non-empty array of file read requests.");
    }
    const capped = opts.items.slice(0, MAX_BATCH_READ_ITEMS);
    const omittedCount = opts.items.length - capped.length;
    const sections: string[] = [];
    let remainingBytes = MAX_BATCH_READ_BYTES;

    for (let i = 0; i < capped.length; i++) {
      const item = capped[i];
      const itemsLeft = capped.length - i;
      const fairShare = Math.min(
        MAX_READ_BYTES,
        Math.max(2048, Math.floor(remainingBytes / itemsLeft)),
      );
      if (remainingBytes < 512) {
        sections.push(
          `=== [${i + 1}/${capped.length}] ${item.file_path} ===\n[Skipped: batch byte budget exhausted; read in next call]`,
        );
        continue;
      }
      try {
        const text = this.readFile({
          file_path: item.file_path,
          start_line: item.start_line,
          end_line: item.end_line,
          maxBytes: fairShare,
        });
        const section = `=== [${i + 1}/${capped.length}] ${item.file_path} ===\n${text}`;
        remainingBytes -= Buffer.byteLength(section, "utf8");
        sections.push(section);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const section = `=== [${i + 1}/${capped.length}] ${item.file_path} ===\n[Error: ${msg}]`;
        remainingBytes -= Buffer.byteLength(section, "utf8");
        sections.push(section);
      }
    }

    if (omittedCount > 0) {
      sections.push(
        `...(${omittedCount} additional item(s) omitted; max ${MAX_BATCH_READ_ITEMS} items per read_files call)`,
      );
    }
    return sections.join("\n\n");
  }

  grepSearch(opts: {
    query?: string;
    queries?: Array<{
      query: string;
      subpath?: string;
      is_regex?: boolean;
      case_sensitive?: boolean;
      file_glob?: string;
      context_lines?: number;
    }>;
    subpath?: string;
    is_regex?: boolean;
    case_sensitive?: boolean;
    file_glob?: string;
    context_lines?: number;
    maxBytes?: number;
  }): string {
    if (Array.isArray(opts.queries) && opts.queries.length > 0) {
      const capped = opts.queries.slice(0, MAX_BATCH_GREP_QUERIES);
      const omitted = opts.queries.length - capped.length;
      const sections: string[] = [];
      let remainingBytes = MAX_BATCH_GREP_BYTES;

      for (let i = 0; i < capped.length; i++) {
        const q = capped[i];
        const itemsLeft = capped.length - i;
        const fairShare = Math.min(
          MAX_GREP_BYTES,
          Math.max(2048, Math.floor(remainingBytes / itemsLeft)),
        );
        const label = String(q.query ?? "").slice(0, 60);
        try {
          const out = this.grepSearchSingle({
            query: String(q.query ?? ""),
            subpath: q.subpath ?? opts.subpath,
            is_regex: q.is_regex ?? opts.is_regex,
            case_sensitive: q.case_sensitive ?? opts.case_sensitive,
            file_glob: q.file_glob ?? opts.file_glob,
            context_lines: q.context_lines ?? opts.context_lines,
            maxBytes: fairShare,
          });
          const sec = `=== Query [${i + 1}/${capped.length}]: "${label}" ===\n${out}`;
          remainingBytes -= Buffer.byteLength(sec, "utf8");
          sections.push(sec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const sec = `=== Query [${i + 1}/${capped.length}]: "${label}" ===\n[Error: ${msg}]`;
          remainingBytes -= Buffer.byteLength(sec, "utf8");
          sections.push(sec);
        }
      }

      if (omitted > 0) {
        sections.push(
          `...(${omitted} additional query(s) omitted; max ${MAX_BATCH_GREP_QUERIES} queries per grep_search call)`,
        );
      }
      return sections.join("\n\n");
    }

    return this.grepSearchSingle({
      query: opts.query ?? "",
      subpath: opts.subpath,
      is_regex: opts.is_regex,
      case_sensitive: opts.case_sensitive,
      file_glob: opts.file_glob,
      context_lines: opts.context_lines,
      maxBytes: opts.maxBytes,
    });
  }

  private grepSearchSingle(opts: {
    query: string;
    subpath?: string;
    is_regex?: boolean;
    case_sensitive?: boolean;
    file_glob?: string;
    context_lines?: number;
    maxBytes?: number;
  }): string {
    const query = (opts.query || "").trim();
    if (!query) {
      throw new Error("query is required (or pass a non-empty queries[] array).");
    }
    if (query.length > 300) {
      throw new Error("query is too long (max 300 characters).");
    }
    if (opts.is_regex && /\([^)]*[+*?][^)]*\)\s*[+*?{]/.test(query)) {
      throw new Error(
        "Potentially catastrophic nested-quantifier regex rejected; simplify pattern or set is_regex=false.",
      );
    }

    const contextLines = Math.max(
      0,
      Math.min(3, Math.floor(opts.context_lines ?? 0)),
    );
    const maxBytes = opts.maxBytes ?? MAX_GREP_BYTES;

    const rootDir = this.resolveSafePath(opts.subpath);
    const rootStat = fs.statSync(rootDir);
    const relRoot = this.toRelPosix(rootDir);
    if (rootStat.isFile()) {
      this.assertFileReadable(relRoot, opts.subpath ?? relRoot);
    } else if (
      relRoot &&
      (this.accessPolicy.isDirDenied(relRoot) ||
        !this.accessPolicy.canDirContainAllowedFiles(relRoot))
    ) {
      throw new Error(
        `Access denied by file access policy: ${opts.subpath}`,
      );
    }
    const flags = opts.case_sensitive ? "g" : "gi";
    let regex: RegExp;
    try {
      regex = opts.is_regex
        ? new RegExp(query, flags)
        : new RegExp(escapeRegExp(query), flags);
    } catch (err) {
      throw new Error(
        `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const globRegex = opts.file_glob
      ? simpleGlobToRegExp(opts.file_glob)
      : null;
    const outputLines: string[] = [];
    let matchCount = 0;
    let filesScanned = 0;
    let timedOut = false;
    const maxFilesToScan = 2000;
    const deadline = Date.now() + MAX_GREP_MS;

    const walk = (current: string) => {
      if (matchCount >= MAX_GREP_MATCHES || filesScanned >= maxFilesToScan) {
        return;
      }
      if (Date.now() > deadline) {
        timedOut = true;
        return;
      }
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return;

      if (stat.isFile()) {
        const ext = path.extname(current).toLowerCase();
        const rel = this.toRelPosix(current);
        if (
          BINARY_EXTENSIONS.has(ext) ||
          isSensitiveSecretFile(current) ||
          !this.accessPolicy.isFileAllowed(rel)
        ) {
          return;
        }
        if (globRegex && !globRegex.test(path.basename(current))) return;
        const isIpynb = ext === ".ipynb";
        const sizeCap = isIpynb ? 15 * 1024 * 1024 : 512 * 1024;
        if (stat.size > sizeCap) return;
        filesScanned++;
        let buf: Buffer;
        try {
          buf = fs.readFileSync(current);
        } catch {
          return;
        }
        if (!isIpynb) {
          const checkLen = Math.min(buf.length, 2048);
          for (let i = 0; i < checkLen; i++) {
            if (buf[i] === 0) return;
          }
        }
        const content = isIpynb
          ? sanitizeIpynbContent(buf.toString("utf8"))
          : buf.toString("utf8");
        const lines = content.split(/\r?\n/);
        let lastPrintedLine = -1;
        for (let i = 0; i < lines.length; i++) {
          if ((i & 255) === 0 && Date.now() > deadline) {
            timedOut = true;
            break;
          }
          regex.lastIndex = 0;
          if (regex.test(lines[i])) {
            matchCount++;
            if (contextLines === 0) {
              outputLines.push(`${rel}:${i + 1}: ${lines[i].slice(0, 240)}`);
            } else {
              const winStart = Math.max(0, i - contextLines);
              const winEnd = Math.min(lines.length - 1, i + contextLines);
              if (lastPrintedLine >= 0 && winStart > lastPrintedLine + 1) {
                outputLines.push("--");
              }
              const printFrom = Math.max(winStart, lastPrintedLine + 1);
              for (let j = printFrom; j <= winEnd; j++) {
                const sep = j === i ? ":" : "-";
                outputLines.push(`${rel}:${j + 1}${sep} ${lines[j].slice(0, 240)}`);
              }
              lastPrintedLine = Math.max(lastPrintedLine, winEnd);
            }
            if (matchCount >= MAX_GREP_MATCHES) break;
          }
        }
        return;
      }

      if (stat.isDirectory()) {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
          if (entry.isSymbolicLink()) continue;
          const childPath = path.join(current, entry.name);
          if (entry.isDirectory()) {
            const relChild = this.toRelPosix(childPath);
            if (
              this.accessPolicy.isDirDenied(relChild) ||
              !this.accessPolicy.canDirContainAllowedFiles(relChild)
            ) {
              continue;
            }
          }
          walk(childPath);
          if (
            timedOut ||
            matchCount >= MAX_GREP_MATCHES ||
            filesScanned >= maxFilesToScan
          ) {
            return;
          }
        }
      }
    };

    walk(rootDir);

    if (matchCount === 0) {
      return timedOut
        ? `Search timed out after ${MAX_GREP_MS / 1000}s with no matches (scanned ${filesScanned} files); narrow subpath or query.`
        : `No matches found for "${query}" (scanned ${filesScanned} files).`;
    }

    const footer = timedOut
      ? `\n...(search stopped at ${MAX_GREP_MS / 1000}s limit; refine subpath or query)`
      : matchCount >= MAX_GREP_MATCHES
        ? `\n...(capped at ${MAX_GREP_MATCHES} matches; refine query or subpath)`
        : "";
    return truncateUtf8(
      outputLines.join("\n") + footer,
      maxBytes,
      "\n...[grep output truncated]",
    );
  }

  listFiles(opts: { subpath?: string; max_depth?: number }): string {
    const startDir = this.resolveSafePath(opts.subpath);
    const stat = fs.statSync(startDir);
    const relStart = this.toRelPosix(startDir);
    if (!stat.isDirectory()) {
      this.assertFileReadable(relStart, opts.subpath ?? relStart);
      return relStart;
    }
    if (
      relStart &&
      (this.accessPolicy.isDirDenied(relStart) ||
        !this.accessPolicy.canDirContainAllowedFiles(relStart))
    ) {
      throw new Error(
        `Access denied by file access policy: ${opts.subpath}`,
      );
    }

    const maxDepth = Math.max(1, Math.min(4, Math.floor(opts.max_depth ?? 2)));
    const results: string[] = [];

    const walk = (dir: string, depth: number) => {
      if (results.length >= MAX_LIST_ENTRIES || depth > maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        const rel = this.toRelPosix(full);
        if (entry.isDirectory()) {
          if (
            this.accessPolicy.isDirDenied(rel) ||
            !this.accessPolicy.canDirContainAllowedFiles(rel)
          ) {
            continue;
          }
          results.push(`${rel}/`);
          if (depth < maxDepth) {
            walk(full, depth + 1);
          }
        } else {
          if (
            isSensitiveSecretFile(rel) ||
            !this.accessPolicy.isFileAllowed(rel)
          ) {
            continue;
          }
          results.push(rel);
        }
        if (results.length >= MAX_LIST_ENTRIES) return;
      }
    };

    walk(startDir, 1);

    if (results.length === 0) {
      return this.accessPolicy.hasRestrictions()
        ? "(no accessible files match the current file access policy)"
        : "(directory is empty)";
    }
    const suffix =
      results.length >= MAX_LIST_ENTRIES
        ? `\n...(capped at ${MAX_LIST_ENTRIES} entries; pass subpath to drill down)`
        : "";
    return results.join("\n") + suffix;
  }

  private async runGit(args: string[], signal?: AbortSignal): Promise<string> {
    const isolatedArgs = [
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.pager=cat",
      "-c",
      "diff.external=",
      "-c",
      "diff.noprefix=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "-c",
      "core.hooksPath=",
      "-c",
      "protocol.file.allow=never",
      ...args,
    ];
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
    ]) {
      delete cleanEnv[key];
    }
    cleanEnv.GIT_TERMINAL_PROMPT = "0";
    cleanEnv.GIT_EXTERNAL_DIFF = "";
    cleanEnv.GIT_PAGER = "cat";
    cleanEnv.GIT_LITERAL_PATHSPECS = "1";

    try {
      const { stdout } = await execFileAsync("git", isolatedArgs, {
        cwd: this.repoRoot,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30_000,
        windowsHide: true,
        signal,
        env: cleanEnv,
      });
      return stdout;
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || String(err)).trim();
      throw new Error(`git ${args[0]} failed: ${msg}`);
    }
  }
}

function filterDiffHunks(diffText: string, policy: FileAccessPolicy): string {
  if (!diffText || !diffText.includes("diff --git ")) return diffText;
  const sections = diffText.split(/(?=^diff --git )/m);
  let omittedCount = 0;
  const kept = sections
    .map((sec) => {
      if (!sec.startsWith("diff --git ")) return sec;
      const firstLine = sec.split(/\r?\n/, 1)[0];
      const headerPaths: string[] = [];
      const m = /^diff --git (?:"?a\/(.+?)"?)\s+(?:"?b\/(.+?)"?)$/.exec(
        firstLine,
      );
      if (m) {
        headerPaths.push(m[1], m[2]);
      }
      const renameFrom = /^rename from (.+)$/m.exec(sec);
      if (renameFrom) headerPaths.push(renameFrom[1].trim());
      const renameTo = /^rename to (.+)$/m.exec(sec);
      if (renameTo) headerPaths.push(renameTo[1].trim());

      if (headerPaths.some((p) => isSensitiveSecretFile(p))) {
        return `${firstLine}\n[sensitive file diff omitted for safety]\n`;
      }
      if (headerPaths.some((p) => !policy.isFileAllowed(p))) {
        omittedCount++;
        return "";
      }
      return sec;
    })
    .join("");
  if (omittedCount > 0) {
    return `${kept.trimEnd()}${kept.trim() ? "\n" : ""}(... ${omittedCount} file diff(s) omitted by file access policy)\n`;
  }
  return kept;
}

function parseStatLinePaths(rawPath: string): string[] {
  const cleaned = rawPath.trim().replace(/^"|"$/g, "");
  // Handle git brace rename notation: dir/{old => new}/file.ts
  const braceMatch = /^(.*)\{([^}]*)\s*=>\s*([^}]*)\}(.*)$/.exec(cleaned);
  if (braceMatch) {
    const [, prefix, fromPart, toPart, suffix] = braceMatch;
    const fromPath = `${prefix}${fromPart}${suffix}`.replace(/\/+/g, "/").replace(/^\/+/, "");
    const toPath = `${prefix}${toPart}${suffix}`.replace(/\/+/g, "/").replace(/^\/+/, "");
    return [fromPath, toPath].filter(Boolean);
  }
  // Handle plain rename notation: old.ts => new.ts
  if (cleaned.includes(" => ")) {
    return cleaned
      .split(" => ")
      .map((p) => p.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  }
  return cleaned ? [cleaned] : [];
}

function filterStatOutput(statText: string, policy: FileAccessPolicy): string {
  if (!statText.trim()) return statText;
  const lines = statText.split(/\r?\n/);
  const out: string[] = [];
  let omittedCount = 0;

  for (const line of lines) {
    // Match ` path/to/file.ts | 12 +++---` or ` path/to/file.bin | Bin 0 -> 12 bytes`
    const m = /^\s*(.+?)\s+\|\s+(?:\d+|Bin\b)/.exec(line);
    if (m) {
      const paths = parseStatLinePaths(m[1]);
      if (paths.some((p) => isSensitiveSecretFile(p) || !policy.isFileAllowed(p))) {
        omittedCount++;
        continue;
      }
      out.push(line);
      continue;
    }
    // Replace trailing git stat summary line if any restricted files were omitted
    if (omittedCount > 0 && /^\s*\d+\s+files?\s+changed\b/.test(line)) {
      continue;
    }
    out.push(line);
  }

  if (omittedCount > 0) {
    out.push(`(... ${omittedCount} restricted file(s) omitted by access policy)`);
  }
  return out.join("\n");
}

function filterStatusLines(statusText: string, policy: FileAccessPolicy): string {
  if (!statusText) return statusText;
  let omittedCount = 0;
  const kept = statusText
    .split(/\r?\n/)
    .map((line) => {
      const filePart = line.slice(3).trim();
      if (!filePart) return line;
      const paths = filePart.split(" -> ").map((p) => p.replace(/^"|"$/g, ""));
      if (paths.some((p) => isSensitiveSecretFile(p))) {
        return `${line.slice(0, 3)}[sensitive file omitted]`;
      }
      if (paths.some((p) => !policy.isFileAllowed(p))) {
        omittedCount++;
        return null;
      }
      return line;
    })
    .filter((x): x is string => x !== null);
  if (omittedCount > 0) {
    kept.push(`(... ${omittedCount} file(s) omitted by file access policy)`);
  }
  return kept.join("\n");
}

function validateGitRef(ref: string): void {
  if (ref.startsWith("-")) {
    throw new Error(
      `Invalid git_ref "${ref}": refs cannot start with '-' (use staged=true for staged diffs).`,
    );
  }
  if (/[\r\n\0]/.test(ref)) {
    throw new Error("Invalid control character in git_ref.");
  }
}

function truncateUtf8(str: string, maxBytes: number, suffix: string): string {
  const buf = Buffer.from(str, "utf8");
  if (buf.byteLength <= maxBytes) return str;
  const sliced = buf.subarray(0, maxBytes).toString("utf8");
  return sliced + suffix;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function simpleGlobToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function asOptString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asOptBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function asOptNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
