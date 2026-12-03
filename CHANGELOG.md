# Changelog / 更新日志

All notable changes to `opencode-antigravity-plugin` are documented in this file in both Chinese and English.
The `.github/workflows/publish.yml` workflow automatically extracts the matching `## vX.Y.Z` section from this file when a `v*` tag is pushed and publishes it as the GitHub Release notes.

---

## v0.5.1 - 2026-12-03

### 更新内容

- **修复 `subagent` 权限越权引导**：移除 `subagent` 工具增强描述与 MCP 中继 `initialize` 说明中硬编码的 `explore`、`build`、`plan` 枚举，改为明确要求仅从工具描述的 `Available subagents:` 列表中选择 `agent`，避免宿主权限仅开放部分子代理时触发 `Permission denied: subagent`。
- **多步中转回合按 step 增量分摊 Token 用量**：新增游标推进式 `readAgyUsageDeltaWithCursor`，在每次中转 `finish=tool-calls` 步骤上报增量 `gen_metadata` 用量并在最终 `finish=stop` 扣除已上报部分（中断/steer 回合同步从游标补账）。在保证整轮 `ccusage` 总用量 100% 精确的前提下，大幅降低末条消息上下文占用虚高，减少误触发外层自动压缩。
- **修复 OpenCode v2 本地压缩摘要嵌套与截断问题**：`buildLocalCompactionSummary` 现支持识别并展开 OpenCode v2 包裹在 `user` 文本中的 `<conversation-checkpoint>`（含旧版本已被截断套娃的历史检查点），超预算时改为裁掉最旧头部、优先保留最新历史上下文。
- **活着的原生 `agy` 会话剥离冗余 `<conversation-checkpoint>`**：当复用的 `agy` 原生会话已派发过历史时，若外层触发压缩，自动剥离重复的 `<summary>` 与已保留旧回复，仅向 `agy` 发送新增用户输入、合成事件与图片附件，避免重复灌入检查点噪音。

---

### What's Changed

- **Fix Hardcoded `subagent` Agent List**: Removes hardcoded `explore`, `build`, and `plan` agent names from the enriched `subagent` tool description and MCP relay `initialize` instructions, directing the model to pick `agent` strictly from the host-filtered `Available subagents:` list to prevent `Permission denied: subagent` errors.
- **Split Incremental Usage Across Relayed `tool-calls` Steps**: Adds cursor-advancing `readAgyUsageDeltaWithCursor` to report incremental `gen_metadata` token usage on intermediate `finish=tool-calls` steps and subtract already-emitted usage from the final `finish=stop` message (with cursor-aware interrupted-turn fallback). Preserves 100% exact per-turn `ccusage` billing totals while keeping the final message's context occupancy accurate and preventing spurious outer auto-compactions.
- **Fix OpenCode v2 `<conversation-checkpoint>` Compaction Chaining**: Updates `buildLocalCompactionSummary` to unwrap `<conversation-checkpoint>` user text wrappers (including legacy nested/truncated checkpoints) without nesting or 4,000-char front truncation, trimming oldest earlier turns first (`truncateTextKeepTail`) when over budget.
- **Strip Redundant `<conversation-checkpoint>` on Live Native `agy` Sessions**: When an already-active native `agy` session receives a turn after outer OpenCode compaction, strips the duplicate `<summary>` and kept assistant context and forwards only newly arrived user/synthetic content and image attachments (while keeping full checkpoints for fresh ACP sessions).

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.0...v0.5.1

## v0.5.0 - 2026-12-02

### 更新内容

- **优先引导使用 OpenCode 子会话（`+ Code Mode`）**：在系统提示与 `subagent` 工具说明中引导通用子任务优先使用 OpenCode 原生 `mcp_oc_subagent`，以便宿主 UI 完整展示子会话实时进度、工具活动并支持取消；保留 `agy` 原生 `invoke_subagent` 用于 Antigravity 专属能力（`research`、`image-generator`、`workspace: "branch"`、`send_message` 协作）。
- **原生子 Agent 进度增量追踪**：新增 `AgySubagentProgressWatcher`，当调用 `invoke_subagent`（Pure ACP 或原生专属能力）时，增量监听 `agy` 的 `transcript.jsonl` 日志，在思考流（reasoning）中实时输出子 Agent 的步骤序号、工具调用名与完成状态；日志文件不可用时静默降级，不影响父会话正常返回结果。

