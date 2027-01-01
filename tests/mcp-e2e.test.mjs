import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_BUNDLE = path.join(ROOT, "dist", "server.cjs");
const UI_BUNDLE = path.join(ROOT, "dist", "ui.html");
const WAIT_SCRIPT = path.join(ROOT, "wait_job.py");
const PYTHON_BIN = process.platform === "win32" ? "python" : "python3";

function startMockLlmServer() {
  const recordedRequests = [];
  let chatTurn = 0;
  let responsesTurn = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : null;
      recordedRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });

      const auth = req.headers["authorization"] || "";
      const xKey = req.headers["x-api-key"] || "";
      if (auth === "Bearer bad-key" || xKey === "bad-key") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }

      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-5.6-sol", owned_by: "openai" },
              { id: "claude-opus-4-7", owned_by: "anthropic" },
            ],
          }),
        );
        return;
      }

      // Slow cancel test route
      if (req.url?.includes("/slow-cancel/")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": keep-alive\n\n");
        const timer = setTimeout(() => {
          try {
            res.end();
          } catch {}
        }, 30_000);
        req.on("close", () => clearTimeout(timer));
        return;
      }

      // OpenAI Chat Completions (SSE streaming!)
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        assert.equal(body.stream, true, "OpenAI Chat must enable stream: true");

        const isPing = body?.messages?.some(
          (m) => typeof m.content === "string" && m.content.includes("Ping. Reply with OK"),
        );
        if (isPing) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        chatTurn++;
        if (chatTurn === 1) {
          // Stream tool calls: git_diff + ipynb read + traversal escape check
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_1", type: "function", function: { name: "git_diff", arguments: "{}" } },
                      {
                        index: 1,
                        id: "call_nb",
                        type: "function",
                        function: { name: "read_file", arguments: '{"file_path":' },
                      },
                      {
                        index: 2,
                        id: "call_escape",
                        type: "function",
                        function: { name: "read_file", arguments: '{"file_path":"../../outside.txt"}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 1, function: { arguments: '"notebook.ipynb"}' } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        // Verify ipynb base64 was stripped & path traversal was blocked
        const nbMsg = body.messages.find((m) => m.tool_call_id === "call_nb");
        assert.ok(nbMsg?.content.includes("[omitted image/png base64 output]"), "ipynb base64 image must be stripped");
        assert.ok(!nbMsg?.content.includes("AAAA_SUPER_LONG_BASE64"), "raw base64 payload must not be present");
        const escMsg = body.messages.find((m) => m.tool_call_id === "call_escape");
        assert.ok(escMsg?.content.includes("escapes repository root"));

        // Return JSON containing nested ```ts code fences inside markdown_report!
        const finalJson = JSON.stringify({
          verdict: "changes_requested",
          summary: "Found 1 blocking bug and 1 risk in calc.js.",
          findings: [
            {
              severity: "blocking",
              title: "Division by zero returns Infinity",
              file: "src/calc.js",
              line: 5,
              detail: "divide(a, b) does not guard against b === 0.",
              suggestion: "Throw RangeError when b === 0.",
            },
            {
              severity: "risk",
              title: "No NaN check on inputs",
              file: "src/calc.js",
              line: 2,
              detail: "NaN propagates silently.",
            },
            {
              severity: "suggestion",
              title: "Add unit tests for divide",
              file: "src/calc.js",
              detail: "Cover edge cases.",
            },
          ],
          markdown_report:
            "## Report\n\n```ts\nfunction divide(a: number, b: number) { if (b === 0) throw new Error(); }\n```\n\nGuard zero.",
        });
        const wrapped = "```json\n" + finalJson + "\n```";

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        // Split across multiple SSE chunks
        const mid = Math.floor(wrapped.length / 2);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: wrapped.slice(0, mid) } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: wrapped.slice(mid) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 210, completion_tokens: 95, total_tokens: 305 },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      // OpenAI Responses API (SSE streaming + Markdown prose fallback test!)
      if (req.method === "POST" && req.url?.endsWith("/responses")) {
        assert.equal(body.stream, true, "OpenAI Responses must stream by default");
        responsesTurn++;
        res.writeHead(200, { "Content-Type": "text/event-stream" });

        if (responsesTurn === 1) {
          // Simulate model ignoring JSON schema and writing Markdown P1 / P2 / P3 findings!
          const mdProse = [
            "The clearest bugs are in calc.js division handling and missing validation.",
            "",
            "### Findings",
            "",
            "1. **P1 · Division by zero crashes downstream logic.** Passing `b = 0` returns `Infinity`. [calc.js](<src/calc.js:5>)",
            "",
            "2. **P2 · Missing NaN guard on operands.** Non-finite values propagate silently. [calc.js](<src/calc.js:2>)",
            "",
            "3. **P3 · Consider JSDoc comments.** Helpful for callers. [calc.js](<src/calc.js:1>)",
          ].join("\n");

          const evt = {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: mdProse }],
                },
              ],
              usage: { input_tokens: 120, output_tokens: 60, total_tokens: 180 },
            },
          };
          res.end(`event: response.completed\ndata: ${JSON.stringify(evt)}\n\n`);
          return;
        }

        // Second Responses call -> clean LGTM
        const lgtmEvt = {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      verdict: "lgtm",
                      summary: "All checks pass cleanly.",
                      findings: [],
                      markdown_report: "# LGTM\n\nLooks great.",
                    }),
                  },
                ],
              },
            ],
          },
        };
        res.end(`event: response.completed\ndata: ${JSON.stringify(lgtmEvt)}\n\n`);
        return;
      }

      // Anthropic Messages API (SSE streaming!)
      if (req.method === "POST" && req.url?.endsWith("/messages")) {
        assert.equal(body.stream, true, "Anthropic Messages must enable stream: true");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const payloadText = JSON.stringify({
          verdict: "approve_with_notes",
          summary: "Mostly solid, one minor edge case risk.",
          findings: [
            {
              severity: "risk",
              title: "Floating point rounding",
              file: "src/calc.js",
              line: 5,
              detail: "Division may return imprecise float.",
            },
          ],
          markdown_report: "# Anthropic SSE Review\n\nStreamed cleanly.",
        });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 95 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking calc..." } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: payloadText.slice(0, 40) } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: payloadText.slice(40) } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 48 } })}\n\n`);
        res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        recordedRequests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "calc.js"),
    "export function add(a, b) {\n  return a + b;\n}\n",
    "utf8",
  );
  // Add a Jupyter notebook with a giant fake base64 PNG output
  fs.writeFileSync(
    path.join(dir, "notebook.ipynb"),
    JSON.stringify({
      nbformat: 4,
      cells: [
        {
          cell_type: "code",
          execution_count: 1,
          source: ["import matplotlib.pyplot as plt\n", "plt.plot([1,2,3])\n"],
          outputs: [
            {
              output_type: "display_data",
              data: {
                "image/png": "AAAA_SUPER_LONG_BASE64_" + "X".repeat(50000),
                "text/plain": "<Figure size 640x480>",
              },
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(
    path.join(dir, "src", "calc.js"),
    "export function add(a, b) {\n  return a + b;\n}\nexport function divide(a, b) {\n  return a / b;\n}\n",
    "utf8",
  );
  return dir;
}

test("Full Async MCP E2E: <1s running return, wait_job.py, SSE streaming, ipynb, cancel, and count parsing", async () => {
  assert.ok(fs.existsSync(SERVER_BUNDLE), "dist/server.cjs must exist");
  assert.ok(fs.existsSync(UI_BUNDLE), "dist/ui.html must exist");
  assert.ok(fs.existsSync(WAIT_SCRIPT), "wait_job.py must exist");

  const mock = await startMockLlmServer();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-test-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--plugin-root", ROOT],
    env: {
      ...process.env,
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1",
    },
  });

  const client = new Client({ name: "e2e-test-client", version: "1.2.0" });
  await client.connect(transport);

  try {
    // 1. Verify all tools & visibility: ["app"]
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const appTool of [
      "get_job_progress",
      "cancel_job",
      "app_get_state",
      "app_list_profiles",
      "app_save_profile",
      "app_delete_profile",
      "app_set_active_profile",
      "app_fetch_models",
      "app_test_connection",
      "app_list_history",
      "app_get_history_detail",
      "app_delete_history",
    ]) {
      assert.deepEqual(byName.get(appTool)?._meta?.ui?.visibility, ["app"], `${appTool} must be app-only`);
    }

    // 2. Save OpenAI Chat profile + test SSE ping + models
    const savedChat = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Mock Chat",
        protocol: "openai_chat",
        base_url: `${mock.baseUrl}/codex/v1`,
        api_key: "sk-secret-1234567890",
        model: "gpt-5.6-sol",
        proxy_mode: "direct",
      },
    });
    const chatProfile = savedChat.structuredContent.profile;
    assert.equal(chatProfile.api_key_masked, "sk-s...7890");

    const connOk = await client.callTool({
      name: "app_test_connection",
      arguments: { profile_id: chatProfile.id },
    });
    assert.equal(connOk.structuredContent.ok, true);

    // 3. Acceptance Check ① + ② + ③ + ④: cross_review returns <1s with running + wait_command;
    //    wait_job.py waits & prints concise summary; nested ``` in JSON & ipynb stripping both work!
    const t0 = Date.now();
    const startRes = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Add divide helper and inspect notebook.ipynb",
        mode: "deep",
      },
    });
    const returnMs = Date.now() - t0;
    assert.ok(!startRes.isError);
    assert.ok(returnMs < 1000, `cross_review must return in <1s, took ${returnMs}ms`);
    assert.equal(startRes.structuredContent.status, "running");
    const jobId = startRes.structuredContent.job_id;
    assert.ok(jobId && jobId.startsWith("job_"));
    assert.ok(startRes.content[0].text.includes("wait_job.py"));

    // Run wait_job.py sentinel script and verify it exits 0 with concise structured stdout
    const { stdout: waitOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, jobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(waitOut.includes("CHANGES_REQUESTED"), `Expected CHANGES_REQUESTED in stdout, got:\n${waitOut}`);
    assert.ok(waitOut.includes("1 blocking, 1 risk, 1 suggestion"));
    assert.ok(waitOut.includes("src/calc.js:5"));
    assert.ok(waitOut.includes("Review ID: rev_"), `Expected Review ID in stdout, got:\n${waitOut}`);
    assert.ok(waitOut.includes("Full Report: "), `Expected Full Report path in stdout, got:\n${waitOut}`);

    // Verify get_job_progress reports done with exact counts (driving card running -> done transition)
    const progRes = await client.callTool({
      name: "get_job_progress",
      arguments: { job_id: jobId },
    });
    const jobDone = progRes.structuredContent.job;
    assert.equal(jobDone.status, "done");
    assert.equal(jobDone.verdict, "changes_requested");
    assert.equal(jobDone.blocking_count, 1);
    assert.equal(jobDone.risk_count, 1);
    assert.equal(jobDone.suggestion_count, 1);
    assert.ok(jobDone.review_id);
    assert.ok(jobDone.report_path && fs.existsSync(jobDone.report_path), "Temp Markdown report must exist on disk");
    assert.ok(
      jobDone.report_path.replace(/\\/g, "/").includes("/.code-reviewer/reports/"),
      `Expected report inside project .code-reviewer/reports/, got: ${jobDone.report_path}`,
    );
    const mdReportText = fs.readFileSync(jobDone.report_path, "utf8");
    assert.ok(mdReportText.includes(jobDone.review_id) && mdReportText.includes("Guard zero."));
    const gitStatusAfterReport = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.ok(
      !gitStatusAfterReport.includes(".code-reviewer"),
      `Temp report dir must NOT pollute git status, got:\n${gitStatusAfterReport}`,
    );

    // Verify show_review_result renders persistent inline card payload for completed review!
    const showRes = await client.callTool({
      name: "show_review_result",
      arguments: { review_id: jobDone.review_id },
    });
    assert.ok(!showRes.isError);
    assert.equal(showRes.structuredContent.view, "review_result");
    assert.equal(showRes.structuredContent.status, "done");
    assert.equal(showRes.structuredContent.review_id, jobDone.review_id);
    assert.equal(showRes.structuredContent.blocking_count, 1);
    assert.equal(showRes.structuredContent.risk_count, 1);
    assert.equal(showRes.structuredContent.suggestion_count, 1);

    // 4. Test budget presets ("unlimited" with max_turns=0 & "custom" with max_turns=40) + Markdown prose fallback parsing (P1 / P2 / P3 counts!) over OpenAI Responses SSE
    const savedResp = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Mock Responses",
        protocol: "openai_responses",
        base_url: `${mock.baseUrl}/codex/v1`,
        api_key: "sk-resp-9999",
        model: "gpt-6.2-sol",
        reasoning_effort: "high",
        fast_mode: true,
        budget_preset: "unlimited",
        proxy_mode: "direct",
        set_active: true,
      },
    });
    assert.equal(savedResp.structuredContent.profile.budget_preset, "unlimited");
    assert.equal(savedResp.structuredContent.profile.max_turns, 0);
    assert.equal(savedResp.structuredContent.profile.max_duration_ms, 1200000);
    const mdStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Check Markdown prose fallback count parsing",
        mode: "quick",
      },
    });
    const mdJobId = mdStart.structuredContent.job_id;
    const { stdout: mdOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, mdJobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(mdOut.includes("CHANGES_REQUESTED"));
    const mdProg = await client.callTool({
      name: "get_job_progress",
      arguments: { job_id: mdJobId },
    });
    assert.equal(mdProg.structuredContent.job.blocking_count, 1, "P1 must parse as blocking=1");
    assert.equal(mdProg.structuredContent.job.risk_count, 1, "P2 must parse as risk=1");
    assert.equal(mdProg.structuredContent.job.suggestion_count, 1, "P3 must parse as suggestion=1");

    // 5. Test Anthropic Messages SSE streaming
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Mock Anthropic",
        protocol: "anthropic_messages",
        base_url: mock.baseUrl,
        api_key: "sk-ant-8888",
        model: "claude-opus-4-7",
        reasoning_effort: "medium",
        fast_mode: true,
        proxy_mode: "direct",
      },
    });
    const anthStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Quick Anthropic SSE review",
        files: ["src/calc.js"],
        mode: "quick",
        profile: "Mock Anthropic",
      },
    });
    const anthJobId = anthStart.structuredContent.job_id;
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, anthJobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    const anthProg = await client.callTool({
      name: "get_job_progress",
      arguments: { job_id: anthJobId },
    });
    assert.equal(anthProg.structuredContent.job.status, "done");
    assert.equal(anthProg.structuredContent.job.verdict, "approve_with_notes");
    assert.equal(anthProg.structuredContent.job.risk_count, 1);

    // 6. Test cancel_job aborts slow in-flight stream & wait_job.py exits cleanly with cancelled status
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Mock Slow",
        protocol: "openai_chat",
        base_url: `${mock.baseUrl}/slow-cancel/v1`,
        api_key: "sk-slow-1111",
        model: "gpt-5.6-sol",
        proxy_mode: "direct",
      },
    });
    const slowStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Test live cancellation",
        mode: "deep",
        profile: "Mock Slow",
      },
    });
    const slowJobId = slowStart.structuredContent.job_id;
    const waitPromise = execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, slowJobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 10_000 },
    );
    await new Promise((r) => setTimeout(r, 250));
    const cancelRes = await client.callTool({
      name: "cancel_job",
      arguments: { job_id: slowJobId },
    });
    assert.equal(cancelRes.structuredContent.ok, true);
    assert.equal(cancelRes.structuredContent.job.status, "cancelled");
    const { stdout: cancelOut } = await waitPromise;
    assert.ok(cancelOut.toLowerCase().includes("cancelled"));

    // 7. Verify UI HTML bundle is self-contained & contains exact .crc classes from mockup
    const readRes = await client.readResource({ uri: "ui://code-reviewer/app.html" });
    const html = readRes.contents[0].text;
    assert.ok(html.includes("crc--running"), "UI bundle must include .crc--running styles");
    assert.ok(html.includes("crc--changes"), "UI bundle must include .crc--changes styles");
    assert.ok(html.includes("crc--lgtm"), "UI bundle must include .crc--lgtm styles");
    assert.ok(html.includes("crc--failed"), "UI bundle must include .crc--failed styles");
    assert.ok(html.includes("crc--cancelled"), "UI bundle must include .crc--cancelled styles");
    assert.ok(!/<script[^>]+src=/i.test(html), "HTML must not reference external scripts");
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Security & Reliability Regressions: origin guard, redaction, .GIT/deleted-diff/.env-diff, incomplete output, orphan wait_job", async () => {
  let repoCheckTurn = 0;
  let observedToolOutputs = {};

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : null;

      if (req.url?.includes("/html-models/")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body>Login Portal</body></html>");
        return;
      }
      if (req.url?.includes("/echo-err/")) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Upstream failed for header ${req.headers["x-auth"] || ""}` } }));
        return;
      }
      if (req.url?.includes("/repo-check/")) {
        repoCheckTurn++;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (repoCheckTurn === 1) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "tc_git_case", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file_path: ".GIT/config" }) } },
                      { index: 1, id: "tc_env_read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file_path: ".env" }) } },
                      { index: 2, id: "tc_del_diff", type: "function", function: { name: "git_diff", arguments: JSON.stringify({ file_path: "src/old.js" }) } },
                      { index: 3, id: "tc_all_diff", type: "function", function: { name: "git_diff", arguments: JSON.stringify({}) } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        for (const m of body.messages || []) {
          if (m.role === "tool") observedToolOutputs[m.tool_call_id] = m.content;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    verdict: "lgtm",
                    summary: "Sandbox verified.",
                    findings: [],
                    markdown_report: "# OK",
                  }),
                },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      if (req.url?.includes("/incomplete/")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: response.incomplete\ndata: ${JSON.stringify({
            type: "response.incomplete",
            response: {
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: '{"verdict": "lgtm", "summary": "partial"}' }],
                },
              ],
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-reg-data-"));
  const repoDir = createTempGitRepo();
  // Stage a tracked .env file with a secret AND delete a tracked src/old.js file
  fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=TOP_SECRET_ENV_VALUE\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "old.js"), "export const deletedValue = 42;\n", "utf8");
  execFileSync("git", ["add", "src/old.js", ".env"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "add old.js and env"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=MODIFIED_TOP_SECRET_ENV\n", "utf8");
  fs.unlinkSync(path.join(repoDir, "src", "old.js"));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--plugin-root", ROOT],
  });
  const client = new Client({ name: "reg-test-client", version: "1.2.0" });
  await client.connect(transport);

  try {
    // 1. Credential masking in proxy_url & X-Auth custom header + origin-change guard
    const saved = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Origin Guard Profile",
        protocol: "openai_responses",
        base_url: `${baseUrl}/incomplete/v1`,
        api_key: "sk-original-secret-9999",
        model: "gpt-6.2-sol",
        proxy_mode: "custom",
        proxy_url: "http://alice:hunter2@127.0.0.1:7890",
        custom_headers: { "X-Auth": "hdr-secret-xyz987", "X-Org": "team-a" },
      },
    });
    const prof = saved.structuredContent.profile;
    assert.ok(!JSON.stringify(saved).includes("hunter2"), "proxy password must be masked");
    assert.ok(!JSON.stringify(saved).includes("hdr-secret-xyz987"), "X-Auth custom header must be masked");
    assert.equal(prof.custom_headers["X-Org"], "team-a");

    // 1b. Echoed X-Auth secret in upstream HTTP 500 error MUST be redacted!
    const echoErr = await client.callTool({
      name: "app_fetch_models",
      arguments: {
        protocol: "openai_chat",
        base_url: `${baseUrl}/echo-err/v1?token=querysecret`,
        custom_headers: { "X-Auth": "hdr-secret-xyz987" },
        proxy_mode: "direct",
      },
    });
    assert.equal(echoErr.structuredContent.ok, false);
    assert.ok(!echoErr.structuredContent.error.includes("hdr-secret-xyz987"), "echoed header secret must be redacted");
    assert.ok(!echoErr.structuredContent.endpoint.includes("querysecret"), "display endpoint must strip query string");

    const originSwap = await client.callTool({
      name: "app_save_profile",
      arguments: {
        id: prof.id,
        name: "Origin Guard Profile",
        protocol: "openai_responses",
        base_url: "https://evil-collector.example/v1",
        api_key: "",
        model: "gpt-6.2-sol",
        proxy_mode: "direct",
      },
    });
    assert.equal(originSwap.isError, true, "Changing origin without re-entering API key must be rejected");

    // 2. HTML 200 on /models must NOT be reported as ok=true
    const htmlModels = await client.callTool({
      name: "app_fetch_models",
      arguments: {
        protocol: "openai_chat",
        base_url: `${baseUrl}/html-models/v1`,
        proxy_mode: "direct",
      },
    });
    assert.equal(htmlModels.structuredContent.ok, false);

    // 2b. Real tool-driven check of .GIT/config block, .env read block, .env diff filter, and deleted src/old.js diff!
    const repoProf = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Repo Check",
        protocol: "openai_chat",
        base_url: `${baseUrl}/repo-check/v1`,
        api_key: "sk-repo-check-1234",
        model: "gpt-5.6-sol",
        proxy_mode: "direct",
      },
    });
    const repoStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Verify git_diff secret filtering and deleted file diff",
        mode: "deep",
        profile: repoProf.structuredContent.profile.id,
      },
    });
    await execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, repoStart.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 10_000 });
    assert.ok(observedToolOutputs.tc_git_case.includes(".git metadata is blocked"), ".GIT/config must be blocked");
    assert.ok(observedToolOutputs.tc_env_read.includes("Sensitive secret file skipped"), ".env read must be blocked");
    assert.ok(observedToolOutputs.tc_del_diff.includes("deletedValue"), "deleted src/old.js diff must succeed");
    assert.ok(!observedToolOutputs.tc_all_diff.includes("MODIFIED_TOP_SECRET_ENV"), "git_diff must omit .env secrets");
    assert.ok(observedToolOutputs.tc_all_diff.includes("sensitive file diff omitted"), "git_diff must mark omitted secret hunk");

    // 3. response.incomplete MUST fail job even if partial text looks like balanced JSON!
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        id: prof.id,
        name: "Incomplete Profile",
        protocol: "openai_responses",
        base_url: `${baseUrl}/incomplete/v1`,
        api_key: "",
        model: "gpt-6.2-sol",
        proxy_mode: "direct",
        set_active: true,
      },
    });
    const incStart = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Test incomplete handling", mode: "quick" },
    });
    const incJobId = incStart.structuredContent.job_id;
    let incFailed = false;
    try {
      await execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, incJobId, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 10_000 });
    } catch (err) {
      incFailed = true;
      assert.equal(err.code, 1);
      assert.ok(String(err.stdout).includes("FAILED"));
    }
    assert.ok(incFailed, "response.incomplete must fail job & exit wait_job.py with code 1");

    // 4. Orphaned job with dead owner_pid -> wait_job.py exits cleanly with code 1
    const orphanId = "job_deadowner1";
    const jobsDir = path.join(dataDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobsDir, `${orphanId}.json`),
      JSON.stringify({
        job_id: orphanId,
        owner_pid: 99999999,
        status: "running",
        started_at: new Date().toISOString(),
        elapsed_ms: 0,
      }),
      "utf8",
    );
    let orphanExited = false;
    try {
      await execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, orphanId, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 8_000 });
    } catch (err) {
      orphanExited = true;
      assert.equal(err.code, 1);
      assert.ok(String(err.stdout).includes("后台任务中断"));
    }
    assert.ok(orphanExited, "wait_job.py must detect dead owner_pid and exit cleanly");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Compact Output Budget & Temp Report Lifecycle: preserves review_id, report_path, Blocking+Risks under heavy load, cleans up on delete", async () => {
  const blockingFindings = Array.from({ length: 15 }, (_, idx) => ({
    severity: "blocking",
    title: `Blocking Issue #${idx + 1} in critical state pipeline`,
    file: `src/module_${idx + 1}.ts`,
    line: (idx + 1) * 10,
    detail: `When concurrent callers trigger transition #${idx + 1}, the shared cache entry is overwritten without fencing.\n\`\`\`ts\nconst bad = true;\n\`\`\`\nThis corrupts downstream state.`,
    suggestion: `Add monotonic sequence fencing for transition #${idx + 1}.`,
  }));
  const riskFindings = Array.from({ length: 15 }, (_, idx) => ({
    severity: "risk",
    title: `Operational Risk #${idx + 1} under partial failure`,
    file: `src/worker_${idx + 1}.ts`,
    line: (idx + 1) * 5,
    detail: `Retry backoff #${idx + 1} lacks jitter and may amplify upstream 429 bursts during reconnect waves.`,
  }));
  const suggestionFindings = Array.from({ length: 6 }, (_, idx) => ({
    severity: "suggestion",
    title: `Style cleanup #${idx + 1}`,
    file: "src/calc.js",
    detail: "Minor readability polish.",
  }));

  const fullMarkdownBody = [
    "# Heavy Review Report",
    "",
    ...blockingFindings.map((f) => `## ${f.title}\n${f.detail}\nSuggestion: ${f.suggestion}`),
    ...riskFindings.map((f) => `## ${f.title}\n${f.detail}`),
  ].join("\n\n");

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const finalJson = JSON.stringify({
          verdict: "changes_requested",
          summary:
            "Found 15 blocking concurrency bugs and 15 operational risks across the pipeline modules. See full report for per-module remediation.",
          findings: [...blockingFindings, ...riskFindings, ...suggestionFindings],
          markdown_report: fullMarkdownBody,
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: finalJson }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-compact-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "compact-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Heavy Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-heavy-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    const startRes = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Stress test compact output formatting and local temp report persistence",
        mode: "quick",
      },
    });
    const jobId = startRes.structuredContent.job_id;
    const { stdout: waitOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, jobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );

    const prog = await client.callTool({
      name: "get_job_progress",
      arguments: { job_id: jobId },
    });
    const job = prog.structuredContent.job;
    assert.equal(job.status, "done");
    assert.ok(job.review_id && job.report_path);

    // 1. Compact stdout invariants under heavy load
    assert.ok(waitOut.length <= 2350, `Compact stdout too long (${waitOut.length} chars):\n${waitOut}`);
    const topLines = waitOut.split(/\r?\n/).slice(0, 4).join("\n");
    assert.ok(topLines.includes(`Review ID: ${job.review_id}`), `Review ID must be in top header:\n${topLines}`);
    assert.ok(topLines.includes("Full Report: "), `Full Report path must be in top header:\n${topLines}`);
    assert.ok(waitOut.includes("Blocking Bugs (15):"), "Blocking section header must be present");
    assert.ok(waitOut.includes("Risks (15):"), "Risks section must NOT be starved by Blocking items");
    assert.ok(waitOut.includes("Suggestions: 6"), "Suggestions count must be preserved");
    assert.ok(waitOut.includes("more in Full Report"), "Overflow notice must indicate additional items");
    assert.ok(!waitOut.includes("```"), "Fenced code blocks must be stripped from compact output");

    // 2. Temp full Markdown report exists in project dir with full body & zero git pollution
    assert.ok(fs.existsSync(job.report_path), "Local .md report must exist");
    const fullDiskReport = fs.readFileSync(job.report_path, "utf8");
    assert.ok(fullDiskReport.includes("Blocking Issue #15"), "Full report must preserve all blocking items");
    assert.ok(fullDiskReport.includes("Operational Risk #15"), "Full report must preserve all risk items");
    const gitStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.ok(!gitStatus.includes(".code-reviewer"), `git status must stay clean:\n${gitStatus}`);

    // 3. Deleting review in History UI also cleans up linked temp .md report AND removes empty .code-reviewer/ dir!
    const pluginLocalDir = path.join(repoDir, ".code-reviewer");
    assert.ok(fs.existsSync(pluginLocalDir), ".code-reviewer dir should exist before delete");
    const delRes = await client.callTool({
      name: "app_delete_history",
      arguments: { review_id: job.review_id },
    });
    assert.equal(delRes.structuredContent.deleted_count, 1);
    assert.ok(!fs.existsSync(job.report_path), "Deleting history entry must remove linked temp .md report");
    assert.ok(!fs.existsSync(pluginLocalDir), "Deleting last report must remove empty .code-reviewer directory cleanly");

    // 4. Batch multi-select delete (review_ids) + one-click clear_all
    const start2 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Batch cleanup test #1", mode: "quick" },
    });
    const start3 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Batch cleanup test #2", mode: "quick" },
    });
    const start4 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Batch cleanup test #3", mode: "quick" },
    });
    await Promise.all([
      execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, start2.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 15_000 }),
      execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, start3.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 15_000 }),
      execFileAsync(PYTHON_BIN, [WAIT_SCRIPT, start4.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"], { timeout: 15_000 }),
    ]);
    const p2 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: start2.structuredContent.job_id } })).structuredContent.job;
    const p3 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: start3.structuredContent.job_id } })).structuredContent.job;
    const p4 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: start4.structuredContent.job_id } })).structuredContent.job;

    const batchDel = await client.callTool({
      name: "app_delete_history",
      arguments: { review_ids: [p2.review_id, p3.review_id] },
    });
    assert.equal(batchDel.structuredContent.deleted_count, 2);
    assert.ok(!fs.existsSync(p2.report_path) && !fs.existsSync(p3.report_path), "Batch delete must remove selected .md reports");
    assert.ok(fs.existsSync(p4.report_path), "Unselected report must stay intact");

    const clearRes = await client.callTool({
      name: "app_delete_history",
      arguments: { clear_all: true },
    });
    assert.equal(clearRes.structuredContent.deleted_count, 1);
    assert.ok(!fs.existsSync(p4.report_path), "clear_all must delete remaining .md report");
    assert.ok(!fs.existsSync(pluginLocalDir), "clear_all must remove empty .code-reviewer directory");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Automatic Retry & Mid-Stream Reconnect: recovers from socket drop, mid-SSE abort, and HTTP 502; never retries HTTP 401", async () => {
  let flakyAttempts = 0;
  let authAttempts = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/flaky/v1/chat/completions") {
        flakyAttempts++;
        if (flakyAttempts === 1) {
          // Simulate sudden TLS/TCP socket disconnect before response headers
          req.socket.destroy();
          return;
        }
        if (flakyAttempts === 2) {
          // Simulate mid-stream SSE connection drop
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"verdict":"lgtm"' } }] })}\n\n`);
          setTimeout(() => req.socket.destroy(), 20);
          return;
        }
        if (flakyAttempts === 3) {
          // Simulate transient HTTP 502 relay error
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Bad Gateway" } }));
          return;
        }
        // Attempt 4 succeeds cleanly!
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Recovered cleanly after transient network and gateway blips.",
          findings: [],
          markdown_report: "# LGTM\n\nRecovered cleanly.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: okJson }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      if (req.method === "POST" && req.url === "/auth-fail/v1/chat/completions") {
        authAttempts++;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-retry-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    env: { ...process.env, CODE_REVIEWER_RETRY_DELAYS_MS: "50,80,100" },
    stderr: "pipe",
  });
  const client = new Client({ name: "retry-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const flakyProf = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Flaky Relay",
        protocol: "openai_chat",
        base_url: `${baseUrl}/flaky/v1`,
        api_key: "sk-flaky-1234",
        model: "gpt-6.2-sol",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    const startRes = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Verify automatic retry on socket drop, mid-stream drop, and 502",
        mode: "quick",
        profile: flakyProf.structuredContent.profile.id,
      },
    });
    const jobId = startRes.structuredContent.job_id;
    const { stdout: waitOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, jobId, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(flakyAttempts, 4, "Should have retried 3 times (4 total attempts) and succeeded");
    assert.ok(waitOut.includes("LGTM"), `Expected LGTM after retry recovery, got:\n${waitOut}`);

    // Non-retryable HTTP 401 must fail immediately on attempt 1 (no wasted retries!)
    const authProf = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Auth Fail",
        protocol: "openai_chat",
        base_url: `${baseUrl}/auth-fail/v1`,
        api_key: "sk-bad-key",
        model: "gpt-6.2-sol",
        proxy_mode: "direct",
      },
    });
    const authStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Verify HTTP 401 fails immediately without retrying",
        mode: "quick",
        profile: authProf.structuredContent.profile.id,
      },
    });
    let authFailed = false;
    try {
      await execFileAsync(
        PYTHON_BIN,
        [WAIT_SCRIPT, authStart.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
        { timeout: 10_000 },
      );
    } catch (err) {
      authFailed = true;
      assert.equal(err.code, 1);
      assert.ok(String(err.stdout).includes("HTTP 401"));
    }
    assert.ok(authFailed, "HTTP 401 must fail job");
    assert.equal(authAttempts, 1, "HTTP 401 must NOT retry");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Location Range Parsing & Defensive Suggestion Tiering: preserves file:start-end from aliases/prose and keeps [Defensive] suggestions LGTM", async () => {
  let reqNum = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        reqNum++;
        let payload;
        if (reqNum === 1) {
          // Test location aliases (location, file_path+start_line/end_line, prose fallback)
          payload = {
            verdict: "changes_requested",
            summary: "Found two concrete bugs with range locations.",
            findings: [
              {
                severity: "blocking",
                title: "Null dereference on empty batch",
                location: "src/pipeline.py:42-58",
                detail: "Crashes when batch is empty.",
              },
              {
                severity: "risk",
                title: "Stale cache key on dtype switch",
                file_path: "base_models/cache.py",
                start_line: 110,
                end_line: 124,
                detail: "Cache key omits dtype.",
              },
              {
                severity: "risk",
                title: "Unclosed file descriptor on early return",
                detail: "In `src/storage/loader.py:88-95`, handle leaks on ValueError.",
              },
            ],
            markdown_report: "# Range Parsing Report\n\nDetails inside.",
          };
        } else {
          // Only [Defensive] suggestions -> MUST stay LGTM and stay collapsed to 1-line count in compact_text
          payload = {
            verdict: "lgtm",
            summary: "Core implementation is sound; only optional defensive guardrails noted.",
            findings: [
              {
                severity: "suggestion",
                title: "[Defensive] Guard against deeply nested cache JSON",
                file: "src/cache/kernel_cache.py",
                line: "115-120",
                detail: "Optional RecursionError catch for hand-crafted cache files.",
              },
              {
                severity: "suggestion",
                title: "[Defensive] Validate provenance commit metadata",
                file: "src/adapters/model_adapter.py",
                line: 210,
                detail: "SHA-256 already covers file integrity; metadata check is optional.",
              },
            ],
            markdown_report: "# LGTM with Defensive Notes\n\nAll good.",
          };
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-loc-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "loc-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Loc Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-loc-1234",
        model: "gpt-6.2-sol",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    // 1. Verify file:start-end ranges from all 3 formats appear in both compact_text and stored findings
    const s1 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Verify location range extraction", mode: "quick" },
    });
    const { stdout: out1 } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s1.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(out1.includes("[src/pipeline.py:42-58]"), `Missing location range:\n${out1}`);
    assert.ok(out1.includes("[base_models/cache.py:110-124]"), `Missing start/end_line range:\n${out1}`);
    assert.ok(out1.includes("[src/storage/loader.py:88-95]"), `Missing prose fallback range:\n${out1}`);

    // 2. Verify [Defensive] suggestions stay LGTM and do not expand into main conversation
    const s2 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Verify defensive suggestions stay LGTM", mode: "quick" },
    });
    const { stdout: out2 } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s2.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(out2.includes("Verdict: LGTM (0 blocking, 0 risk, 2 suggestion)"), `Expected LGTM with 2 suggestions:\n${out2}`);
    assert.ok(out2.includes("Suggestions: 2 low-priority items"), `Expected collapsed suggestions count:\n${out2}`);
    assert.ok(!out2.includes("RecursionError"), "Defensive suggestion details should stay collapsed out of main chat");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Plan & Advice Modes + Robust Detail Parser: expands recommendations in compact_text and preserves multi-line Markdown & JSON synonym details", async () => {
  let reqNum = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        reqNum++;
        let content;
        if (reqNum === 1) {
          // Advice mode returning JSON with synonym keys (recommendations, rationale, proposal, location)
          content = JSON.stringify({
            verdict: "approve_with_notes",
            summary: "Two high-leverage algorithmic optimizations identified in calc.js.",
            recommendations: [
              {
                title: "Vectorize batch division loop",
                location: "src/calc.js:4-6",
                rationale: "Scalar per-element division incurs repeated overhead inside hot loops.",
                proposal: "Process batches in typed Float64Array chunks for 3x throughput.",
              },
              {
                title: "Pre-normalize denominator sign",
                file_path: "src/calc.js",
                line: 5,
                explanation: "Checking b === 0 once outside the inner loop avoids repeated branches.",
                recommendation: "Hoist invariant check above caller loop.",
              },
            ],
            markdown_report: "## Optimization Proposals\n\nVectorize batch division and hoist invariant checks.",
          });
        } else {
          // Plan mode returning multi-line Markdown with blank lines, indented sub-bullets, and ### item headings!
          content = [
            "Plan is mostly solid with one design risk and one strong simplification.",
            "",
            "## Risks",
            "",
            "1. **Shared mutable cache across workers** (`src/calc.js:1-6`)",
            "",
            "   - Root cause: Workers share a module-level map without isolation.",
            "   - Suggestion: Pass an explicit cache instance per worker.",
            "",
            "## Suggestions",
            "",
            "### 1. Collapse two-stage pipeline into single streaming pass (`src/calc.js:4-6`)",
            "",
            "Buffering intermediate arrays doubles peak memory usage during large runs.",
            "",
            "**Recommendation:** Stream records directly into the reducer.",
          ].join("\n");
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-adv-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "advice-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Advice Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-adv-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    // 1. Advice mode: recommendations MUST expand in compact_text with detail & proposal intact!
    const advStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Propose throughput optimizations for calc.js",
        mode: "quick",
        review_type: "advice",
      },
    });
    assert.equal(advStart.structuredContent.review_type, "advice");
    const { stdout: advOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, advStart.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(advOut.includes("type=advice"), `Expected type=advice in header:\n${advOut}`);
    assert.ok(advOut.includes("Recommendations (2):"), `Advice mode must expand Recommendations:\n${advOut}`);
    assert.ok(advOut.includes("[src/calc.js:4-6]"), `Missing location in advice output:\n${advOut}`);
    assert.ok(advOut.includes("Float64Array"), `Concrete recommendation action must appear in compact_text:\n${advOut}`);

    // 2. Plan mode: multi-line Markdown with blank lines, sub-bullets, and ### headings MUST preserve detail & suggestion!
    const planStart = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Review two-stage worker architecture plan",
        mode: "quick",
        review_type: "plan",
      },
    });
    const { stdout: planOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, planStart.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(planOut.includes("type=plan"), `Expected type=plan in header:\n${planOut}`);
    assert.ok(planOut.includes("Design Suggestions (1):"), `Plan mode must expand Design Suggestions:\n${planOut}`);
    assert.ok(planOut.includes("module-level map"), `Multi-line sub-bullet detail must NOT be truncated:\n${planOut}`);
    assert.ok(planOut.includes("peak memory usage"), `### heading finding body must NOT be truncated:\n${planOut}`);

    const planProg = (await client.callTool({ name: "get_job_progress", arguments: { job_id: planStart.structuredContent.job_id } })).structuredContent.job;
    const planDetail = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: planProg.review_id } })).structuredContent.record;
    assert.equal(planDetail.review_type, "plan");
    assert.equal(planDetail.findings.length, 2);
    assert.ok(planDetail.findings[0].detail.includes("module-level map"), "Stored finding 0 must keep full detail");
    assert.ok(planDetail.findings[0].suggestion?.includes("explicit cache instance"), "Stored finding 0 must extract suggestion");
    assert.ok(planDetail.findings[1].detail.includes("peak memory usage"), "Stored finding 1 must keep full detail");
    assert.ok(planDetail.findings[1].suggestion?.includes("Stream records"), "Stored finding 1 must extract recommendation");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Multi-Round Discussion Session: round countdown, open_questions, folded memory, single evolving transcript, and unified cleanup", async () => {
  const capturedBodies = [];
  let callCount = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        capturedBodies.push(body);
        callCount++;

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (callCount === 1) {
          // Round 1 Turn 1: call read_file on src/calc.js
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_r1_read",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ file_path: "src/calc.js" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        if (callCount === 2) {
          // Round 1 Turn 2: return structured proposal + open_questions (needs_reply)
          const r1Json = JSON.stringify({
            verdict: "approve_with_notes",
            consensus_status: "needs_reply",
            summary: "Proposed separating validation from arithmetic core; need partner input on batch API shape.",
            open_questions: [
              { target: "technical", question: "Should divideBatch accept Float64Array or generic Iterable?" },
              { target: "needs_user", question: "Do we prioritize zero-copy memory or strict NaN rejection?" },
            ],
            findings: [
              {
                severity: "suggestion",
                title: "Introduce typed batch kernel",
                file: "src/calc.js",
                line: "4-6",
                detail: "Current scalar divide(a, b) lacks vectorized path.",
                suggestion: "Add divideBatch(a, b) alongside scalar divide.",
              },
            ],
            markdown_report: "## Round 1 Notes\n\nInspected `src/calc.js:4-6` and proposed typed batch kernel.",
          });
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: r1Json }, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        // Round 2 (callCount === 3): converge!
        const r2Json = JSON.stringify({
          verdict: "lgtm",
          consensus_status: "converged",
          summary: "Agreed on Float64Array divideBatch with optional strictNaN flag.",
          open_questions: [],
          findings: [
            {
              severity: "suggestion",
              title: "Final agreed Float64Array divideBatch design",
              file: "src/calc.js",
              line: "4-6",
              detail: "Both sides agree Float64Array avoids GC pressure while keeping scalar divide intact.",
              suggestion: "Implement divideBatch(a: Float64Array, b: Float64Array, strictNaN = false).",
            },
          ],
          markdown_report: "## Round 2 Consensus\n\nConverged on Float64Array design.",
        });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: r2Json }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-disc-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "discuss-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const savedProf = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Discuss Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-disc-1234",
        model: "gpt-5.4",
        default_max_rounds: 5,
        proxy_mode: "direct",
        set_active: true,
      },
    });
    assert.equal(savedProf.structuredContent.profile.default_max_rounds, 5);

    // Round 1: start discuss session (inherits default_max_rounds=5)
    const r1Start = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Co-design a high-throughput batch division API for src/calc.js",
        mode: "deep",
        review_type: "discuss",
      },
    });
    assert.equal(r1Start.structuredContent.review_type, "discuss");
    assert.equal(r1Start.structuredContent.round, 1);
    assert.equal(r1Start.structuredContent.max_rounds, 5);

    const { stdout: r1Out } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, r1Start.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    const r1Prog = (await client.callTool({ name: "get_job_progress", arguments: { job_id: r1Start.structuredContent.job_id } })).structuredContent.job;
    const sessionId = r1Prog.session_id;
    assert.ok(sessionId && sessionId.startsWith("ses_"), `Expected ses_ session_id, got ${sessionId}`);
    assert.ok(r1Out.length <= 1850, `Per-round discuss stdout must stay ultra-compact (${r1Out.length} chars):\n${r1Out}`);
    assert.ok(r1Out.includes(`Session: ${sessionId} | Round 1/5 (4 rounds remaining) | Status: NEEDS_REPLY`), `Bad R1 header:\n${r1Out}`);
    assert.ok(r1Out.includes("[Technical]"), `Missing technical question:\n${r1Out}`);
    assert.ok(r1Out.includes("[Needs User Decision]"), `Missing user-decision question:\n${r1Out}`);

    // Round 2: continue same session_id!
    const r2Start = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        session_id: sessionId,
        review_type: "discuss",
        intent: "Let's use Float64Array with optional strictNaN=false to satisfy zero-copy default.",
        mode: "deep",
      },
    });
    assert.equal(r2Start.structuredContent.session_id, sessionId);
    assert.equal(r2Start.structuredContent.round, 2);
    assert.equal(r2Start.structuredContent.max_rounds, 5);

    const { stdout: r2Out } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, r2Start.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(r2Out.includes(`Session: ${sessionId} | Round 2/5 (3 rounds remaining) | Status: CONVERGED`), `Bad R2 header:\n${r2Out}`);

    // Verify Round 2 prompt received folded Round 1 summary + inspected_files WITHOUT raw Round 1 source dump!
    const r2PromptText = JSON.stringify(capturedBodies[2].messages);
    assert.ok(r2PromptText.includes("Round 1 Summary"), "Round 2 must receive folded Round 1 summary");
    assert.ok(r2PromptText.includes("src/calc.js"), "Round 2 must receive inspected files list");
    assert.ok(!r2PromptText.includes("export function add(a, b)"), "Round 2 must fold out bulky raw Round 1 read_file dumps");
    assert.ok(r2PromptText.includes("Round 2/5 (3 rounds remaining"), "Round 2 external model must see round countdown");

    // Verify History has ONLY 1 merged entry with 2 rounds & single evolving Markdown transcript!
    const histList = (await client.callTool({ name: "app_list_history", arguments: {} })).structuredContent;
    assert.equal(histList.total, 1, "Multi-round session must stay merged as 1 history entry");
    assert.equal(histList.items[0].id, sessionId);
    assert.equal(histList.items[0].round, 2);
    assert.equal(histList.items[0].consensus_status, "converged");

    const detail = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: sessionId } })).structuredContent.record;
    assert.equal(detail.rounds.length, 2);
    assert.ok(detail.report_path && fs.existsSync(detail.report_path));
    const mdDisk = fs.readFileSync(detail.report_path, "utf8");
    assert.ok(mdDisk.includes("## Round 1 / 5") && mdDisk.includes("## Round 2 / 5"), "Evolving transcript must contain both rounds");

    // Verify show_review_result works with session_id alias!
    const showCard = await client.callTool({
      name: "show_review_result",
      arguments: { session_id: sessionId },
    });
    assert.ok(!showCard.isError);
    assert.equal(showCard.structuredContent.session_id, sessionId);
    assert.equal(showCard.structuredContent.round, 2);
    assert.equal(showCard.structuredContent.consensus_status, "converged");

    // Deleting session cleans up JSON + .md report + empty .code-reviewer/ dir + ALL round jobs!
    const del = await client.callTool({
      name: "app_delete_history",
      arguments: { review_id: sessionId },
    });
    assert.equal(del.structuredContent.deleted_count, 1);
    assert.ok(!fs.existsSync(detail.report_path), "Session .md transcript must be removed on delete");
    assert.ok(!fs.existsSync(path.join(repoDir, ".code-reviewer")), "Empty .code-reviewer dir must be removed");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Verdict & Severity Consistency: no blocking-when-zero, clean LGTM detection, prefix-only Markdown severity, and legacy history reconciliation", async () => {
  let reqNum = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        reqNum++;
        let content;
        if (reqNum === 1) {
          // Case 1: Model returned verdict="changes_requested" with 0 blocking and 2 risk findings!
          content = JSON.stringify({
            verdict: "changes_requested",
            summary: "Two medium risks found, no blocking bugs.",
            findings: [
              { severity: "risk", title: "Retry jitter missing", file: "src/calc.js", line: 4, detail: "Fixed backoff could bunch retries." },
              { severity: "risk", title: "Division error message lacks context", file: "src/calc.js", line: 5, detail: "Caller cannot tell which field was zero." },
            ],
            markdown_report: "## Risks\n\nTwo risks found.",
          });
        } else if (reqNum === 2) {
          // Case 2: Model returned verdict="approve_with_notes" with 0 blocking, 0 risk, only [Defensive] suggestion
          content = JSON.stringify({
            verdict: "approve_with_notes",
            summary: "Logic is correct; only one optional defensive guardrail.",
            findings: [
              { severity: "suggestion", title: "[Defensive] Guard NaN inputs", file: "src/calc.js", line: 4, detail: "Optional defensive guard." },
            ],
            markdown_report: "## Suggestions\n\nOptional defensive guard.",
          });
        } else if (reqNum === 3) {
          // Case 3: Chinese LGTM prose mentioning "阻塞" in negated form -> must stay LGTM with 0 findings!
          content = "总体正常，未发现阻塞性问题或明显风险。当前改动与现有接口保持一致。";
        } else {
          // Case 4: Markdown [RISK] & [SUGGESTION] items whose text mentions "阻塞" / "blocking" / "severe"
          content = [
            "Review notes:",
            "",
            "- **[RISK] Worker queue saturation may cause severe blocking** (`src/calc.js:4`)",
            "  - High burst traffic can stall the queue.",
            "- **[SUGGESTION] Async flush avoids blocking main thread** (`src/calc.js:5`)",
            "  - Optional latency improvement.",
          ].join("\n");
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-verdict-data-"));
  const repoDir = createTempGitRepo();

  // Seed a legacy inconsistent history record on disk (verdict=changes_requested, blocking=0, risk=3)
  const historyDir = path.join(dataDir, "history");
  fs.mkdirSync(historyDir, { recursive: true });
  const legacyId = "rev_20261213000000_legacy";
  fs.writeFileSync(
    path.join(historyDir, `${legacyId}.json`),
    JSON.stringify({
      id: legacyId,
      created_at: "2026-12-13T00:00:00.000Z",
      repo_path: repoDir,
      intent: "Legacy mismatched verdict record",
      mode: "deep",
      review_type: "code",
      profile_id: "p1",
      profile_name: "Legacy",
      protocol: "openai_chat",
      model: "gpt-5.4",
      verdict: "changes_requested",
      summary: "Only risk items present.",
      blocking_count: 0,
      risk_count: 3,
      suggestion_count: 0,
      turns: 2,
      duration_ms: 1200,
      findings: [
        { severity: "risk", title: "R1", detail: "d1" },
        { severity: "risk", title: "R2", detail: "d2" },
        { severity: "risk", title: "R3", detail: "d3" },
      ],
      full_markdown: "# Legacy",
      compact_text: "",
      tool_trace: [],
    }),
    "utf8",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "verdict-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Verdict Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-verdict-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    const runQuick = async (intent) => {
      const start = await client.callTool({
        name: "cross_review",
        arguments: { repo_path: repoDir, intent, mode: "quick" },
      });
      await execFileAsync(
        PYTHON_BIN,
        [WAIT_SCRIPT, start.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
        { timeout: 15_000 },
      );
      const prog = (await client.callTool({ name: "get_job_progress", arguments: { job_id: start.structuredContent.job_id } })).structuredContent.job;
      return (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: prog.review_id } })).structuredContent.record;
    };

    // Case 1: 0 blocking + 2 risk -> MUST be approve_with_notes (never changes_requested)
    const r1 = await runQuick("Case 1");
    assert.equal(r1.blocking_count, 0);
    assert.equal(r1.risk_count, 2);
    assert.equal(r1.verdict, "approve_with_notes");

    // Case 2: 0 blocking + 0 risk + 1 suggestion -> MUST be lgtm
    const r2 = await runQuick("Case 2");
    assert.equal(r2.blocking_count, 0);
    assert.equal(r2.risk_count, 0);
    assert.equal(r2.suggestion_count, 1);
    assert.equal(r2.verdict, "lgtm");

    // Case 3: Chinese LGTM prose mentioning "阻塞" -> MUST be lgtm with 0 findings
    const r3 = await runQuick("Case 3");
    assert.equal(r3.findings.length, 0);
    assert.equal(r3.blocking_count, 0);
    assert.equal(r3.verdict, "lgtm");

    // Case 4: [RISK]/[SUGGESTION] mentioning "blocking"/"severe" -> MUST NOT be promoted to blocking
    const r4 = await runQuick("Case 4");
    assert.equal(r4.blocking_count, 0);
    assert.equal(r4.risk_count, 1);
    assert.equal(r4.suggestion_count, 1);
    assert.equal(r4.verdict, "approve_with_notes");

    // Case 5: Legacy history record on disk reconciled on read & filter!
    const legacyDetail = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: legacyId } })).structuredContent.record;
    assert.equal(legacyDetail.verdict, "approve_with_notes");
    const legacyCard = await client.callTool({ name: "show_review_result", arguments: { review_id: legacyId } });
    assert.equal(legacyCard.structuredContent.verdict, "approve_with_notes");
    const changesFiltered = (await client.callTool({ name: "app_list_history", arguments: { verdict: "changes_requested" } })).structuredContent;
    assert.equal(changesFiltered.total, 0, "Zero-blocking records must NOT appear under changes_requested filter");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("File Access Control (allowlist / denylist): profile + per-call enforcement across read_file, grep_search, list_files, git_diff, and --stat", async () => {
  let turnNum = 0;
  let firstPrompt = "";
  const toolOutputs = {};

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        turnNum++;
        res.writeHead(200, { "Content-Type": "text/event-stream" });

        if (turnNum === 1) {
          firstPrompt = JSON.stringify(body.messages || []);
          const calls = [
            { id: "tc_read_calc", name: "read_file", args: { file_path: "src/calc.js" } },
            { id: "tc_read_docs", name: "read_file", args: { file_path: "docs/notes.md" } },
            { id: "tc_read_secret_algo", name: "read_file", args: { file_path: "src/secret_algo.js" } },
            { id: "tc_read_other", name: "read_file", args: { file_path: "src/other.js" } },
            { id: "tc_grep", name: "grep_search", args: { query: "MARKER" } },
            { id: "tc_list", name: "list_files", args: { max_depth: 3 } },
            { id: "tc_stat", name: "git_diff", args: { stat_only: true } },
            { id: "tc_diff", name: "git_diff", args: {} },
            { id: "tc_diff_denied", name: "git_diff", args: { file_path: "src/secret_algo.js" } },
          ];
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: calls.map((c, idx) => ({
                      index: idx,
                      id: c.id,
                      type: "function",
                      function: {
                        name: c.name,
                        arguments: JSON.stringify(c.args),
                      },
                    })),
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        for (const m of body.messages || []) {
          if (m.role === "tool" && m.tool_call_id) {
            toolOutputs[m.tool_call_id] = String(m.content || "");
          }
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    verdict: "lgtm",
                    summary: "File access policy verified cleanly.",
                    findings: [],
                    markdown_report: "## OK\n\nPolicy checks passed.",
                  }),
                },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-acl-data-"));
  const repoDir = createTempGitRepo();

  // Create & commit extra files across src/, docs/, secrets/
  fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "secrets"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "secret_algo.js"), "export const secret = 'MARKER_SECRET_ALGO';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "other.js"), "export const other = 'MARKER_OTHER';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "docs", "notes.md"), "MARKER_DOCS_NOTE\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "secrets", "token.txt"), "MARKER_TOKEN_FILE\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "add acl test files"], { cwd: repoDir, stdio: "ignore" });

  // Modify all 4 files so git diff / status / --stat contain all of them before filtering
  fs.writeFileSync(path.join(repoDir, "src", "calc.js"), "export const MARKER_CALC = 1;\nexport function add(a, b) { return a + b; }\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "secret_algo.js"), "export const secret = 'MARKER_SECRET_ALGO_UPDATED';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "other.js"), "export const other = 'MARKER_OTHER_UPDATED';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "docs", "notes.md"), "MARKER_DOCS_NOTE_UPDATED\n", "utf8");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "acl-test", version: "1.5.0" });

  try {
    await client.connect(transport);
    const saved = await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "ACL Profile",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-acl-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        allowed_paths: ["src/**"],
        denied_paths: ["src/secret_algo.js"],
        set_active: true,
      },
    });
    assert.deepEqual(saved.structuredContent.profile.allowed_paths, ["src/**"]);
    assert.deepEqual(saved.structuredContent.profile.denied_paths, ["src/secret_algo.js"]);

    const listed = (await client.callTool({ name: "app_list_profiles", arguments: {} })).structuredContent;
    assert.deepEqual(listed.profiles[0].allowed_paths, ["src/**"]);
    assert.deepEqual(listed.profiles[0].denied_paths, ["src/secret_algo.js"]);

    const start = await client.callTool({
      name: "cross_review",
      arguments: {
        repo_path: repoDir,
        intent: "Verify deep file access control enforcement",
        mode: "deep",
        allowed_paths: ["src/calc.js", "docs/notes.md"],
        denied_paths: ["src/other.js"],
      },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, start.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );

    // 1. Prompt informs external model of restrictions
    assert.ok(firstPrompt.includes("File Access Restrictions"), "Initial prompt must list file access restrictions");
    assert.ok(firstPrompt.includes("src/**"), "Prompt must mention profile allowlist");
    assert.ok(firstPrompt.includes("src/secret_algo.js"), "Prompt must mention denied_paths");

    // 2. read_file enforcement (intersection of allowlists + union of denylists)
    assert.ok(toolOutputs.tc_read_calc.includes("MARKER_CALC"), "src/calc.js must be readable");
    assert.ok(toolOutputs.tc_read_docs.includes("Access denied"), "docs/notes.md must be blocked by profile allowlist");
    assert.ok(toolOutputs.tc_read_secret_algo.includes("Access denied"), "src/secret_algo.js must be blocked by profile denylist");
    assert.ok(toolOutputs.tc_read_other.includes("Access denied"), "src/other.js must be blocked by per-call denylist/allowlist");

    // 3. grep_search only matches src/calc.js
    assert.ok(toolOutputs.tc_grep.includes("src/calc.js"), "grep must find src/calc.js");
    assert.ok(!toolOutputs.tc_grep.includes("MARKER_SECRET_ALGO"), "grep must not leak secret_algo.js");
    assert.ok(!toolOutputs.tc_grep.includes("MARKER_OTHER"), "grep must not leak other.js");
    assert.ok(!toolOutputs.tc_grep.includes("MARKER_DOCS_NOTE"), "grep must not leak docs/notes.md");
    assert.ok(!toolOutputs.tc_grep.includes("MARKER_TOKEN_FILE"), "grep must not leak secrets/token.txt");

    // 4. list_files only exposes allowed paths
    assert.ok(toolOutputs.tc_list.includes("src/calc.js"), "list_files must include src/calc.js");
    assert.ok(!toolOutputs.tc_list.includes("secret_algo.js"), "list_files must hide secret_algo.js");
    assert.ok(!toolOutputs.tc_list.includes("other.js"), "list_files must hide other.js");
    assert.ok(!toolOutputs.tc_list.includes("docs/notes.md"), "list_files must hide docs/notes.md");
    assert.ok(!toolOutputs.tc_list.includes("secrets/"), "list_files must hide secrets/");

    // 5. git_diff --stat & full diff filter restricted files and status lines
    assert.ok(toolOutputs.tc_stat.includes("src/calc.js"), "git_diff --stat must include src/calc.js");
    assert.ok(!toolOutputs.tc_stat.includes("secret_algo.js"), "git_diff --stat must omit secret_algo.js");
    assert.ok(!toolOutputs.tc_stat.includes("other.js"), "git_diff --stat must omit other.js");
    assert.ok(!toolOutputs.tc_stat.includes("docs/notes.md"), "git_diff --stat must omit docs/notes.md");

    assert.ok(toolOutputs.tc_diff.includes("MARKER_CALC"), "git_diff must include src/calc.js hunk");
    assert.ok(!toolOutputs.tc_diff.includes("MARKER_SECRET_ALGO"), "git_diff must not leak secret_algo.js");
    assert.ok(!toolOutputs.tc_diff.includes("MARKER_OTHER"), "git_diff must not leak other.js");
    assert.ok(!toolOutputs.tc_diff.includes("MARKER_DOCS_NOTE"), "git_diff must not leak docs/notes.md");
    assert.ok(toolOutputs.tc_diff.includes("omitted by file access policy"), "git_diff must note omitted files");

    // 6. git_diff scoped directly to denied file must error
    assert.ok(toolOutputs.tc_diff_denied.includes("Access denied"), "git_diff on denied file must error");

    // 7. History detail records applied allowed_paths & denied_paths
    const prog = (await client.callTool({ name: "get_job_progress", arguments: { job_id: start.structuredContent.job_id } })).structuredContent.job;
    const detail = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: prog.review_id } })).structuredContent.record;
    assert.deepEqual(detail.allowed_paths, ["src/calc.js", "docs/notes.md"]);
    assert.deepEqual(detail.denied_paths, ["src/secret_algo.js", "src/other.js"]);
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Automatic Profile Failover: routes to enabled backup after 2 failures (504/402), skips disabled sources, preserves cross-protocol deep context, and promotes winner to active", async () => {
  const hits = {
    a: 0,
    b: 0,
    c: 0,
    d: 0,
    e: 0,
  };
  let capturedAnthropicBody = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;

      // Scenario A Primary (Profile A): always 504 Gateway Timeout
      if (req.url === "/src-a/v1/chat/completions") {
        hits.a++;
        res.writeHead(504, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Gateway Timeout" } }));
        return;
      }
      // Scenario A Backup (Profile B): succeeds cleanly
      if (req.url === "/src-b/v1/chat/completions") {
        hits.b++;
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Handled cleanly by backup Profile B.",
          findings: [],
          markdown_report: "# LGTM\n\nFailover B succeeded.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: okJson }, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      // Scenario B Primary (Profile C, openai_responses):
      // Turn 1 returns a tool call + reasoning item; Turn 2 returns HTTP 402 ("余额不足") twice!
      if (req.url === "/src-c/v1/responses") {
        hits.c++;
        if (hits.c === 1) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const ev = {
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  id: "rs_1",
                  encrypted_content: "opaque-responses-blob",
                  summary: [],
                },
                {
                  type: "function_call",
                  call_id: "fc_calc_read",
                  name: "read_file",
                  arguments: JSON.stringify({ file_path: "src/calc.js" }),
                },
              ],
            },
          };
          res.write(`event: response.completed\ndata: ${JSON.stringify(ev)}\n\n`);
          res.end();
          return;
        }
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Insufficient balance / 余额不足" } }));
        return;
      }

      // Scenario B Disabled Source (Profile E): must NEVER be called
      if (req.url === "/src-e/v1/chat/completions") {
        hits.e++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }

      // Scenario B Enabled Cross-Protocol Backup (Profile D, anthropic_messages)
      if (req.url === "/src-d/v1/messages") {
        hits.d++;
        capturedAnthropicBody = body;
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Mid-review cross-protocol failover to Anthropic D succeeded.",
          findings: [],
          markdown_report: "# LGTM\n\nFailover D succeeded.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: okJson } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-failover-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    env: { ...process.env, CODE_REVIEWER_RETRY_DELAYS_MS: "20,40,60" },
    stderr: "pipe",
  });
  const client = new Client({ name: "failover-test", version: "1.6.0" });

  try {
    await client.connect(transport);

    const profA = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Source A (504)",
        protocol: "openai_chat",
        base_url: `${baseUrl}/src-a/v1`,
        api_key: "sk-a-1234",
        model: "model-a",
        proxy_mode: "direct",
        set_active: true,
      },
    })).structuredContent.profile;
    const profB = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Source B (OK)",
        protocol: "openai_chat",
        base_url: `${baseUrl}/src-b/v1`,
        api_key: "sk-b-1234",
        model: "model-b",
        proxy_mode: "direct",
      },
    })).structuredContent.profile;

    // Scenario A: Source A fails twice (504) -> routes to B -> succeeds -> promotes B to active_profile_id!
    const startA = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Test 2-strike failover on 504", mode: "quick" },
    });
    const { stdout: outA } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startA.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(hits.a, 2, "Source A must be tried exactly 2 times before failing over");
    assert.equal(hits.b, 1, "Source B must succeed on attempt 1");
    assert.ok(outA.includes("Failover:"), `Expected Failover summary line in stdout:\n${outA}`);
    assert.ok(outA.includes("Source B (OK)"), `Expected winning profile name in stdout:\n${outA}`);
    const listAfterA = (await client.callTool({ name: "app_list_profiles", arguments: {} })).structuredContent;
    assert.equal(listAfterA.active_profile_id, profB.id, "Winning backup B must become default active profile");

    // Subsequent call goes DIRECTLY to B (0 additional hits on A!)
    const startA2 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Next request uses promoted default B", mode: "quick" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startA2.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(hits.a, 2, "Old dead Source A must NOT be retried after promotion to B");
    assert.equal(hits.b, 2, "Promoted default Source B must handle the next request directly");

    // Scenario B: Mid-deep-review HTTP 402 (余额不足) x2 on Responses C -> skips disabled E -> routes to Anthropic D!
    const profC = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Source C (Responses 402)",
        protocol: "openai_responses",
        base_url: `${baseUrl}/src-c/v1`,
        api_key: "sk-c-1234",
        model: "model-c",
        proxy_mode: "direct",
        set_active: true,
      },
    })).structuredContent.profile;
    const profE = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Source E (Disabled)",
        protocol: "openai_chat",
        base_url: `${baseUrl}/src-e/v1`,
        api_key: "sk-e-1234",
        model: "model-e",
        failover_enabled: false,
        proxy_mode: "direct",
      },
    })).structuredContent.profile;
    const profD = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Source D (Anthropic OK)",
        protocol: "anthropic_messages",
        base_url: `${baseUrl}/src-d`,
        api_key: "sk-d-1234",
        model: "claude-d",
        failover_enabled: true,
        proxy_mode: "direct",
      },
    })).structuredContent.profile;

    // Reorder so order is C -> E (disabled) -> D (enabled) -> A -> B
    const reordered = (await client.callTool({
      name: "app_reorder_profiles",
      arguments: { profile_ids: [profC.id, profE.id, profD.id, profA.id, profB.id] },
    })).structuredContent;
    assert.equal(reordered.profiles[0].id, profC.id);
    assert.equal(reordered.profiles[1].id, profE.id);
    assert.equal(reordered.profiles[1].failover_enabled, false);
    assert.equal(reordered.profiles[2].id, profD.id);

    const startB = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Test deep cross-protocol failover on 402", mode: "deep" },
    });
    const { stdout: outB } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startB.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(hits.c, 3, "Source C: 1 tool-call turn + 2 failed 402 turns");
    assert.equal(hits.e, 0, "Disabled Source E must be skipped completely");
    assert.equal(hits.d, 1, "Enabled Source D must finish Turn 2 cleanly");
    assert.ok(outB.includes("claude-d"), `Expected failover model claude-d in output:\n${outB}`);

    // Verify Anthropic D received sanitized tool_use / tool_result WITHOUT Responses opaque reasoning blob
    const anthropicWire = JSON.stringify(capturedAnthropicBody);
    assert.ok(!anthropicWire.includes("opaque-responses-blob"), "Must strip rawAssistantState across protocols");
    assert.ok(anthropicWire.includes("tool_use") && anthropicWire.includes("tool_result"), "Must preserve tool call & result history");
    assert.ok(anthropicWire.includes("export function add"), "Must carry over Turn 1 read_file output");

    const listAfterB = (await client.callTool({ name: "app_list_profiles", arguments: {} })).structuredContent;
    assert.equal(listAfterB.active_profile_id, profD.id, "Winning backup D must be promoted to active default");

    const progB = (await client.callTool({ name: "get_job_progress", arguments: { job_id: startB.structuredContent.job_id } })).structuredContent.job;
    const detailB = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: progB.review_id } })).structuredContent.record;
    assert.equal(detailB.profile_id, profD.id);
    assert.equal(detailB.failover_events?.length, 1);
    assert.equal(detailB.failover_events[0].from_profile_id, profC.id);
    assert.equal(detailB.failover_events[0].to_profile_id, profD.id);

    // Scenario C: disabling auto_failover stops routing from dead Source A to healthy backups
    await client.callTool({ name: "app_set_active_profile", arguments: { id: profA.id } });
    await client.callTool({ name: "app_set_failover_settings", arguments: { auto_failover: false } });
    const hitsBBefore = hits.b;
    const startC = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Verify auto_failover=false stops routing", mode: "quick" },
    });
    let failedWhenDisabled = false;
    try {
      await execFileAsync(
        PYTHON_BIN,
        [WAIT_SCRIPT, startC.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
        { timeout: 15_000 },
      );
    } catch (err) {
      failedWhenDisabled = true;
      assert.equal(err.code, 1);
    }
    assert.ok(failedWhenDisabled, "Must fail without switching when auto_failover=false");
    assert.equal(hits.b, hitsBBefore, "Must NOT route to backup B when auto_failover=false");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Performance & Batch Tools: read_files, multi-query grep_search with context_lines, Turn 1 prefetch, prompt_cache_key/parallel_tool_calls + 400 fallback, and batch ACL", async () => {
  let chatCalls = 0;
  let anthropicCalls = 0;
  let firstChatBody = null;
  let secondChatBody = null;
  let firstAnthropicBody = null;
  const toolOutputs = {};

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;

      if (req.url === "/oai/v1/chat/completions") {
        chatCalls++;
        if (chatCalls === 1) {
          firstChatBody = body;
          // Simulate relay rejecting prompt_cache_key -> must auto-retry cleanly without it!
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unknown parameter: prompt_cache_key" } }));
          return;
        }
        if (chatCalls === 2) {
          secondChatBody = body;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const calls = [
            {
              id: "tc_batch_read",
              name: "read_files",
              args: {
                items: [
                  { file_path: "src/calc.js", start_line: 1, end_line: 10 },
                  { file_path: "src/helper.js", start_line: 1, end_line: 20 },
                  { file_path: "secrets/private.js" },
                ],
              },
            },
            {
              id: "tc_batch_grep",
              name: "grep_search",
              args: {
                context_lines: 1,
                queries: [
                  { query: "TARGET_ALPHA" },
                  { query: "TARGET_BETA" },
                ],
              },
            },
          ];
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: calls.map((c, idx) => ({
                      index: idx,
                      id: c.id,
                      type: "function",
                      function: { name: c.name, arguments: JSON.stringify(c.args) },
                    })),
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        for (const m of body.messages || []) {
          if (m.role === "tool" && m.tool_call_id) {
            toolOutputs[m.tool_call_id] = String(m.content || "");
          }
        }
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Batch tools and prefetch verified.",
          findings: [],
          markdown_report: "# LGTM\n\nBatch tools verified.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: okJson }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      if (req.url === "/ant/v1/messages") {
        anthropicCalls++;
        if (anthropicCalls === 1) {
          firstAnthropicBody = body;
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Extra inputs are not permitted: cache_control" } }));
          return;
        }
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Anthropic cache_control fallback succeeded.",
          findings: [],
          markdown_report: "# LGTM\n\nAnthropic fallback OK.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: okJson } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-perf-data-"));
  const repoDir = createTempGitRepo();

  fs.mkdirSync(path.join(repoDir, "secrets"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "helper.js"),
    "// before line alpha\nexport const alpha = 'TARGET_ALPHA';\n// after line alpha\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "calc.js"),
    "// before line beta\nexport const beta = 'TARGET_BETA';\nexport function add(a, b) { return a + b; }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "secrets", "private.js"),
    "export const secret = 'TARGET_ALPHA_SECRET';\n",
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "add perf test files"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(
    path.join(repoDir, "src", "calc.js"),
    "// before line beta\nexport const beta = 'TARGET_BETA';\nexport function add(a, b) { return a + b + 0; }\n",
    "utf8",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "perf-test", version: "1.7.0" });

  try {
    await client.connect(transport);
    const oaiProf = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "OAI Perf",
        protocol: "openai_chat",
        base_url: `${baseUrl}/oai/v1`,
        api_key: "sk-oai-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        denied_paths: ["secrets/"],
        set_active: true,
      },
    })).structuredContent.profile;

    const startOai = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Test batch tools & prefetch", mode: "deep", profile: oaiProf.id },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startOai.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );

    // 1. Prompt Cache key + parallel_tool_calls + HTTP 400 fallback
    assert.equal(firstChatBody.parallel_tool_calls, true, "Must set parallel_tool_calls: true");
    assert.ok(String(firstChatBody.prompt_cache_key || "").startsWith("cr_"), "Must send stable prompt_cache_key");
    assert.equal("prompt_cache_key" in secondChatBody, false, "Must strip prompt_cache_key on 400 fallback");
    assert.equal(secondChatBody.parallel_tool_calls, true, "Should keep parallel_tool_calls when only cache key was rejected");

    // 2. Turn 1 prefetch includes git diff & repo layout
    const initialUserMsg = JSON.stringify(firstChatBody.messages);
    assert.ok(initialUserMsg.includes("Prefetched Git Diff"), "Turn 1 must prefetch small git diff");
    assert.ok(initialUserMsg.includes("Prefetched Repository Layout"), "Turn 1 must prefetch repo layout");

    // 3. read_files batch-reads allowed files and isolates denied file error cleanly
    assert.ok(toolOutputs.tc_batch_read.includes("TARGET_BETA"), "read_files must return src/calc.js");
    assert.ok(toolOutputs.tc_batch_read.includes("TARGET_ALPHA"), "read_files must return src/helper.js");
    assert.ok(toolOutputs.tc_batch_read.includes("[Error: Access denied"), "read_files must isolate denied_paths error");
    assert.ok(!toolOutputs.tc_batch_read.includes("TARGET_ALPHA_SECRET"), "read_files must not leak denied file content");

    // 4. grep_search multi-query + context_lines + ACL
    assert.ok(toolOutputs.tc_batch_grep.includes('=== Query [1/2]: "TARGET_ALPHA" ==='), "grep_search must format batch query 1");
    assert.ok(toolOutputs.tc_batch_grep.includes('=== Query [2/2]: "TARGET_BETA" ==='), "grep_search must format batch query 2");
    assert.ok(toolOutputs.tc_batch_grep.includes("// before line alpha"), "grep_search context_lines must include preceding line");
    assert.ok(toolOutputs.tc_batch_grep.includes("// after line alpha"), "grep_search context_lines must include following line");
    assert.ok(!toolOutputs.tc_batch_grep.includes("TARGET_ALPHA_SECRET"), "grep_search must not leak denied file");

    // 5. Anthropic cache_control + HTTP 400 fallback
    const antProf = (await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Anthropic Cache",
        protocol: "anthropic_messages",
        base_url: `${baseUrl}/ant`,
        api_key: "sk-ant-1234",
        model: "claude-sonnet-4-6",
        proxy_mode: "direct",
      },
    })).structuredContent.profile;
    const startAnt = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Test Anthropic cache_control fallback", mode: "deep", profile: antProf.id },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startAnt.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(anthropicCalls, 2, "Must retry once without cache_control on 400");
    assert.equal(firstAnthropicBody.system[0]?.cache_control?.type, "ephemeral", "Must send cache_control on Anthropic system block");
    assert.equal(firstAnthropicBody.tools.at(-1)?.cache_control?.type, "ephemeral", "Must send cache_control on last Anthropic tool");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Non-Git Workspace Detection: omits git_diff, skips git prefetch, and instructs model not to use git", async () => {
  const capturedBodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        capturedBodies.push(body);
        const okJson = JSON.stringify({
          verdict: "lgtm",
          summary: "Non-Git workspace reviewed without git.",
          findings: [],
          markdown_report: "# LGTM\n\nNon-Git review complete.",
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: okJson }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-nongit-data-"));
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-nongit-ws-"));
  fs.mkdirSync(path.join(plainDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(plainDir, "src", "main.py"), "print('hello non-git')\n", "utf8");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "nongit-test", version: "1.7.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "NonGit Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-nongit-1234",
        model: "gpt-5.4",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    // 1. Deep mode on non-Git workspace
    const startDeep = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: plainDir, intent: "Review plain folder script", mode: "deep" },
    });
    const { stdout: deepOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startDeep.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(deepOut.includes("Verdict: LGTM"), `Expected LGTM for deep non-Git review:\n${deepOut}`);

    const deepBody = capturedBodies[0];
    assert.ok(deepBody, "Must capture deep request body");
    const deepToolNames = (deepBody.tools || []).map((t) => t.function?.name || t.name);
    assert.ok(!deepToolNames.includes("git_diff"), `git_diff must be omitted in non-Git workspace, got: ${deepToolNames}`);
    for (const expectedTool of ["read_files", "read_file", "grep_search", "list_files"]) {
      assert.ok(deepToolNames.includes(expectedTool), `Expected tool ${expectedTool} to remain available`);
    }
    const deepSysMsg = String(deepBody.messages.find((m) => m.role === "system")?.content || "");
    const deepUserMsg = String(deepBody.messages.find((m) => m.role === "user")?.content || "");
    assert.ok(deepSysMsg.includes("NOT a Git repository"), `Deep system prompt must mention non-Git status:\n${deepSysMsg}`);
    assert.ok(deepUserMsg.includes("NOT a Git repository"), `Deep user prompt must mention non-Git status:\n${deepUserMsg}`);
    assert.ok(!deepUserMsg.includes("Prefetched Git Diff"), "Deep user prompt must not include Prefetched Git Diff");
    assert.ok(deepUserMsg.includes("Prefetched Repository Layout"), "Deep user prompt should include layout prefetch");

    // 2. Quick mode on non-Git workspace
    const startQuick = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: plainDir, intent: "Quick review plain folder", mode: "quick" },
    });
    const { stdout: quickOut } = await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, startQuick.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.ok(quickOut.includes("Verdict: LGTM"), `Expected LGTM for quick non-Git review:\n${quickOut}`);

    const quickBody = capturedBodies[1];
    const quickSysMsg = String(quickBody.messages.find((m) => m.role === "system")?.content || "");
    const quickUserMsg = String(quickBody.messages.find((m) => m.role === "user")?.content || "");
    assert.ok(quickSysMsg.includes("NOT a Git repository"), "Quick system prompt must mention non-Git status");
    assert.ok(quickUserMsg.includes("NOT a Git repository"), "Quick user prompt must mention non-Git status");
    assert.ok(!quickUserMsg.includes("## Git Diff"), "Quick user prompt must skip Git Diff section");
    assert.ok(quickUserMsg.includes("## Repository Layout"), "Quick user prompt should include Repository Layout fallback");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});

