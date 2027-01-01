<div align="center">
  <img src="assets/logo.svg" width="56" height="56" alt="agy-code-reviewer logo" />
  <h1>agy-code-reviewer</h1>
  <p>
    <strong>面向 Google Antigravity 的外部模型独立交叉代码审查插件 —— 零主对话上下文膨胀。</strong>
  </p>
  <p>
    <a href="README.md">English</a> &nbsp;|&nbsp; <a href="README.zh-CN.md"><strong>简体中文</strong></a>
  </p>
  <p>
    <a href="https://github.com/ljs-2002/agy-code-reviewer/actions/workflows/ci.yml"><img src="https://github.com/ljs-2002/agy-code-reviewer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Antigravity-Global_Plugin-111827?style=flat-square" alt="Antigravity Plugin" />
    <img src="https://img.shields.io/badge/MCP_App-Interactive_UI-2563eb?style=flat-square" alt="MCP App" />
    <img src="https://img.shields.io/badge/version-1.8.0-10b981?style=flat-square" alt="Version 1.8.0" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="Node 20+" />
    <img src="https://img.shields.io/badge/license-MIT-6b7280?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**`agy-code-reviewer`** 为 Google Antigravity（AGY）接入一个真正独立的外部模型代码审查器，全面支持 **OpenAI Chat Completions**、**OpenAI Responses API**、**Anthropic Messages API** 及各类兼容中转站 / 国产模型。

与直接把大段 diff 塞进主对话不同，AGY 仅通过「传引用」传递极简元数据（`repo_path` + 1～2 句修改意图）。插件本地 MCP Server 会在后台拉起隔离的只读 Mini-Agent 自行查 diff、追踪调用链，走 SSE 流式传输并内置断网自动重连；完整可读长报告自动落盘到当前项目的 `<repo>/.code-reviewer/reports/`（自动 Git 忽略），主对话只接收精简结论与每条问题的精确 `文件:行号`，真正做到**高信噪比、零上下文污染**。

<div align="center">
  <img src="assets/screenshot-inline-running.png" width="700" alt="后台实时进度卡片" />
  <br /><br />
  <img src="assets/screenshot-inline-result.png" width="700" alt="对话内永久保留的审查结果卡片" />
</div>

---

## 核心特性

- **严格传引用（零主对话上下文膨胀）**：源码与 diff 全程留在 MCP Server 内部处理；主对话只拿精简结论、`[file:line]` 问题清单、`Review ID` 以及按需读取的本地完整报告路径。
- **四种协作模式（代码审查 / 方案审查 / 技术建议 / 多轮讨论）**：
  - `code` *（默认）*：代码 / diff 的 Bug 与风险核查。
  - `plan`：对照真实代码库审查架构方案、设计文档或重构计划。
  - `advice`：面向算法优化、性能调优或重构思路提出带精确 `[file:line]` 的可执行建议，并直接展开返回给主对话。
  - `discuss` *（+ 通用 `session_id` 追问续聊）*：主模型与外部模型的**回合制双向讨论**（默认 6 轮可在配置档/单次自定义，双边显式剩余轮次倒计时与软收敛提醒，跨轮持久化 `codebase_notes` 已核实代码备忘 + 保留紧邻上轮完整分析 + `mtime:size` 文件变更防过期校验避免次轮重复重读未改动文件，区分 `[技术探讨]` 与 `[需用户拍板]` 问题，单会话演进式长报告 + UI「讨论过程」时间线 Tab）；也能对任意已有审查结果用 `session_id` 直接追问辩论。
- **Deep / Quick 双审查模式**：
  - `deep` *（默认）*：MCP 内置多轮只读 Mini-Agent，配备 5 个仓库沙箱工具（`git_diff`、`read_files`、`read_file`、`grep_search`、`list_files`）与强契约 `submit_review` 终稿提交工具，支持单次批量读 10 个文件/行段（单文件上限 800 行）、`grep_search` 批量查询与 `context_lines` 上下文行、Turn 1 本地预取 diff/目录、发起前自动探测非 Git 目录（跳过 `git_diff` 并引导直接读文件）、同轮工具并发执行、Prompt Cache 加速与命中数采集（`prompt_cache_key` / `cache_control`，不支持的中转站自动 400 回退，详情页展示 `cached` 占比）、`parallel_tool_calls: true`、输出偏离契约自动 1 轮格式纠偏、防重复调用与独立最终汇总轮。
  - `quick`：单轮快速核查当前 diff 与目标文件。