---

### What's Changed

- **Prefer OpenCode Child Sessions (`+ Code Mode`)**: Guides general subagent delegation toward OpenCode's native `mcp_oc_subagent` (via system prompt guidance and enriched `subagent` tool description) so host UIs stream live child-session progress, tool activity, and cancellation, while reserving `agy`'s native `invoke_subagent` for Antigravity-specific capabilities (`research`, `image-generator`, `workspace: "branch"`, `send_message`).
- **Incremental Native Subagent Progress Tracking**: Adds `AgySubagentProgressWatcher` to incrementally watch `agy`'s `transcript.jsonl` when `invoke_subagent` is used (in Pure ACP or for native capabilities), streaming child step numbers, tool names, and completion updates into the reasoning view; degrades gracefully if transcripts are unavailable without blocking the parent turn.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.9...v0.5.0

## v0.4.9 - 2026-12-02

### 更新内容

- **额度查询**：支持的 `agy` 优先使用 `agy usage --json`；旧版 CLI 自动回退到原有命令。`/agy-usage` 和 ACP 面板继续共用缓存。
- **多段编辑**：一张工具卡保留 `edit_file` 的全部替换片段，完成结果提供文件 diff。OpenChamber 和 OpenCode Desktop 的审批展示每段拟议改动，沿用现有权限规则。
- **兼容性说明**：OpenCode 2.4.2 的 TUI 审批框不渲染 `antigravity.edit` 的 diff；`agy` 1.5.22 的 ACP 回合用量仍可能漏报 `run_workflow` 子流程用量。

---

### What's Changed

- **Quota Usage Query**: Prefers `agy usage --json` on supported `agy` versions and automatically falls back to the legacy command on older CLIs. `/agy-usage` and the ACP popover continue to share the same cache.
- **Multi-Edit Support**: Retains all replacement segments of `edit_file` in a single tool card and includes the final file diff in the completion result. OpenChamber and OpenCode Desktop approval prompts display every proposed edit under the existing permission rules.
- **Compatibility Notes**: OpenCode 2.4.2's TUI approval prompt does not render diffs for `antigravity.edit`; `agy` 1.5.22 ACP per-turn token usage may still omit `run_workflow` sub-workflow usage.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.8...v0.4.9

## v0.4.8 - 2026-12-02

### 更新内容

- **修复非包含式输入缓存用量换算**：修正 ACP token 用量统计中 `inputTokens` 与 `cachedReadTokens` 的换算逻辑。
- **中断回合 SQLite 用量补账**：新增 `src/agy-usage-db.ts`，在回合被中途取消或异常中断时从本地 `agy` SQLite 记录补算回合用量增量。
- **优化本地压缩摘要**：扩展 `buildLocalCompactionSummary` 默认预算至 24,000 字符并保留先前的 `compaction` 检查点内容（自动去重模板头），防止高频自动压缩丢弃早期上下文。

---

### What's Changed

- **Non-Inclusive Cache Token Accounting Fix**: Fixes token usage conversion between `inputTokens` and `cachedReadTokens`.
- **Interrupted-Turn SQLite Usage Backfill**: Adds `src/agy-usage-db.ts` to reconcile per-turn token usage deltas from local `agy` SQLite records when a turn is cancelled or interrupted mid-flight.
- **Improved Local Compaction Checkpoints**: Raises `buildLocalCompactionSummary` default budget to 24,000 characters and preserves prior `compaction` parts (deduplicating boilerplate headers) so repeated auto-compactions do not drop earlier context needed for handoffs.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.7...v0.4.8

## v0.4.7 - 2026-12-02

### 更新内容