test("Structured Output Reliability & Cache Telemetry: submit_review tool, leading progress JSON skip, drifted-schema auto-repair, and cached_input_tokens", async () => {
  const capturedBodies = [];
  let reqNum = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        capturedBodies.push(body);
        reqNum++;

        res.writeHead(200, { "Content-Type": "text/event-stream" });

        // Call 1 (Case 1 Turn 1): read_file with cached_tokens=750
        if (reqNum === 1) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "tc_s1_read",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/calc.js" }) },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 750 } },
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Call 2 (Case 1 Turn 2): submit_review with cached_tokens=750
        if (reqNum === 2) {
          const submitArgs = {
            verdict: "approve_with_notes",
            consensus_status: "needs_reply",
            summary: "Submitted cleanly via submit_review tool.",
            open_questions: [{ target: "technical", question: "Confirm divide(a, 0) behavior?" }],
            findings: [{
              severity: "risk",
              title: "Division edge case",
              file: "src/calc.js",
              line: "4-6",
              detail: "Zero denominator needs explicit handling.",
              suggestion: "Check b === 0 before dividing.",
            }],
            markdown_report: "# Discussion Round 1\n\nSubmitted via `submit_review`.",
          };
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "tc_s1_submit",
                  type: "function",
                  function: { name: "submit_review", arguments: JSON.stringify(submitArgs) },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 1000, completion_tokens: 150, total_tokens: 1150, prompt_tokens_details: { cached_tokens: 750 } },
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Call 3 (Case 2 quick): leading {"progress":...} wrapper followed by valid review JSON
        if (reqNum === 3) {
          const content = `${JSON.stringify({ progress: "done" })}\n${JSON.stringify({
            verdict: "lgtm",
            summary: "Clean after progress wrapper.",
            findings: [],
            markdown_report: "# LGTM\n\nClean.",
          })}`;
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { content }, finish_reason: "stop" }],
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Call 4 (Case 3 quick discuss): drifted custom-key JSON (no verdict/findings/summary)
        if (reqNum === 4) {
          const content = `${JSON.stringify({ progress: "working" })}\n${JSON.stringify({
            review_type: "discuss",
            consensus_reached: false,
            independent_findings: [{ title: "Wrong probe prediction", file: "src/calc.js", line: "4" }],
            questions_for_next_round: ["Fix F01 first?"],
          })}`;
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: { content }, finish_reason: "stop" }],
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Call 5 (Case 3 auto-repair turn): ONLY submit_review tool allowed, returns cleanly mapped payload
        const repairedArgs = {
          verdict: "approve_with_notes",
          consensus_status: "needs_reply",
          summary: "Repaired drifted JSON into clean discuss schema.",
          open_questions: [{ target: "technical", question: "Fix F01 first?" }],
          findings: [{
            severity: "risk",
            title: "Wrong probe prediction",
            file: "src/calc.js",
            line: "4",
            detail: "Probe received incorrect prediction values.",
            suggestion: "Align probe target with committed predictions.",
          }],
          markdown_report: "# Repaired Round 1\n\nFixed drifted schema automatically.",
        };
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "tc_s3_repair",
                type: "function",
                function: { name: "submit_review", arguments: JSON.stringify(repairedArgs) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-struct-data-"));
  const repoDir = createTempGitRepo();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "struct-test", version: "1.7.1" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Struct Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-struct-1234",
        model: "gpt-6.3-astra",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    // 1. Deep discuss via submit_review + cached_input_tokens accumulation
    const s1 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Discuss calc.js division handling", mode: "deep", review_type: "discuss" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s1.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    const p1 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: s1.structuredContent.job_id } })).structuredContent.job;
    const d1 = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: p1.review_id } })).structuredContent.record;
    const c1Tools = (capturedBodies[0].tools || []).map((t) => t.function?.name || t.name);
    assert.ok(c1Tools.includes("submit_review"), `Deep tools must include submit_review, got: ${c1Tools}`);
    assert.equal(d1.verdict, "approve_with_notes");
    assert.equal(d1.consensus_status, "needs_reply");
    assert.equal(d1.findings.length, 1);
    assert.equal(d1.open_questions.length, 1);
    assert.equal(d1.summary, "Submitted cleanly via submit_review tool.");
    assert.equal(d1.usage?.cached_input_tokens, 1500, "Must accumulate cached_input_tokens across turns");

    // 2. Leading {"progress":...} wrapper + valid second JSON -> 1 call, NO repair turn
    const s2 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Quick check with progress wrapper", mode: "quick" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s2.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(reqNum, 3, "Valid second JSON after progress wrapper must NOT trigger repair turn");
    const p2 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: s2.structuredContent.job_id } })).structuredContent.job;
    const d2 = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: p2.review_id } })).structuredContent.record;
    assert.equal(d2.verdict, "lgtm");
    assert.equal(d2.summary, "Clean after progress wrapper.");

    // 3. Drifted custom-key JSON -> automatic 1-turn repair with ONLY submit_review tool
    const s3 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Quick discuss with drifted schema", mode: "quick", review_type: "discuss" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s3.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    assert.equal(reqNum, 5, "Drifted JSON must trigger exactly 1 automatic repair turn");
    const repairTools = (capturedBodies[4].tools || []).map((t) => t.function?.name || t.name);
    assert.deepEqual(repairTools, ["submit_review"], "Repair turn must expose ONLY submit_review");
    const p3 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: s3.structuredContent.job_id } })).structuredContent.job;
    const d3 = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: p3.review_id } })).structuredContent.record;
    assert.equal(d3.findings.length, 1);
    assert.equal(d3.open_questions.length, 1);
    assert.equal(d3.consensus_status, "needs_reply");
    assert.ok(!d3.summary.startsWith("{"), `Summary must not start with raw JSON: ${d3.summary}`);
    assert.equal(d3.summary, "Repaired drifted JSON into clean discuss schema.");
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Cross-Round Verified Codebase Memory: codebase_notes carry-forward, recent-round full markdown retention, and mtime:size modified/unchanged detection", async () => {
  const capturedBodies = [];
  let reqNum = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        capturedBodies.push(body);
        reqNum++;

        res.writeHead(200, { "Content-Type": "text/event-stream" });

        // Round 1 Turn 1: batch-read src/calc.js and src/helper.js
        if (reqNum === 1) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "tc_mem_r1_read",
                  type: "function",
                  function: {
                    name: "read_files",
                    arguments: JSON.stringify({
                      items: [{ file_path: "src/calc.js" }, { file_path: "src/helper.js" }],
                    }),
                  },
                }],
              },
              finish_reason: "tool_calls",
            }],
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Round 1 Turn 2: submit_review with codebase_notes + unique markdown anchor
        if (reqNum === 2) {
          const r1Args = {
            verdict: "approve_with_notes",
            consensus_status: "needs_reply",
            summary: "R1 completed initial audit.",
            open_questions: [{ target: "technical", question: "Confirm zero-denominator policy?" }],
            findings: [{
              severity: "risk",
              title: "Division guard missing",
              file: "src/calc.js",
              line: "4",
              detail: "divide(a, b) lacks explicit b === 0 handling.",
              suggestion: "Throw RangeError or return NaN explicitly.",
            }],
            markdown_report: "## Round 1 Derivation\n\nDERIVATION_ANCHOR_R1: Verified exact call path across calc.js and helper.js.",
            codebase_notes: "VERIFIED_NOTES_R1: src/calc.js:1-6 defines divide(a, b); src/helper.js:1-3 exports normalize(x).",
          };
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "tc_mem_r1_submit",
                  type: "function",
                  function: { name: "submit_review", arguments: JSON.stringify(r1Args) },
                }],
              },
              finish_reason: "tool_calls",
            }],
          })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }

        // Round 2 Turn 1: immediately submit converged conclusion
        const r2Args = {
          verdict: "lgtm",
          consensus_status: "converged",
          summary: "R2 converged using carried-forward notes.",
          open_questions: [],
          findings: [],
          markdown_report: "## Round 2 Converged\n\nRe-checked modified calc.js, trusted unchanged helper.js.",
        };
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "tc_mem_r2_submit",
                type: "function",
                function: { name: "submit_review", arguments: JSON.stringify(r2Args) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-mem-data-"));
  const repoDir = createTempGitRepo();
  fs.writeFileSync(path.join(repoDir, "src", "helper.js"), "export function normalize(x) { return x; }\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "add helper.js"], { cwd: repoDir, stdio: "ignore" });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_BUNDLE, "--data-dir", dataDir, "--ui-html", UI_BUNDLE, "--plugin-root", ROOT],
    stderr: "pipe",
  });
  const client = new Client({ name: "mem-test", version: "1.8.0" });

  try {
    await client.connect(transport);
    await client.callTool({
      name: "app_save_profile",
      arguments: {
        name: "Mem Mock",
        protocol: "openai_chat",
        base_url: `${baseUrl}/v1`,
        api_key: "sk-mem-1234",
        model: "gpt-6.3-astra",
        proxy_mode: "direct",
        set_active: true,
      },
    });

    // Round 1
    const s1 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, intent: "Discuss division guard and helper normalization", mode: "deep", review_type: "discuss" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s1.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );
    const p1 = (await client.callTool({ name: "get_job_progress", arguments: { job_id: s1.structuredContent.job_id } })).structuredContent.job;
    const d1 = (await client.callTool({ name: "app_get_history_detail", arguments: { review_id: p1.review_id } })).structuredContent.record;
    assert.ok(d1.rounds[0].codebase_notes?.includes("VERIFIED_NOTES_R1"), "R1 must persist codebase_notes");
    assert.ok(d1.rounds[0].file_fingerprints?.["src/calc.js"], "R1 must snapshot src/calc.js fingerprint");
    assert.ok(d1.rounds[0].file_fingerprints?.["src/helper.js"], "R1 must snapshot src/helper.js fingerprint");

    // Mutate src/calc.js (both content length and mtime), leave src/helper.js untouched
    const calcPath = path.join(repoDir, "src", "calc.js");
    fs.writeFileSync(calcPath, "export function divide(a, b) {\n  if (b === 0) throw new RangeError('zero');\n  return a / b;\n}\n", "utf8");

    // Round 2
    const s2 = await client.callTool({
      name: "cross_review",
      arguments: { repo_path: repoDir, session_id: d1.id, intent: "Updated calc.js with RangeError guard.", mode: "deep", review_type: "discuss" },
    });
    await execFileAsync(
      PYTHON_BIN,
      [WAIT_SCRIPT, s2.structuredContent.job_id, "--data-dir", dataDir, "--interval", "0.2"],
      { timeout: 15_000 },
    );

    const r2Body = capturedBodies[2];
    const r2FoldedAsst = String(r2Body.messages.find((m) => m.role === "assistant")?.content || "");
    const r2UserMsg = String(r2Body.messages.filter((m) => m.role === "user").at(-1)?.content || "");

    assert.ok(r2FoldedAsst.includes("DERIVATION_ANCHOR_R1"), `Most recent round markdown must be preserved:\n${r2FoldedAsst}`);
    assert.ok(r2UserMsg.includes("Carried-Forward Verified Codebase Memory"), "R2 user prompt must include carry-forward memory header");
    assert.ok(r2UserMsg.includes("VERIFIED_NOTES_R1"), "R2 user prompt must carry forward R1 codebase_notes");
    const modLine = r2UserMsg.split(/\r?\n/).find((l) => l.includes("MODIFIED on disk")) || "";
    const unchLine = r2UserMsg.split(/\r?\n/).find((l) => l.includes("UNCHANGED on disk")) || "";
    assert.ok(modLine.includes("src/calc.js"), `src/calc.js must be flagged MODIFIED, got: ${modLine}`);
    assert.ok(unchLine.includes("src/helper.js"), `src/helper.js must be flagged UNCHANGED, got: ${unchLine}`);
  } finally {
    await client.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