- **文件访问控制（白名单 / 黑名单）**：支持在**配置档设置面板**和**单次 `cross_review` 调用参数**中同时配置 `allowed_paths`（仅允许访问）与 `denied_paths`（禁止访问，支持相对路径、目录与通配符如 `src/**`、`secrets/`、`*.csv`）。遵循最小权限原则：黑名单优先级高于白名单，单次白名单仅与配置档白名单取交集，全链路覆盖 `read_file`、`grep_search`、`list_files` 与 `git_diff`（含 `--stat` 与 `status --short`）。
- **灵活探索预算预设**：按配置档自由选择 5 档预算 —— **轻量**（10 轮 / 3m）、**标准**（25 轮 / 6m）、**深度**（50 轮 / 12m）、**不限轮数**（不限 / 20m）与 **自定义**。
- **异步后台执行 + 永久保留结果卡片**：`< 1s` 返回任务并渲染实时进度卡片（支持随时取消、抗跨机时钟偏差）；通过 `wait_job.py` 后台哨兵自动唤醒主对话（零轮询空转），完成后调用 `show_review_result` 让最终结果卡片永久留在对话中。
- **自动退避重连 + 流式断连恢复**：遇到 TLS 握手瞬断、SSE 流式中途断连或上游 `HTTP 429 / 5xx` 时，自动按 `5s → 10s → 15s` 退避重试当前轮次（最多 3 次），并在卡片上实时提示重连状态，不丢前面已完成的探索上下文。
- **自动多源故障切换（Failover）**：每个配置档均可在设置界面单独开关是否启用（默认全部启用），并支持调整切换优先级。默认源连续失败 **2 次**（超时、网络错误、5xx/429、欠费/余额不足/HTTP 402 或鉴权失败）后，自动路由至下一个已启用的备用源继续请求（`deep` 模式自动清理跨协议消息格式保留上下文），成功后自动将可用源切换为默认配置档。
- **务实去噪（双层抑制过度防御）**：基于第一性原理区分真实 Bug（`blocking` / `risk`）与可选防御性加固（`[Defensive]` 归入 `suggestion`），同时通过常驻规则 `rules/AGENTS.md` 默认过滤过度防御噪音，无需每次手动提醒。
- **项目内完整长报告 + 一键/多选彻底清理**：自动在 `<repo>/.code-reviewer/reports/<review_id>.md` 输出含 `Findings & Locations` 的完整 Markdown 报告并生成 `.gitignore`（`*`）确保 `git status` 零污染；支持在结果卡片直接「清理文件」，或在历史面板「多选删除 / 一键清空」（删完最后一份自动移除空的 `.code-reviewer/` 目录）。
- **私有配置面板 + 多协议代理**：内置 MCP App 可视化面板（侧边栏全局页 & 侧栏 `+` 菜单），支持多配置档管理、一键拉取 `/models`、实时连接测试、思考强度 / Fast 模式与 `system` / `direct` / `custom`（`http://`、`https://`、`socks5://`）代理；所有配置与密钥均隔离在 `visibility: ["app"]` 工具内，永不暴露给主模型。

---

## 界面预览

### 审查历史、问题发现与多轮讨论时间线
跨仓库统一管理所有历史审查与多轮讨论会话，支持在「发现」「讨论过程（N 轮）」「完整报告（顶部附带各问题对应文件路径一览）」「工具轨迹」间切换，一键复制位置路径，并支持多选批量删除与一键清空。

<div align="center">
  <img src="assets/screenshot-history.png" width="960" alt="审查历史与完整报告详情页" />
</div>

### 多协议 API 配置档、探索预算与讨论上限
独立配置 OpenAI Chat、OpenAI Responses 或 Anthropic Messages 协议、思考强度、Fast 模式、探索预算、默认多轮讨论上限（`2–12` 轮）及 HTTP/SOCKS5 代理，内置模型列表拉取与连通性测试。

<div align="center">
  <img src="assets/screenshot-profiles.png" width="960" alt="API 配置档与预算管理页" />
</div>

---

## 架构概览

```mermaid
flowchart LR
  U["用户在 Antigravity 对话中显式触发"] --> AGY["Antigravity 主模型"]
  AGY -->|"cross_review(repo_path, intent, review_type, session_id)"| MCP["本地 MCP Server (Node.js)"]
  MCP -->|"<1s 返回 running + wait_command"| AGY
  AGY -.->|"后台静默等待 wait_job.py"| MCP
  MCP -->|"只读沙箱: git_diff / read_file / grep / list"| REPO["目标 Git 仓库"]
  MCP <-->|"SSE 流式传输 + 5s/10s/15s 自动重连"| LLM["外部模型 API"]
  MCP -->|"完整 / 演进式 .md 长报告 (自动 .gitignore)"| REPORT["<repo>/.code-reviewer/reports/*.md"]
  MCP -->|"精简结论 / 本轮增量 + 开放问题"| AGY
  AGY -.->|"技术问题自动续聊 (session_id)"| MCP
  AGY -->|"show_review_result(review_id / session_id)"| CARD["对话内永久保留的结果卡片"]
```

---

## 安装指南

### 环境要求

- **Node.js 20+**（`PATH` 中可执行 `node`，运行时直接执行单文件 `dist/server.cjs`，无需 `node_modules`）
- **Python 3**（Windows 为 `python`，macOS / Linux 为 `python3`，仅使用标准库运行 `wait_job.py`）

### 方式一：下载绿色发布包安装 *（推荐，零构建）*