- **OpenCode v2 生命周期事件对齐**
  - `session.revert.committed`：回退提交后通过 `softResetForHandoff`（保活 `agy` 进程）重置旧 `acpSessionId` 并清存储，下轮按回退后历史纯文本衔接（冷会话同样清理过期存储）。
  - `session.moved`：迁入 Worktree / 切换工作目录时更新 `cwd` 并重建 `agy acp` 进程、重算 `extraDirs` 与 MCP 去重，下轮纯文本衔接历史；同目录变更静默忽略。
  - `experimental.idle` & `session.archived`：对无后台任务的子会话（含 `parentID`）及已归档会话通过 `parkSessionProc` 释放闲置 `agy` 进程与租约（经 `resetLock` 串行保护），同时保留持久化 `acpSessionId` 以支持无缝 `session/resume`。
- **辅助生成请求全量隔离**
  - 注册 `ctx.session.hook("generate")` 过滤 notice 并做历史 sanitize（不覆写主会话 `contextSnapshot`）。
  - 所有非 `primary` 辅助请求（`generate`、回退 `title`/`compaction`）及无 `sessionID` 请求走独立临时 `agy` 会话（`mcpServers: []`、`dangerouslySkipPermissions: false`），互不干扰活跃主回合，支持启动期取消与 429/403 快速失败，并在完成后立即回收进程。
  - `title` hook 补齐纯图片/附件首轮兜底标题。
- **`oc` 中转工具图片回传 & 防误判 `steer`**
  - 扩展 `oc` MCP relay 支持标准 `{ type: "image", data, mimeType }` 返回块，自动归并 OpenCode 剥离出的合成工具媒体消息并精确保持多调用顺序。
  - 修正 `hasTrailingUserMessageAfterToolResults` 跳过合成工具媒体载体，避免工具返回图片时误触发 `steer` 取消。

---

### What's Changed

- **OpenCode v2 Lifecycle Event Alignment**
  - `session.revert.committed`: Resets the stale `acpSessionId` and clears stored state via `softResetForHandoff` (keeping the `agy` process alive) after revert commits so the next turn hands off with reverted plain-text history (cold sessions also clear stale storage).
  - `session.moved`: Updates `cwd`, respawns `agy acp`, and recomputes `extraDirs` and MCP deduplication when moving into a worktree or switching directories, handing off history cleanly on the next turn; no-op same-directory events are silently ignored.
  - `experimental.idle` & `session.archived`: Releases idle `agy` processes and leases via `parkSessionProc` (serialized with `resetLock`) for child sessions without background tasks (`parentID`) and archived sessions, while preserving persisted `acpSessionId` for seamless `session/resume`.
- **Full Isolation for Auxiliary Generation Requests**
  - Registers `ctx.session.hook("generate")` to filter internal notices and sanitize history without overwriting the main session's `contextSnapshot`.
  - Routes all non-`primary` auxiliary requests (`generate`, fallback `title`/`compaction`) and `sessionID`-less requests through isolated ephemeral `agy` sessions (`mcpServers: []`, `dangerouslySkipPermissions: false`) so they never interfere with active main turns, supporting startup cancellation, fast-fail on 429/403, and immediate process cleanup upon completion.
  - Adds fallback first-turn title generation in the `title` hook for image/attachment-only prompts.
- **`oc` Relay Image Return & Steer False-Positive Fix**
  - Extends the `oc` MCP relay to return standard `{ type: "image", data, mimeType }` content blocks, automatically folding OpenCode's extracted synthetic tool media messages while preserving multi-call ordering.
  - Updates `hasTrailingUserMessageAfterToolResults` to skip synthetic tool media carriers so image-returning tools do not falsely trigger `steer` cancellation.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.6...v0.4.7

## v0.4.6 - 2026-12-02

### 更新内容

