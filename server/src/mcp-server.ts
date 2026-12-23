import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ProfileStored } from "../../shared/types.js";
import {
  ConfigStore,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  isMaskedApiKeyPlaceholder,
  maskProxyUrl,
  mergeCustomHeaders,
  sameUrlOrigin,
} from "./config-store.js";
import { HistoryStore } from "./history-store.js";
import { JobManager } from "./job-manager.js";
import {
  fetchModelsForProfile,
  testProfileConnection,
} from "./providers/index.js";

export const APP_RESOURCE_URI = "ui://code-reviewer/app.html";
export const APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

const ProtocolEnum = z.enum([
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
]);

const ReasoningEffortEnum = z.enum([
  "default",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const ProxyModeEnum = z.enum(["system", "direct", "custom"]);
const BudgetPresetEnum = z.enum([
  "light",
  "standard",
  "deep",
  "unlimited",
  "custom",
]);
const ReviewModeEnum = z.enum(["deep", "quick"]);
const ReviewTypeEnum = z.enum(["code", "plan", "advice", "discuss"]);
const VerdictEnum = z.enum([
  "lgtm",
  "approve_with_notes",
  "changes_requested",
]);

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

export interface CreateServerOptions {
  dataDir: string;
  uiHtmlPath: string;
  pluginRoot: string;
}

export function createCodeReviewerServer(options: CreateServerOptions): {
  server: McpServer;
  configStore: ConfigStore;
  historyStore: HistoryStore;
  jobManager: JobManager;
} {
  const configStore = new ConfigStore(options.dataDir);
  const historyStore = new HistoryStore(options.dataDir);
  const jobManager = new JobManager(options.dataDir, historyStore);
  const waitScriptPath = path.join(options.pluginRoot, "wait_job.py");

  const server = new McpServer(
    {
      name: "code-reviewer",
      version: "1.6.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // 1. UI Resource (single-file HTML bundle)
  server.registerResource(
    "Code Reviewer UI",
    APP_RESOURCE_URI,
    {
      description:
        "Interactive settings, API profile manager, live cross-review card, and review history UI for Code Reviewer.",
      mimeType: APP_RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = process.env.CODE_REVIEWER_APP_HTML || options.uiHtmlPath;
      const html = loadUiHtml(htmlPath);
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // 2. Entrypoint tool (global sidebar + aux_pane side pane)
  server.registerTool(
    "open_code_reviewer",
    {
      title: "Code Reviewer",
      description:
        "Open the Code Reviewer UI to configure external LLM API profiles, test connections, fetch models, and inspect full code review history.",
      inputSchema: {
        tab: z
          .enum(["profiles", "history", "review"])
          .optional()
          .describe("Optional initial tab to open."),
        review_id: z
          .string()
          .optional()
          .describe("Optional review ID to focus in the UI."),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Code Reviewer" },
            { type: "global", title: "Code Reviewer" },
          ],
        },
      },
    },
    async (args) => {
      const tab = args.tab ?? (args.review_id ? "history" : "profiles");
      const structured = {
        view: tab,
        review_id: args.review_id ?? null,
      };
      return {
        content: [
          {
            type: "text",
            text: `Opened Code Reviewer (${tab}).`,
          },
        ],
        structuredContent: structured,
      };
    },
  );

  // 3. Model-facing Pass-by-Reference cross-model review tool (async immediate return!)
  server.registerTool(
    "cross_review",
    {
      title: "Cross-Model Review, Advice & Multi-Round Discussion",
      description:
        "Start an independent background review, technical consultation, or multi-round two-way discussion using the configured external LLM API. Supports code/diff review ('code'), plan/architecture review ('plan'), optimization/design advice ('advice'), and multi-round collaborative discussion ('discuss' or continuing any prior review via session_id). PASS-BY-REFERENCE ONLY: pass only repo_path, concise intent/reply, and optional review_type/session_id/max_rounds/focus/files/allowed_paths/denied_paths/git_ref/mode/profile. NEVER pass source code or diffs in arguments. Returns immediately (<1s) with status='running', job_id, and wait_command.",
      inputSchema: {
        repo_path: z
          .string()
          .min(1)
          .describe("Absolute path to the repository root directory."),
        intent: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            "Concise 1-2 sentence description of the change intent. Do NOT paste code or diffs here.",
          ),
        focus: z
          .string()
          .max(1000)
          .optional()
          .describe(
            "Optional specific risk areas or invariants to prioritize during review.",
          ),
        files: z
          .array(z.string().min(1))
          .max(40)
          .optional()
          .describe(
            "Optional list of relative file paths inside repo_path to focus on.",
          ),
        allowed_paths: z
          .array(z.string().min(1).max(260))
          .max(60)
          .optional()
          .describe(
            "Optional hard allowlist of repo-relative files, directories, or globs (e.g. 'src/**', 'app/auth.ts', '*.ts') that the external model is permitted to access. Intersects with the profile's allowed_paths (cannot widen profile restrictions).",
          ),
        denied_paths: z
          .array(z.string().min(1).max(260))
          .max(60)
          .optional()
          .describe(
            "Optional hard denylist of repo-relative files, directories, or globs (e.g. 'secrets/', '*.env', 'src/proprietary.py') blocked from read_file, grep_search, list_files, and git_diff. Unions with the profile's denied_paths and always overrides allowlists.",
          ),
        git_ref: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Optional git ref or commit range (e.g. 'HEAD~1..HEAD', 'main...HEAD'). Omit to inspect working tree + staged changes.",
          ),
        mode: ReviewModeEnum.optional()
          .default("deep")
          .describe(
            "'deep' (default): multi-turn read-only agent inspecting repo, diffs & call chains. 'quick': single-turn fast pass.",
          ),
        review_type: ReviewTypeEnum.optional()
          .default("code")
          .describe(
            "'code' (default): code/diff bug & risk review. 'plan': review a design/architecture/implementation plan against the real codebase. 'advice': propose optimization/algorithm/refactoring recommendations. 'discuss': start or continue a multi-round two-way design discussion with round budget countdown & open questions.",
          ),
        session_id: z
          .string()
          .max(120)
          .optional()
          .describe(
            "Optional existing session_id (ses_...) or prior review_id (rev_...) to continue in the next round of a multi-round discussion (preserves prior arguments/positions with folded tool history).",
          ),
        max_rounds: z
          .number()
          .int()
          .min(2)
          .max(12)
          .optional()
          .describe(
            "Optional round limit (2..12) for a multi-round discussion session. Defaults to the active profile's default_max_rounds (6).",
          ),
        profile: z
          .string()
          .max(120)
          .optional()
          .describe(
            "Optional profile ID or profile name override. Defaults to the currently active profile.",
          ),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const profile = configStore.resolveProfile(args.profile);
      if (!profile) {
        const msg = args.profile
          ? `Review profile "${args.profile}" not found. Open the Code Reviewer panel to check available profiles.`
          : "No API review profile is configured yet. Open the Code Reviewer panel from the sidebar or side pane (+) menu to add and activate an API profile.";
        return {
          isError: true,
          content: [{ type: "text", text: msg }],
        };
      }

      if (!profile.model || !profile.model.trim()) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Active profile "${profile.name}" has no model configured. Open the Code Reviewer panel to pick a model.`,
            },
          ],
        };
      }

      try {
        const isPinnedProfile = Boolean(args.profile && args.profile.trim());
        const fallbackProfiles = isPinnedProfile
          ? []
          : configStore.getFailoverCandidates(profile.id);
        const job = jobManager.startJob({
          repo_path: args.repo_path,
          intent: args.intent,
          focus: args.focus,
          files: args.files,
          allowed_paths: args.allowed_paths,
          denied_paths: args.denied_paths,
          git_ref: args.git_ref,
          mode: args.mode ?? "deep",
          review_type: args.review_type ?? "code",
          session_id: args.session_id,
          max_rounds: args.max_rounds,
          profile,
          fallback_profiles: fallbackProfiles,
          onProfileSwitched: isPinnedProfile
            ? undefined
            : (newProfile) => {
                try {
                  configStore.setActiveProfile(newProfile.id);
                } catch {
                  // ignore if profile was concurrently deleted
                }
              },
        });

        const scriptArg = waitScriptPath.replace(/\\/g, "/");
        const dataDirArg = configStore.getDataDir().replace(/\\/g, "/");
        const pythonBin = process.platform === "win32" ? "python" : "python3";
        const waitCommand = `${pythonBin} "${scriptArg}" ${job.job_id} --data-dir "${dataDirArg}"`;

        const structured = {
          view: "review_result",
          status: "running",
          job_id: job.job_id,
          model: job.model,
          profile_name: job.profile_name,
          mode: job.mode,
          review_type: job.review_type ?? "code",
          session_id: job.session_id,
          round: job.round,
          max_rounds: job.max_rounds,
          step: job.step,
          max_steps: job.max_steps,
          max_duration_ms: job.max_duration_ms,
          budget_preset: job.budget_preset,
          current_action: job.current_action,
          started_at: job.started_at,
          elapsed_ms: 0,
          recent_trace: job.recent_trace,
        };

        const modelText = [
          `status: running`,
          `job_id: ${job.job_id}`,
          `profile: ${job.profile_name} (${job.model}, mode=${job.mode}, type=${job.review_type ?? "code"})`,
          `wait_command: ${waitCommand}`,
          `Next step: immediately invoke run_command with wait_command and WaitMsBeforeAsync=500, then end your turn to wait for automatic completion notification.`,
        ].join("\n");

        return {
          content: [{ type: "text", text: modelText }],
          structuredContent: structured,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to start cross-review (${profile.name} / ${profile.model}): ${errMsg}`,
            },
          ],
        };
      }
    },
  );

  // 4. Persistent Inline Result Card Tool (keeps final review card visible in chat after wakeup!)
  server.registerTool(
    "show_review_result",
    {
      title: "Show Review Result Card",
      description:
        "Render a persistent inline Cross Review result card in the conversation for a completed, failed, or cancelled review (by review_id or job_id). Call this right after wait_job.py finishes so the final verdict card remains permanently visible to the user.",
      inputSchema: {
        review_id: z
          .string()
          .optional()
          .describe("Review ID (rev_...) or Session ID (ses_...) returned by wait_job.py."),
        session_id: z
          .string()
          .optional()
          .describe("Alias for review_id when showing a completed or paused discussion session (ses_...)."),
        job_id: z
          .string()
          .optional()
          .describe("Job ID (e.g. job_...) for completed, failed, or cancelled jobs."),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const targetReviewId = args.review_id || args.session_id;
      if (targetReviewId) {
        const rec = historyStore.getDetail(targetReviewId);
        if (rec) {
          const structured = {
            view: "review_result",
            status: "done",
            review_id: rec.id,
            session_id: rec.session_id,
            round: rec.round,
            max_rounds: rec.max_rounds,
            consensus_status: rec.consensus_status,
            open_questions: rec.open_questions,
            report_path: rec.report_path,
            failover_events: rec.failover_events,
            job_id: args.job_id,
            verdict: rec.verdict,
            summary: rec.summary,
            blocking_count: rec.blocking_count,
            risk_count: rec.risk_count,
            suggestion_count: rec.suggestion_count,
            profile_name: rec.profile_name,
            model: rec.model,
            mode: rec.mode,
            review_type: rec.review_type ?? "code",
            turns: rec.turns,
            duration_ms: rec.duration_ms,
            created_at: rec.created_at,
          };
          return {
            content: [
              {
                type: "text",
                text: rec.session_id
                  ? `Displayed discussion card for ${rec.id} (Round ${rec.round ?? 1}/${rec.max_rounds ?? 6}, status: ${rec.consensus_status ?? "open"}).`
                  : `Displayed review card for ${rec.id} (${rec.verdict.toUpperCase()}: ${rec.blocking_count} blocking, ${rec.risk_count} risk, ${rec.suggestion_count} suggestion).`,
              },
            ],
            structuredContent: structured,
          };
        }
      }

      if (args.job_id) {
        const job = jobManager.getProgress(args.job_id);
        if (job) {
          const structured = {
            view: "review_result",
            status: job.status,
            job_id: job.job_id,
            review_id: job.review_id,
            session_id: job.session_id,
            round: job.round,
            max_rounds: job.max_rounds,
            consensus_status: job.consensus_status,
            open_questions: job.open_questions,
            report_path: job.report_path,
            failover_events: job.failover_events,
            verdict: job.verdict,
            summary: job.summary,
            blocking_count: job.blocking_count ?? 0,
            risk_count: job.risk_count ?? 0,
            suggestion_count: job.suggestion_count ?? 0,
            profile_name: job.profile_name,
            model: job.model,
            mode: job.mode,
            review_type: job.review_type ?? "code",
            step: job.step,
            max_steps: job.max_steps,
            max_duration_ms: job.max_duration_ms,
            turns: job.turns ?? job.step,
            duration_ms: job.duration_ms ?? job.elapsed_ms,
            elapsed_ms: job.elapsed_ms,
            started_at: job.started_at,
            current_action: job.current_action,
            recent_trace: job.recent_trace,
            error_title: job.error_title,
            error: job.error,
            cancelled_at_step: job.cancelled_at_step,
          };
          return {
            content: [
              {
                type: "text",
                text: `Displayed review card for ${job.job_id} (status: ${job.status}).`,
              },
            ],
            structuredContent: structured,
          };
        }
      }

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Review or job not found (review_id=${args.review_id ?? ""}, job_id=${args.job_id ?? ""}).`,
          },
        ],
      };
    },
  );

  // =========================================================================
  // App-Only Tools (visibility: ["app"]) — hidden from AGY model
  // =========================================================================

  server.registerTool(
    "get_job_progress",
    {
      title: "Get Review Job Progress",
      description:
        "App-only: Poll live progress and final structured result for a background cross_review job.",
      inputSchema: {
        job_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const job = jobManager.getProgress(args.job_id);
        return appJsonResult({
          found: Boolean(job),
          job,
        });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "cancel_job",
    {
      title: "Cancel Review Job",
      description:
        "App-only: Cancel a currently running background cross_review job immediately.",
      inputSchema: {
        job_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = jobManager.cancelJob(args.job_id);
        return appJsonResult(res);
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_get_state",
    {
      title: "Get Code Reviewer State",
      description:
        "App-only: Load initial UI state (masked profiles, active profile ID, and recent history summaries).",
      inputSchema: {
        history_limit: z.number().int().min(1).max(100).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { active_profile_id, auto_failover, profiles } =
        configStore.listPublic();
      const history = historyStore.list({ limit: args.history_limit ?? 30 });
      return appJsonResult({
        active_profile_id,
        auto_failover,
        profiles,
        recent_history: history.items,
        total_history_count: history.total,
      });
    },
  );

  server.registerTool(
    "app_list_profiles",
    {
      title: "List Profiles",
      description:
        "App-only: List all saved API profiles (API keys are masked).",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      return appJsonResult(configStore.listPublic());
    },
  );

  server.registerTool(
    "app_save_profile",
    {
      title: "Save Profile",
      description:
        "App-only: Create or update an API profile. Leave api_key empty when updating to preserve the existing stored key.",
      inputSchema: {
        id: z.string().optional(),
        name: z.string().min(1).max(100),
        protocol: ProtocolEnum,
        base_url: z.string().min(1).max(500),
        api_key: z.string().max(500).optional(),
        model: z.string().max(200).default(""),
        reasoning_effort: ReasoningEffortEnum.optional().default("default"),
        thinking_budget_tokens: z
          .number()
          .int()
          .min(1024)
          .max(128000)
          .nullable()
          .optional(),
        fast_mode: z.boolean().optional().default(false),
        proxy_mode: ProxyModeEnum.optional().default("system"),
        proxy_url: z.string().max(500).optional(),
        max_tokens: z.number().int().min(256).max(128000).optional(),
        timeout_ms: z.number().int().min(5000).max(600000).optional(),
        budget_preset: BudgetPresetEnum.optional(),
        max_turns: z.number().int().min(0).max(200).optional(),
        max_duration_ms: z.number().int().min(0).max(3600000).optional(),
        default_max_rounds: z.number().int().min(2).max(12).optional(),
        allowed_paths: z.array(z.string().min(1).max(260)).max(100).optional(),
        denied_paths: z.array(z.string().min(1).max(260)).max(100).optional(),
        failover_enabled: z.boolean().optional(),
        custom_headers: z.record(z.string(), z.string()).optional(),
        set_active: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = configStore.saveProfile(args);
        return appJsonResult({
          ok: true,
          ...res,
        });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_delete_profile",
    {
      title: "Delete Profile",
      description: "App-only: Delete a saved API profile by ID.",
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = configStore.deleteProfile(args.id);
        return appJsonResult({ ok: true, ...res });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_set_active_profile",
    {
      title: "Set Active Profile",
      description: "App-only: Switch the active API profile.",
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = configStore.setActiveProfile(args.id);
        return appJsonResult({ ok: true, ...res });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_set_failover_settings",
    {
      title: "Set Auto-Failover Settings",
      description:
        "App-only: Enable or disable automatic routing to backup profiles after 2 consecutive failures on a source.",
      inputSchema: {
        auto_failover: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = configStore.setAutoFailover(args.auto_failover);
        return appJsonResult({ ok: true, ...res });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_reorder_profiles",
    {
      title: "Reorder Profiles",
      description:
        "App-only: Reorder saved API profiles to set automatic failover priority.",
      inputSchema: {
        profile_ids: z.array(z.string().min(1)).max(100),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = configStore.reorderProfiles(args.profile_ids);
        return appJsonResult({ ok: true, ...res });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_fetch_models",
    {
      title: "Fetch Models",
      description:
        "App-only: Request /v1/models using either a saved profile_id or unsaved form fields.",
      inputSchema: {
        profile_id: z.string().optional(),
        protocol: ProtocolEnum.optional(),
        base_url: z.string().optional(),
        api_key: z.string().optional(),
        proxy_mode: ProxyModeEnum.optional(),
        proxy_url: z.string().optional(),
        timeout_ms: z.number().int().min(5000).max(120000).optional(),
        custom_headers: z.record(z.string(), z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const effective = resolveDraftProfile(configStore, args);
        const result = await fetchModelsForProfile(effective);
        return appJsonResult(result);
      } catch (err) {
        return appJsonResult({
          ok: false,
          endpoint: "",
          status_code: null,
          latency_ms: 0,
          models: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  server.registerTool(
    "app_test_connection",
    {
      title: "Test Connection",
      description:
        "App-only: Test connectivity and authentication for a saved profile or unsaved form draft.",
      inputSchema: {
        profile_id: z.string().optional(),
        protocol: ProtocolEnum.optional(),
        base_url: z.string().optional(),
        api_key: z.string().optional(),
        model: z.string().optional(),
        fast_mode: z.boolean().optional(),
        proxy_mode: ProxyModeEnum.optional(),
        proxy_url: z.string().optional(),
        timeout_ms: z.number().int().min(5000).max(120000).optional(),
        custom_headers: z.record(z.string(), z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const effective = resolveDraftProfile(configStore, args);
        const result = await testProfileConnection(effective);
        return appJsonResult(result);
      } catch (err) {
        return appJsonResult({
          ok: false,
          endpoint: "",
          status_code: null,
          latency_ms: 0,
          message: "Invalid configuration.",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  server.registerTool(
    "app_list_history",
    {
      title: "List Review History",
      description:
        "App-only: List saved code review summaries sorted newest first.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional().default(50),
        offset: z.number().int().min(0).optional().default(0),
        verdict: VerdictEnum.optional(),
        search: z.string().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = historyStore.list(args);
      return appJsonResult(res);
    },
  );

  server.registerTool(
    "app_get_history_detail",
    {
      title: "Get Review Detail",
      description:
        "App-only: Read the complete saved review report, findings, and tool trace by review_id.",
      inputSchema: {
        review_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const record = historyStore.getDetail(args.review_id);
        return appJsonResult({
          found: Boolean(record),
          record,
        });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  server.registerTool(
    "app_delete_history",
    {
      title: "Delete Review History",
      description:
        "App-only: Delete a single review history entry by review_id, batch delete via review_ids, or clear all when clear_all=true. Also cleans up linked local Markdown reports, empty .code-reviewer folders, and job files.",
      inputSchema: {
        review_id: z.string().optional(),
        review_ids: z.array(z.string().min(1)).max(200).optional(),
        clear_all: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.clear_all) {
          const count = historyStore.clearAll();
          return appJsonResult({ ok: true, deleted_count: count });
        }
        if (Array.isArray(args.review_ids) && args.review_ids.length > 0) {
          const count = historyStore.deleteMany(args.review_ids);
          return appJsonResult({ ok: true, deleted_count: count });
        }
        if (!args.review_id) {
          throw new Error("Provide review_id, review_ids, or set clear_all=true.");
        }
        const deleted = historyStore.delete(args.review_id);
        return appJsonResult({ ok: true, deleted_count: deleted ? 1 : 0 });
      } catch (err) {
        return appErrorResult(err);
      }
    },
  );

  return { server, configStore, historyStore, jobManager };
}

function resolveDraftProfile(
  configStore: ConfigStore,
  args: {
    profile_id?: string;
    protocol?: ProfileStored["protocol"];
    base_url?: string;
    api_key?: string;
    model?: string;
    fast_mode?: boolean;
    proxy_mode?: ProfileStored["proxy_mode"];
    proxy_url?: string;
    timeout_ms?: number;
    custom_headers?: Record<string, string>;
  },
): ProfileStored {
  const existing = args.profile_id
    ? configStore.getStoredById(args.profile_id)
    : undefined;

  const baseUrl = (args.base_url ?? existing?.base_url ?? "").trim();
  if (!baseUrl) {
    throw new Error("base_url is required.");
  }

  // Bind saved-key fallback to the saved origin so editing base_url to a different host never leaks credentials
  const canReuseStoredKey =
    Boolean(existing) &&
    (!args.base_url || sameUrlOrigin(args.base_url, existing!.base_url));

  const apiKey =
    canReuseStoredKey && isMaskedApiKeyPlaceholder(args.api_key, existing!.api_key)
      ? existing!.api_key
      : (args.api_key ?? "").trim();

  const rawProxy =
    args.proxy_url !== undefined ? args.proxy_url.trim() : existing?.proxy_url;
  const effectiveProxyUrl =
    existing?.proxy_url && rawProxy && rawProxy === maskProxyUrl(existing.proxy_url)
      ? existing.proxy_url
      : rawProxy;

  const effectiveHeaders =
    args.custom_headers !== undefined
      ? mergeCustomHeaders(
          args.custom_headers,
          existing?.custom_headers,
          canReuseStoredKey,
        )
      : canReuseStoredKey
        ? existing?.custom_headers
        : undefined;

  const now = new Date().toISOString();
  return {
    id: existing?.id ?? "draft",
    name: existing?.name ?? "Draft",
    protocol: args.protocol ?? existing?.protocol ?? "openai_chat",
    base_url: baseUrl,
    api_key: apiKey,
    model: (args.model ?? existing?.model ?? "").trim(),
    reasoning_effort: existing?.reasoning_effort ?? "default",
    thinking_budget_tokens: existing?.thinking_budget_tokens ?? null,
    fast_mode: args.fast_mode ?? existing?.fast_mode ?? false,
    proxy_mode: args.proxy_mode ?? existing?.proxy_mode ?? "system",
    proxy_url: effectiveProxyUrl,
    max_tokens: existing?.max_tokens ?? DEFAULT_MAX_TOKENS,
    timeout_ms: args.timeout_ms ?? existing?.timeout_ms ?? DEFAULT_TIMEOUT_MS,
    max_turns: existing?.max_turns ?? DEFAULT_MAX_TURNS,
    allowed_paths: existing?.allowed_paths,
    denied_paths: existing?.denied_paths,
    custom_headers: effectiveHeaders,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

function loadUiHtml(htmlPath: string): string {
  if (fs.existsSync(htmlPath)) {
    const content = fs.readFileSync(htmlPath, "utf8");
    if (content.trim().length > 0) return content;
  }
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Code Reviewer</title></head>
<body style="font-family:system-ui,sans-serif;padding:20px;">
  <h2>Code Reviewer UI bundle not found</h2>
  <p>Expected HTML file at: <code>${escapeHtml(htmlPath)}</code></p>
  <p>Run <code>npm run build</code> to build the single-file UI bundle.</p>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function appJsonResult(payload: object) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function appErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const payload = { ok: false, error: message };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