1. 前往 [GitHub Releases](https://github.com/ljs-2002/agy-code-reviewer/releases) 下载 `code-reviewer-v1.8.0.zip`。
2. 将压缩包中的 `code-reviewer/` 目录解压到 Antigravity 全局插件目录：
   - **Windows**：`C:\Users\<用户名>\.gemini\config\plugins\code-reviewer\`
   - **macOS / Linux**：`~/.gemini/config/plugins/code-reviewer/`
   - 解压后确认 `plugin.json`、`mcp_config.json`、`dist/server.cjs`、`dist/ui.html`、`wait_job.py` 直接位于该 `code-reviewer/` 目录下。
3. 重启 Antigravity（或刷新 MCP Servers）。
4. 从左侧边栏或右侧面板 `+` 菜单打开 **Code Reviewer**，新增 API 配置档、点击测试连接并设为激活。

### 方式二：从源码构建并自动同步

```bash
git clone https://github.com/ljs-2002/agy-code-reviewer.git
cd agy-code-reviewer
npm install
npm run build
```

`npm run build` 会构建服务端单文件（`dist/server.cjs`）与前端单文件（`dist/ui.html`），并自动同步全部 9 个分发文件到 `~/.gemini/config/plugins/code-reviewer/`。

---

## 对话触发方式

根据插件规则（[rules/AGENTS.md](rules/AGENTS.md)），日常编码时**绝不会自动误触发**，只在你明确要求外部模型核查、提建议或多轮讨论时调用：

| 使用场景 | 对话示例 |
| :--- | :--- |
| **深度代码审查** *（默认）* | `"用外部模型帮我核查一下当前改动"` / `"做一次交叉审查"` |
| **方案 / 架构审查** | `"让外部模型对照现有代码审查一下这个重构方案"` |
| **优化 / 技术建议** | `"让外部模型读一下训练模块，提出具体的算法/性能优化建议"` |
| **多轮双模型共创讨论** | `"和外部模型多轮讨论一下这个方法的架构设计，聊收敛后给我最终方案"` |
| **基于已有审查继续追问** | `"接着 rev_... 继续和外部模型讨论，反驳一下第 2 条建议的假设"` |
| **指定审查重点** | `"做一次交叉审查，重点看并发竞争、错误路径和边界条件"` |
| **指定文件范围** | `"用外部模型交叉审查 src/auth/session.ts 和 src/api/client.ts"` |
| **限制文件访问范围** | `"做一次 deep 交叉审查，只允许访问 src/**，禁止访问 secrets/ 和 *.local.json"` |
| **审查历史提交区间** | `"用外部模型对 HEAD~2..HEAD 做一次交叉审查"` |
| **快速单轮审查** | `"用外部模型快速交叉审查一下当前 diff"` |
| **指定 API 配置档** | `"用 Anthropic 配置档帮我做一次深度交叉审查"` |
| **打开配置 / 历史面板** | `"打开 Code Reviewer 面板"` *（或直接点侧边栏 / `+` 菜单入口）* |

---

## 隐私与安全隔离

| 存储位置 | 存放内容 | 是否会随仓库提交/分享 |
| :--- | :--- | :---: |
| `~/.gemini/antigravity/plugin_data/code-reviewer/` | `config.json`（API Key、代理凭据，权限 `0600`）、`history/*.json`、`jobs/*.json` | 绝不 |
| `<repo>/.code-reviewer/reports/*.md` | 临时完整 Markdown 长报告 + 自动生成的 `.gitignore`（`*`） | Git 自动忽略，支持一键清理 |
| `~/.gemini/config/plugins/code-reviewer/` | 纯无状态插件程序与前端单文件 | 可安全打包分发 |

- **只读仓库沙箱**：屏蔽 `.git` 元数据目录、清理 `GIT_*` 环境变量与外部 diff 驱动、自动跳过 `.env` / `.pem` / `.key` 等敏感文件（覆盖 `read_file`、`grep_search` 与 `git_diff` patch hunk），并自动剥离 `.ipynb` 中的巨型 Base64 图片输出。
- **凭据保护**：修改配置档的 `base_url` 域名时强制重新填写密钥，杜绝跨域名凭据泄漏；报错与诊断信息全程自动脱敏。

---

## 本地开发与自动发布

```bash
npm run typecheck   # 服务端与前端 TypeScript 严格检查
npm run dev:ui      # 启动带内置 Mock 数据的前端独立预览
npm run build       # 构建 dist/server.cjs + dist/ui.html 并同步到本机 AGY 插件目录
npm test            # 运行全部 14 组异步 MCP E2E 与安全回归测试
npm run pack        # 构建、同步并打包 release/code-reviewer-v<version>.zip
```

推送版本标签（例如 `git tag v1.8.0 && git push origin v1.8.0`）会自动触发 `.github/workflows/release.yml` 完成类型检查、构建、E2E 测试、生成 `SHA256SUMS.txt` 并发布 GitHub Release。

前后端接口契约详见 [UI_CONTRACT.md](UI_CONTRACT.md)。

---

## 开源协议

[MIT](LICENSE)