- **对齐宿主 `api/*` 会话指令（`894ccd1`）**：在 **+ Code Mode** 下提取客户端附加的 `api/*` 会话指令（如 OpenChamber Lead 模式、`lead-brief`、UI `guidance`、`checkout`、`memory`、`response-style`、`t3-code` 等），在 `session/new` 和 `session/resume` 时与去重后的 `core/codemode` 目录一并通过 `_meta.antigravity.systemPrompt.append` 传入。预热的 0 轮会话会在第 1 轮前就地刷新；会话中途触发 `session.instructions.updated` 变更时，通过 `session.instructions.entry.list` 增量传递精简差异，无需重建活跃 ACP 会话。Pure ACP 以及不支持 `systemPrompt.append` 的旧版 `agy` 仍保持严格零注入。
- **保留所有连续尾部 `role: "user"` 消息（`894ccd1`）**：修复 `buildThinAcpPromptBlocks` 和 `buildTextOnlyHandoffPromptBlocks`，按顺序完整转发自上一轮 `assistant`/`tool` 之后的所有连续 `user` 消息（例如 OpenChamber 多条引用回复合成消息、激活的 skills、shell 输出与附件），不再静默丢弃前序消息。

---

### What's Changed

- **Host `api/*` Session Instruction Alignment (`894ccd1`):** In **+ Code Mode**, extracts client-attached `api/*` session instructions (such as OpenChamber Lead mode, `lead-brief`, UI `guidance`, `checkout`, `memory`, `response-style`, and `t3-code`) and forwards them alongside the deduplicated `core/codemode` catalog via `_meta.antigravity.systemPrompt.append` on `session/new` and `session/resume`. Pre-warmed 0-turn sessions refresh in-place before Turn 1, while mid-session `session.instructions.updated` mutations deliver concise incremental deltas via `session.instructions.entry.list` without tearing down the active ACP session. Pure ACP and legacy `agy` binaries without `systemPrompt.append` stay strictly zero-injection.
- **Preserve All Consecutive Trailing `role: "user"` Messages (`894ccd1`):** Fixes `buildThinAcpPromptBlocks` and `buildTextOnlyHandoffPromptBlocks` to forward every contiguous trailing `user` message since the last `assistant`/`tool` turn in order (such as multiple OpenChamber quote-reply synthetic messages, activated skills, shell outputs, and attachments), instead of silently dropping all but the final message.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.5...v0.4.6

## v0.4.5 - 2026-12-01

### 更新内容

- **修复多行 Code Mode 工具目录解析（`c1e2f56`）**：修复 `filterCodeModeCatalog` 以正确追踪 OpenCode 输出的多行 TypeScript 工具签名中的定界符与块注释（包括位于第 0 列的闭合行，如 `}): Promise<unknown>` / `}>`），避免去重后的 MCP 命名空间残留闭合片段，并干净剥离多行 `opencode.session_move` 块而不残留参数或返回类型行。
- **401 OAuth 远程 MCP 首轮即时自愈（`c1e2f56`）**：在 `session/new` 和 `session/resume` 调用前精确捕获 `appliedSignature`（修复此前将 401 后的签名误写到 401 前会话的 bug）。当直连 HTTP MCP 代理（如 Figma）在全新 `session/new` 阶段触发 `401` 时，桥接层立即关闭该 0 轮会话并在同一 `agy acp` 进程上重建一次，使第 1 轮即可立刻获得恢复后的 Code Mode 目录与 `oc` 中转工具。

---

### What's Changed

- **Multi-Line Code Mode Catalog Parsing (`c1e2f56`):** Fixes `filterCodeModeCatalog` to track TypeScript delimiters and block comments across multi-line tool signatures emitted by OpenCode (including column-0 closing lines like `}): Promise<unknown>` / `}>`), preventing leaked closing fragments from deduplicated MCP namespaces and stripping multi-line `opencode.session_move` blocks cleanly without dangling parameter or return-type lines.
- **Immediate Turn-1 Self-Healing for 401 OAuth Remote MCPs (`c1e2f56`):** Captures the exact pre-call `appliedSignature` before `session/new` and `session/resume` (fixing a bug where post-401 signatures were stamped onto pre-401 sessions). When a direct HTTP MCP proxy (such as Figma) trips `401` during a fresh `session/new`, the bridge immediately closes the 0-turn session and recreates it once on the same `agy acp` process so Turn 1 receives the restored Code Mode catalog and `oc` relay tools right away.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.4...v0.4.5

## v0.4.4 - 2026-12-01

### 更新内容

- **跨进程会话咨询锁（`e647970`）**：围绕 `session/resume` 新增按 `acpSessionId` 隔离的咨询租约/锁（`src/acp-session-lease.ts`），防止多个 `opencode serve` 进程同时驱动同一个 Antigravity 会话导致 Cortex 轨迹损坏。发生实时冲突时，后启动的进程自动隔离为全新的 `session/new` 并以纯文本衔接历史。
- **瞬时 404 自动续跑与轨迹失步自愈（`1fcbfe3`）**：遇到上游瞬时 `NOT_FOUND (code 404): Requested entity was not found` 错误时支持最多 1 次自动续跑（`"Continue."`）；遇到上游报错 `agent executor error: expected (pending) tool step at index ...` 时在下一轮自动触发 `softResetForHandoff` 自愈。
- **更准确的工具中断原因提示（`1fcbfe3`）**：针对插件重载（`"Tool call interrupted by plugin reload."`）以及上游 API/额度中断输出具体原因，不再一律显示误导性的 `"ACP did not report a final status for this tool call."`。

---

### What's Changed

- **Cross-Process Advisory Session Lease (`e647970`)**: Adds a per-`acpSessionId` advisory lease/lock (`src/acp-session-lease.ts`) around `session/resume` to prevent dual `opencode serve` daemons from co-driving the same Antigravity session and corrupting its Cortex trajectory. On live conflict, the secondary process automatically isolates into a fresh `session/new` with plain-text handoff.
- **Transient 404 Auto-Continuation & Desynced Trajectory Self-Healing (`1fcbfe3`)**: Adds bounded 1x automatic continuation (`"Continue."`) on transient upstream `NOT_FOUND (code 404): Requested entity was not found` errors, plus automatic next-turn `softResetForHandoff` self-healing when upstream reports `agent executor error: expected (pending) tool step at index ...`.
- **Contextual Tool Interruption Reasons (`1fcbfe3`)**: Surfaces accurate tool interruption reasons for plugin reload (`"Tool call interrupted by plugin reload."`) and upstream API/quota halts instead of the misleading generic `"ACP did not report a final status for this tool call."`.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.3...v0.4.4

## v0.4.3 - 2026-12-01

### 更新内容

- **修复 `/agy-*` 斜杠命令可见性与跨客户端 `/agy-reset` / `/agy-reload`（`49002aa`）**：补充非空的合成 `description` 字段，使 `/agy-*` 命令在 OpenCode TUI 和 OpenChamber 中正常可见；在各 hook 中过滤内部 `antigravity-acp-notice` 消息以免进入 LLM 上下文；跨客户端统一注册 `/agy-reset` 和 `/agy-reload`。
- **动态去重 `core/codemode` 目录与 `alwaysLoad`（`d598c28`）**：通过 `_meta.antigravity.systemPrompt.append` 动态提取并去重 OpenCode 的 `core/codemode` 目录（保留除 `session.move` 外的 `opencode` 会话/worktree 工具，以及返回 `401` 的 `authRequired` 远程 MCP 如 `figma`），并为 `execute` 和 `subagent` 标记 `antigravity/alwaysLoad: true`。
- **被动等待工具期间即时响应 Steer 唤醒（`f6147f8`）**：将原生被动等待工具（`acp_schedule`、`acp_swarm_wait`）排除出 steer 延迟阻塞与 MCP 工具刷新等待，使用户首次 steer 即可立即唤醒休眠中的定时回合。

---

### What's Changed

- **Fix `/agy-*` Slash Commands Visibility & Cross-Client `/agy-reset` / `/agy-reload`** (`49002aa`): Populates non-empty synthetic `description` fields so `/agy-*` commands appear in OpenCode TUI and OpenChamber, strips internal `antigravity-acp-notice` messages from LLM context across hooks, and registers `/agy-reset` and `/agy-reload` consistently across clients.
- **Dynamic Deduplicated `core/codemode` Catalog & `alwaysLoad`** (`d598c28`): Dynamically extracts and deduplicates OpenCode's `core/codemode` catalog via `_meta.antigravity.systemPrompt.append` (preserving `opencode` session/worktree tools minus `session.move`, and retaining `401` `authRequired` remote MCPs such as `figma`), and marks `execute` and `subagent` with `antigravity/alwaysLoad: true`.
- **Immediate Steer Wakeup During Passive Wait Tools** (`f6147f8`): Excludes passive wait native tools (`acp_schedule`, `acp_swarm_wait`) from blocking steer deferral and MCP tool flushing so the first user steer wakes sleeping timer turns immediately.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.2...v0.4.3

## v0.4.2 - 2026-12-01

### 更新内容

- **可配置模型上下文与输出上限（`d48aca3`）**：支持通过 `opencode.json`（`contextLimit`、`contextLimits`、`outputLimit`、`outputLimits` 及 `model*` 别名）或环境变量（`ANTIGRAVITY_ACP_CONTEXT_LIMIT`、`ANTIGRAVITY_ACP_CONTEXT_LIMITS`、`ANTIGRAVITY_ACP_OUTPUT_LIMIT`、`ANTIGRAVITY_ACP_OUTPUT_LIMITS`）设置全局或按模型/通配符的上下文与输出 token 上限，支持数值或简写字符串（`"200k"`、`"1m"`、`"128_000"`），优先级为：精确模型 ID > 最具体 `*` 通配符 > 全局上限 > 内置默认值（`1048576` / `65536`）。
- **401 需 OAuth 认证的远程 MCP 检测与 `oc` 中转保留（`24ce323`）**：检测被代理远程 HTTP MCP 服务返回的上游 `401` 响应（存在 `WWW-Authenticate` 或未配置静态 `Authorization` 请求头时），在 Desktop `ACP` 面板中展示 `auth required` 标识并在 `/agy-mcp` 中给出清晰警告，同时在 OpenCode 已认证的 `oc` Code Mode 中转中保留这些服务，避免两边同时丢弃。
- **OpenCode/OpenChamber Code Mode 与会话历史发现引导（`83672b4`）**：增强 `oc` 中转 `initialize` 指令及 `execute`/`search` 工具描述，引导 `agy` 通过 `search`/`execute` 或 `opencode session list` / `opencode session export <id>` 发现隐藏的 `codemode: true` MCP、OpenChamber 宿主工具（`session.list`/`session.messages`、memory、knowledge、web、notify）及跨会话历史，而非误用 Antigravity 内置的 `conversations` skill。

---

### What's Changed

- **Configurable Model Context & Output Limits (`d48aca3`):** Set global or per-model/wildcard context and output token limits via `opencode.json` (`contextLimit`, `contextLimits`, `outputLimit`, `outputLimits` and `model*` aliases) or environment variables (`ANTIGRAVITY_ACP_CONTEXT_LIMIT`, `ANTIGRAVITY_ACP_CONTEXT_LIMITS`, `ANTIGRAVITY_ACP_OUTPUT_LIMIT`, `ANTIGRAVITY_ACP_OUTPUT_LIMITS`), supporting numbers or shorthand strings (`"200k"`, `"1m"`, `"128_000"`) with precedence: exact model ID > most-specific `*` wildcard > global limit > built-in defaults (`1048576` / `65536`).
- **401 OAuth-Required Remote MCP Detection & `oc` Relay Retention (`24ce323`):** Detects upstream `401` responses from proxied remote HTTP MCP servers (when `WWW-Authenticate` is present or no static `Authorization` header is configured), surfaces an `auth required` badge in the Desktop `ACP` popover and a clear warning in `/agy-mcp`, and retains those servers in OpenCode's authenticated `oc` Code Mode relay so they are not dropped on both sides.
- **OpenCode/OpenChamber Code Mode & Session History Discovery Guidance (`83672b4`):** Enriches `oc` relay `initialize` instructions and `execute`/`search` tool descriptions so `agy` discovers hidden `codemode: true` MCPs, OpenChamber host tools (`session.list`/`session.messages`, memory, knowledge, web, notify), and cross-session OpenCode/OpenChamber history via `search`/`execute` or `opencode session list` / `opencode session export <id>` instead of Antigravity's built-in `conversations` skill.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.1...v0.4.2

## v0.4.1 - 2026-12-01

### 更新内容

- **兼容 Gemini 的 MCP Schema 清理器**：自动剥离 `oc` 中转工具与直连远程 HTTP MCP `tools/list` 响应中的非法空 `enum` 数组（及嵌套 schema 字段），解决 Gemini 模型拒绝 MCP 工具声明的问题。
- **带认证的本地回环 HTTP MCP 代理**：将附加的远程 HTTP MCP 服务路由至插件的认证本地回环代理，对 `tools/list` 的 JSON 与 SSE 响应进行清理，同时透明流式透传非 `tools/list` 流量、保留上游请求头与会话状态，并在会话/插件销毁时清理代理路由。

---

### What's Fixed

- **Gemini-Compatible MCP Schema Sanitizer**: Automatically strips invalid empty `enum` arrays (and nested schema fields) from `oc` relay tools and direct remote HTTP MCP `tools/list` responses so Gemini models no longer reject MCP tool declarations.
- **Authenticated Loopback HTTP MCP Proxy**: Routes attached remote HTTP MCP servers through the plugin's authenticated local loopback proxy, sanitizing `tools/list` JSON and SSE responses while transparently streaming non-`tools/list` traffic, preserving upstream headers/session state, and cleaning up proxy routes on session/plugin disposal.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.4.0...v0.4.1

## v0.4.0 - 2026-12-01

### 更新内容

- **Antigravity 额度展示**：新增 `/agy-usage` 斜杠命令、`getUsage` RPC 及 Desktop GUI 额度面板，展示订阅等级、各模型额度条、低额度预警与重置倒计时。
- **MCP 发现与去重**：新增 `agy` MCP 配置发现（支持继承 `plugins.json` 的 `include_only` / `exclude`）与透传模式（`off` / `manual` / `dedup` / `all`），防止直连与 OpenCode MCP 重复注入，并在 Code Mode 中过滤重复的 `<server>_*` 工具。
- **OpenCode Steer 支持（默认开启）**：新增回合中段 steer 支持，修复 Code Mode 尾部 steer 丢失问题，并在工具派发期间安全延迟 steer。
- **Pure ACP 宿主自定义工具中转与扩展原生遮蔽**：在 Pure ACP 和 Code Mode 中转宿主/OpenChamber 自定义工具，同时过滤扩展后的原生遮蔽工具。
- **稳定性与文档**：优化空退出码额度错误分类、隔离 `debug-tools-log` 测试状态并精简 `README.md`。

---

### What's Changed

- **Antigravity Quota Display**: Added `/agy-usage` slash command, `getUsage` RPC, and Desktop GUI quota popover showing plan tier, per-model quota bars, low-quota warnings, and reset countdowns.
- **MCP Discovery & Deduplication**: Added `agy` MCP config discovery (including `plugins.json` `include_only` / `exclude` inheritance) and passthrough modes (`off` / `manual` / `dedup` / `all`), preventing direct + OpenCode MCP double-injection and filtering duplicate `<server>_*` tools in Code Mode.
- **OpenCode Steer Support (Default-On)**: Added mid-turn steer support, fixing Code Mode trailing steer drops and safely deferring steer while tools are dispatched.
- **Pure ACP Host Custom Tool Relay & Expanded Native Shadowing**: Relays host/OpenChamber custom tools in Pure ACP and Code Mode while filtering expanded native-shadowed tools.
- **Reliability & Docs**: Improved null-exit quota error classification, isolated debug-tools-log test state, and streamlined `README.md`.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.3.1...v0.4.0
