# Changelog / 更新日志

All notable changes to `opencode-antigravity-plugin` are documented in this file in both Chinese and English.
The `.github/workflows/publish.yml` workflow automatically extracts the matching `## vX.Y.Z` section from this file when a `v*` tag is pushed and publishes it as the GitHub Release notes.

---

## v0.9.3 - 2027-01-02

### 更新内容

- **移除 `post_message` 的跨回合 `/swarm` worker 猜测（`agy 1.6.5+`）**：`agy 1.6.5` 允许 `post_message` 含未加引号的 `@mention` 占位符及未知 `@handle`（仅告警不报错）。插件不再从 `post_message` 正文猜测并登记跨回合 worker，避免未知 `@handle` 产生无法被 `kill` 清除的幽灵记录、导致整个会话永久退化为慢速原生 `steer`；`post_message` 仍保留当轮异步任务保护，跨回合 worker 状态仅由显式 `swarm`（`add` / `kill`）维护。
- **扩展确定性上游错误的非重试护栏，并保留 `error.data` 诊断详情（`agy 1.6.6`–`1.6.7`）**：对内容安全过滤拦截（`The response was blocked by content safety filters.`）、地区不支持（`This feature is not available in your location.`）、账号/套餐/许可证/组织级模型不可用（支持带点号的模型 ID）以及确定性 TLS 证书校验错误，直接标记为不可重试以阻断 OpenCode 外层重试循环，同时不误触发 60 秒额度池或全局熔断冷却；当 ACP JSON-RPC `error.data` 携带附加原因时，自动去重拼入错误消息。
- **按会话能力协商 `additionalDirectories` 动态挂载 worktree**：当 `agy` 在 `initialize` 中声明 `sessionCapabilities.additionalDirectories` 时，`session/new`、`session/resume`、`session/fork` 及首轮工具刷新（`refreshAcpSession`）均随会话请求传递额外工作目录，并允许在 `warmSpare` 预热进程额外目录只增不减时直接复用进程；旧版 `agy` 自动回退至启动参数 `--add-dir`。
- **清洗审批弹窗展示字符，防范控制字符与双向文本欺骗（`agy 1.6.7`）**：对审批展示字段（`metadata.title`、`metadata.tool` 与 `autoReview` 展示摘要字段）使用线性时间正则剥离 7-bit/8-bit ANSI/OSC/CSI/DCS 转义序列、控制字符、行段分隔符及非 ZWJ 不可见格式字符（如 RLO/LRO 双向覆盖符），同时保持权限规则匹配所用的原始 `resources`、`action` 与 `rawInput` 不变，避免字符清洗造成权限绕过。
- **MCP 裸 `agy-node` 去重与原生工具卡细节修正（`agy 1.6.5+`）**：`dedup` 模式将裸 `agy-node` 命令（含 Windows 可执行后缀，不含显式路径）归一为 `node` 参与 `mcp-remote` 与 stdio 命令去重；修正 `read_file` 工具卡闭区间 `[StartLine, EndLine]` 的 `limit` 行数换算（`EndLine - StartLine + 1`），并将中英文文档基线同步至 `agy 1.6.7`。

### What's Changed

- **Stop guessing cross-turn `/swarm` workers from `post_message` (`agy 1.6.5+`).** `agy 1.6.5` allows unquoted `@mention` placeholders and unknown `@handles` in `post_message` with a warning instead of failing. The plugin no longer infers cross-turn workers from `post_message` bodies—preventing unknown handles from creating immortal phantom workers that permanently lock a session into slow native `steer`—while keeping per-turn async protection for `post_message` and tracking cross-turn workers strictly from explicit `swarm` (`add` / `kill`) calls.
- **Expand non-retryable upstream error guards and preserve `error.data` details (`agy 1.6.6`–`1.6.7`).** Content-safety filter blocks (`The response was blocked by content safety filters.`), unsupported-location errors (`This feature is not available in your location.`), account/plan/license/organization model unavailability (including dotted model IDs), and deterministic TLS certificate verification errors are now marked non-retryable so OpenCode stops immediately without tripping 60-second quota-pool or global circuit-breaker cooldowns. Deduplicated `error.data` details on ACP JSON-RPC errors are also appended to the surfaced error message.
- **Negotiate per-session `additionalDirectories` for worktrees.** When `agy` advertises `sessionCapabilities.additionalDirectories` during `initialize`, `session/new`, `session/resume`, `session/fork`, and zero-turn tool refreshes (`refreshAcpSession`) pass extra worktree directories per session, allowing `warmSpare` reuse when extra directories stay equal or grow (never shrink) while preserving `--add-dir` fallback for older `agy` versions.
- **Sanitize approval display text against control and BiDi spoofing (`agy 1.6.7`).** Linear-time sanitization strips 7-bit/8-bit ANSI/OSC/CSI/DCS escape sequences, control characters, line/paragraph separators, and non-ZWJ invisible format characters (such as RLO/LRO BiDi overrides) from approval display fields (`metadata.title`, `metadata.tool`, and `autoReview` display/summary fields) while leaving raw permission-matching `resources`, `action`, and `rawInput` untouched to prevent TOCTOU bypasses.
- **Deduplicate bare `agy-node` MCP launchers and fix `read_file` line-range count (`agy 1.6.5+`).** `dedup` mode now normalizes bare `agy-node` commands (including Windows executable suffixes, leaving explicit paths intact) to `node` across `mcp-remote` and stdio matching; `read_file` tool cards now compute `limit` inclusively (`EndLine - StartLine + 1`) for `[StartLine, EndLine]`; and English/Chinese docs are aligned with `agy 1.6.7`.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.9.2...v0.9.3

## v0.9.2 - 2026-12-28

### 更新内容

- **按需切换原生 `steer`，恢复普通回合快速纠偏**：普通单 Agent 回合不再默认走会等完整轮思考写完的原生 `session/prompt`，改为快速 `session/cancel` 并在同一会话续接，保留已完成的前序步骤且大幅降低等待延迟。
- **动态保护原生异步任务与跨回合 `/swarm` 协作**：当回合内存在后台 `bash`、`schedule`、`swarm_wait` 等持续运行工具，或启动了 `invoke_subagent`、`send_message`、`run_workflow`、`post_message`、写类 `swarm` 等原生派生任务时，在 `agy 1.5.0+` 上自动切为原生 `session/prompt` 补发（旧版兼容回退）；同时按 ACP 会话追踪活跃 `/swarm` worker，跨回合持续保护直至全部 `kill` 或会话中断/重置/429 限流清除。持续运行工具在终态结束后自动切回快速取消。
- **消除中转 MCP 工具与尾随消息的竞态**：当 OpenCode 中转工具（如 `openchamber_render` 交互卡片被聊天回复取消或 `execute` 返回）携带尾随用户消息一起返回时，插件先预发后续 `session/prompt` 并等待前序请求确认（上限 150ms），再放行中转 HTTP 响应，避免 `agy` 在空档多跑一轮无效生成；同时排除 `ask_question` 提问交互、保留 hook 过滤结果、确保交接状态落盘顺序，并在中转边界保护未完成的后台命令、兄弟 MCP 调用与前台工具。

### What's Changed

- **Use native `steer` on demand so plain turns cancel immediately.** Plain single-agent turns now use fast `session/cancel` with same-session continuation instead of waiting for an in-flight generation step to finish, preserving completed prior steps while responding much faster.
- **Dynamically protect native async work and cross-turn `/swarm` workers.** When a turn has running background `bash`, `schedule`, or `swarm_wait` calls, or launches native async tasks (`invoke_subagent`, `send_message`, `run_workflow`, `post_message`, or mutating `swarm` actions), `agy 1.5.0+` automatically switches to native `session/prompt` (with legacy fallback on older versions). Active `/swarm` workers are also tracked per ACP session across turns until killed or cleared on interrupt, reset, process exit, or 429 quota cancellation. Once continuous background tools complete, steering automatically returns to fast cancel.
- **Eliminate the relayed MCP tool and trailing follow-up race.** When a relayed OpenCode tool (such as an `openchamber_render` card cancelled by a chat reply or an `execute` call) returns together with a trailing user message, the plugin pre-dispatches the follow-up `session/prompt` and waits for the prior RPC acknowledgement (capped at 150ms) before releasing the HTTP MCP response, avoiding an extra wasted generation step. Interactive `ask_question` prompts remain excluded, hook-filtered results and handoff persistence ordering are preserved, and detached background commands, sibling MCP calls, and foreground tools remain protected at relay boundaries.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.9.1...v0.9.2

## v0.9.1 - 2026-12-27

### 更新内容

- **修复新会话交接时丢失长摘要的问题**：原先的 16,000 字符历史上限改为动态预算。插件先为新消息和前置说明预留空间，再用 180,000 字节 UTF-8 文本预算中的剩余空间传递历史。空间不足时，分别保留摘要、用户要求及引用、助手回复和其他上下文，维持原有顺序。
- **复用延迟生成的原生摘要**：若 OpenCode 在回合中采用本地摘要，插件会在后续交接或压缩时核对原生记录与回合边界。确认匹配后可直接使用 `agy` 摘要，保留后续消息，避免重复压缩。内容被改写或无法确认归属时，沿用当前可见历史。
- **防止超长输入静默截断**：实测 `agy 1.6.4` 在组装模型请求时会截断超过 191,985 字节的正文。若移除历史后仍超出该值，插件会在发送前提示缩短后补发。二进制附件不计入文本大小。
- **改进压缩确认和诊断**：原生压缩记录可读时，插件会确认新窗口已生效，再清除旧用量。运行 `/agy-usage context` 可在本地查看压缩状态、摘要来源、交接裁剪量及最近的输入大小，不显示消息正文，也不调用模型。

### What's Changed

- **Keep long summaries when starting a fresh session.** The previous 16,000-character history limit is now dynamic. The plugin reserves space for new messages and instructions, then uses the rest of a 180,000-byte UTF-8 text budget for history. When space is tight, it shares the budget across summaries, user requests and quotes, replies, and other context while preserving message order.
- **Reuse deferred native summaries.** After OpenCode adopts a local summary mid-turn, a later handoff or compaction can use the `agy` summary once the native checkpoint and turn boundaries match. This preserves newer messages and avoids redundant compaction. Edited or unverifiable history stays as supplied.
- **Prevent silent truncation of oversized input.** In tests, `agy 1.6.4` cut the text after 191,985 bytes while preparing the model request. If removing history still leaves too much text, the plugin asks you to shorten and resend the input before dispatch. Binary attachments are excluded from the text size.
- **Improve compaction checks and diagnostics.** When native checkpoint records are readable, the plugin verifies that the window advanced before clearing prior usage. Run `/agy-usage context` to inspect compaction state, summary source, history trimming and last input size locally, without displaying message text or calling a model.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.9.0...v0.9.1

## v0.9.0 - 2026-12-26

### 更新内容

- **中途补充消息时保留正在执行的任务**：在 `agy 1.5.0+` 上，`steer` 默认通过同一会话的原生 `session/prompt` 发送。连续补充消息也不会打断思考、后台命令、`/swarm` 协作或原生子任务。需要中断时，仍可使用「停止」或 Esc。旧版和版本未知的 `agy` 保留兼容行为。
- **改进补发时机和消息顺序**：插件会等前台工具、审批和提问完成，先交还工具结果。命令转入后台后即可补发。切换模型或思考档位时，插件会等当前请求结束，再按顺序发送保留下来的消息，避免漏发或重发已被过滤的内容。
- **修复请求交接与用量统计**：补发被拒时，插件会保留原请求的输出并提示重发。停止后，新回合与延迟压缩会等待旧请求收尾。修复了并发请求乱序返回、SQLite 延迟写入和流式通知重叠时的用量漏报与重复上报。

### What's Changed

- **Keep work running during mid-turn follow-ups.** On `agy 1.5.0+`, `steer` now uses native `session/prompt` in the same session by default. Repeated follow-ups preserve ongoing reasoning, background commands, `/swarm` workers and native subagents. Use Stop or Esc to interrupt a turn. Older and unidentified `agy` versions retain their existing fallback behavior.
- **Improve follow-up timing and ordering.** The plugin waits for foreground tools, approvals and questions, returning tool results first. Follow-ups can proceed as soon as a command moves to the background. When you change models or thinking levels, the plugin waits for the current request to finish and sends the remaining messages in order, respecting host and plugin filters.
- **Fix request handoff and token reporting.** If a follow-up is rejected, the plugin preserves the original output and asks you to resend it. After Stop, new turns and deferred compaction wait for outstanding requests to settle. Fixed missing and duplicate token counts when replies arrive out of order, SQLite writes lag or streaming usage notifications overlap.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.8.3...v0.9.0

## v0.8.3 - 2026-12-24

### 更新内容

- **适配 `agy 1.6.4` 的 MCP 发现规则**：无效 HTTP 地址和越出插件目录的受限清单不会再导致 `dedup` 误隐藏 OpenCode 工具。显式禁用的服务仍保持禁用。直连地址失效后，活跃会话会在下一轮恢复对应的 Code Mode 工具目录。
- **改进 MCP 代理与诊断**：过滤无效、过大及由传输层管理的请求头，代理错误不再带出上游地址。中转和 HTTP 工具的 `required` 引用未声明字段时，插件会提示工具名，保留必填约束交给 `agy` 校验。
- **修复补发消息中断审批和提问的问题**：首次 `steer` 会等待审批结果。`ask_question` 先请求审批时，插件会按调用 ID 等待后续提问。并行中转工具仍可交还结果，撤回、主动停止和原生子任务保护继续生效。
- **验证**：使用 `agy 1.6.4` 验证同进程预热、重新挂载、HTTP 工具发现和原生命令列表；使用模拟 ACP 验证审批、提问、原生子任务与补发消息的顺序。

### What's Changed

- **Align MCP discovery with `agy 1.6.4`.** Invalid HTTP endpoints and out-of-bounds manifests in confined plugins no longer hide OpenCode tools in `dedup` mode. Explicit disables still apply. When a direct endpoint becomes invalid, the next turn restores its Code Mode namespace in the live session.
- **Improve MCP proxy handling and diagnostics.** Skip invalid, oversized and transport-managed request headers, and omit upstream URLs from proxy errors. For relayed and HTTP tools, warn when `required` references an undeclared property and preserve the constraints for `agy` to validate.
- **Keep approvals and questions open during steering.** The first `steer` waits for pending approvals and tracks a subsequent `ask_question` by call ID. Concurrent relay results can still return. Withdrawals, explicit Stop and native child-task protection continue to work.
- **Verification.** Tested same-process warm-up and remounting, HTTP tool discovery and command lists with `agy 1.6.4`. Used simulated ACP events to check the ordering of approvals, questions, native child tasks and follow-ups.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.8.2...v0.8.3

## v0.8.2 - 2026-12-24

### 更新内容

- **修复 `0.8.1` 中 `oc` 工具可能卡住三分钟的问题**：同一进程重建会话时，`agy` 会给换了地址的同名 MCP 服务自动加后缀，导致中转调用等待自身结束。插件现在为每次刷新分配未占用的服务名和新地址，按当前挂载名称与工具列表识别直接调用和 `call_mcp_tool`，保留权限检查。`eagerMcpServers` 仍可填写 `oc`。
- **修复后台摘要与前台压缩重叠时的误判**：如果 OpenCode 在后台读取上下文期间启动前台压缩，插件会根据消息 ID 和开始时间识别较早的后台请求，避免把不完整的本地摘要写入缓存。其他插件提供的摘要仍会保留，后台准备期间不会提前执行 `agy /compact`。
- **验证**：用 `agy 1.6.2` 复现服务重命名，在 `agy 1.6.3` 上验证了预热后的工具往返，并用 OpenCode `2.6.7` 和模拟 ACP 验证了缓存采纳、前台压缩与增量投递。

### What's Changed

- **Fix a three-minute `oc` tool stall introduced in `0.8.1`.** When a session reused a process and changed the MCP URL, `agy` could rename the relay, causing dispatch to wait on itself. Each refresh now gets an unused server name and a fresh URL. Both eager calls and `call_mcp_tool` match the mounted name and registered tools, preserving permission checks. Existing `eagerMcpServers` entries for `oc` still work.
- **Fix a race between background and foreground compaction.** When foreground compaction starts during a background context read, the plugin uses message IDs and start times to identify the earlier request and keep a partial local summary out of the cache. Summaries supplied by other plugins are preserved. Background preparation leaves the native `agy` context intact.
- **Verification.** Reproduced the server rename on `agy 1.6.2`, verified a relay round trip after warm-up on `agy 1.6.3`, and tested cache adoption, foreground compaction and incremental delivery with OpenCode `2.6.7` and a simulated ACP server.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.8.1...v0.8.2

## v0.8.1 - 2026-12-23

### 更新内容

- **修复 `oc` 中转工具在会话重建后沿用空缓存的问题**：`agy` 会在同一进程内按 MCP 地址缓存 `tools/list`，包括预热阶段获取的空列表。现在每次建立 ACP 会话都会为 `oc` 中转地址附加独立的启动标识，确保 `execute`、`subagent` 等 OpenCode 工具重新加载，同时普通续聊继续复用原有会话和地址。
- **在原生 `agy` 子任务运行期间发送补充消息时保留子任务**：已调用 `invoke_subagent` 或 `send_message` 的回合，在 `agy 1.5.0+` 上改用原生回合内 `session/prompt` 补发消息，不再发送会连带停止子任务的 `session/cancel`；连续补充和撤回也能正确交接。旧版、未知版本或需要切换模型时，补充消息等待当前请求正常结束后发送。用户主动停止仍会取消整个任务树，并确保前导说明只保存一次、重复的收件箱通知不会重复触发补发。
- **文档与验证**：更新中英文 `steer` 说明。新增回归测试覆盖空工具列表重建、原生子代理运行时的工具结果交接、连续补发与停止；使用本机 `agy 1.6.2` 验证了同进程重建后的工具重新加载及原生补发行为。全量 751 项测试、类型检查和构建通过。

### What's Changed

- **Fix stale empty `oc` relay tool caches after session recreation.** `agy` caches `tools/list` by MCP URL within a process, including an empty list fetched during warm-up. Each ACP launch now uses a distinct `oc` relay URL so OpenCode tools such as `execute` and `subagent` load reliably, while ordinary continuations keep the existing session and URL.
- **Preserve native `agy` subagent tasks when steering.** Turns that called `invoke_subagent` or `send_message` now send follow-ups through native in-turn `session/prompt` on `agy 1.5.0+` instead of `session/cancel`, which also stops child tasks. Repeated follow-ups and withdrawals hand off correctly. On older or unidentified versions, or when switching models, follow-ups wait for the current request to finish. Explicit Stop still cancels the task tree, and preamble delivery and inbox deduplication remain correct.
- **Documentation and verification.** Updated the English and Chinese `steer` documentation. Added regression coverage for empty tool-list recreation, relay hand-off while native children run, repeated follow-ups and explicit Stop. Verified tool reload after in-process recreation and native follow-up behavior against local `agy 1.6.2`. All 751 tests, typecheck and build pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.8.0...v0.8.1

## v0.8.0 - 2026-12-23

### 更新内容

- **修复压缩后漏发新消息的问题**：`src/prompt-input.ts` 在每次请求中按消息 ID 和顺序区分摘要、用户输入与工具结果，取代 XML 标签计数和按角色标签猜测输入的做法。摘要里的 `<summary>` 示例或工具输出里的 `[User]` 不再干扰投递。恢复原生会话时只发送增量；新建会话时，16,000 字符的上限只适用于交接的纯文本历史，新消息和受支持的附件另行保留。缺少必要的身份或附件数据时，插件会提示补发。
- **让 `agy` 在合适的时机压缩**：确认是前台压缩（含手动压缩）、会话空闲且历史一致时，优先使用原生 `/compact`，并保留其他插件已提供的摘要。后台预压缩不会打断请求。OpenCode 在回合中采纳摘要后，工具和请求继续执行，原生压缩推迟到会话空闲或下次请求前；若 `agy` 已自行压缩，则跳过重复操作。本地兜底摘要排除尚未投递的尾部输入，新会话接受历史交接后才保存映射。
- **按调用 ID 交还工具结果，保留排队输入的最终顺序**：并行工具分别接收各自的结果和附件。确认整批调用被过滤时，插件返回结果不可用的提示，避免重发原请求。排队通知以 SDK 最终顺序和本次请求覆盖的消息 ID 为准，尊重其他插件的编辑、删除与重排。同文消息身份不明时不会触发取消。启动期间可撤回 `steer` 或改回排队，异步检查上下文时仍能处理后续事件。
- **修复模型切换失败时的误投递和用量统计**：切换方式全部失败时，排队消息不会发往旧模型，已生效的模型缓存保持不变。403 触发全局熔断并明确提示消息未发送，429 只熔断目标模型所在的额度池。`beginPromptUsage()` 分开结算工具步骤的累计用量和新 RPC 的输入用量。旧会话的延迟回调也无法覆盖或删除新映射。
- **文档与验证**：在根目录 `AGENTS.md` 记录适配原则，同步更新中英文 README。使用 OpenCode 2.6.6 实际宿主和模拟 ACP 服务验证消息投递。此次重构连同测试和文档净减 2,268 行，其中生产代码净减 609 行。

### What's Changed

- **Fix missing messages after compaction.** `src/prompt-input.ts` uses per-request message IDs and ordering to distinguish summaries, new input and tool results. This replaces XML tag counting and role inference, so a literal `<summary>` in a summary or `[User]` in tool output no longer changes what gets sent. Resumed sessions receive only new input. For fresh sessions, the 16,000-character limit applies only to plain-text history; new messages and supported attachments stay outside that budget. The plugin asks you to resend input when required IDs or attachment data are missing.
- **Let `agy` compact when the session is ready.** Foreground compaction, including manual requests, prefers native `/compact` when the session is idle and its history matches OpenCode's. Summaries supplied by other plugins are preserved. Background preparation leaves active requests running. If OpenCode adopts a summary mid-turn, tools and the request continue; native compaction waits until the session is idle or just before the next request, and is skipped if `agy` already compacted. Local fallback summaries exclude unsent trailing input. The plugin saves a new session mapping only after the session accepts the handoff.
- **Route tool results by call ID and respect the final queue order.** Parallel calls receive their own results and attachments. If a filter removes an entire batch, the plugin reports unavailable results without replaying the original request. Queued notifications follow the final SDK order and the IDs covered by the request, including edits, deletions and reordering by other plugins. Identical text with ambiguous ownership cannot trigger cancellation. You can withdraw a startup `steer` or move it back to the queue, and asynchronous context checks keep later events flowing.
- **Prevent misdelivery when model selection fails and correct usage accounting.** If every switch attempt fails, queued input stays unsent and the cached active model stays unchanged. A 403 trips the global circuit breaker and tells you the message was not sent; a 429 affects only the target model's quota pool. `beginPromptUsage()` separates cumulative tool-step usage from the next RPC's input. Late callbacks from an old session cannot overwrite or remove a newer mapping.
- **Documentation and verification.** The root `AGENTS.md` records the integration principles, and both READMEs are updated. Message delivery was verified with OpenCode 2.6.6 connected to a simulated ACP server. The refactor, tests and documentation remove a net 2,268 lines, including 609 lines of production code.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.5...v0.8.0

## v0.7.5 - 2026-12-22

### 更新内容

- **根治 OpenCode 后台预压缩与回合中自动压缩降级兜底**：
  - 新增 `classifyCompactionInvocation()` 结合 `ctx.session.context` 与 `input.messages` 区分投机性后台预压缩（`background`）与真正的前台压缩（`foreground`）。当会话存在活跃 ACP 回合或 `foregroundTurnCount > 0` 且无外部插件已写入 `input.result` 时，后台预压缩通过 `Effect.interrupt` 干净中止而非返回本地兜底摘要，彻底避免向 OpenCode 预压缩缓存写入陈旧的 `Local checkpoint` 并在随后前台自动压缩时被直接采纳。
  - 当真正的前台自动压缩在 Code Mode 中继工具暂停边界触发时，校验全部前置不变量并持有 `compactingPromise` 串行门闩后，先补齐尚未回传的中继工具结果（保留无损内联图片与 `data:image/...;base64,...` 解码）、排空中继调用并取消暂停中的 prompt，再在同一会话上执行原生 `agy` `/compact`（而非降级本地兜底）；同步补齐 `stopReason === "cancelled"` 与 `interruptGeneration` 取消校验、并发 `doStream` / `handleInterrupt` 串行护栏，以及压缩后 `buildThinAcpPromptBlocks()` 尾部工具/合成媒体块防重放守卫。
- **适配 `agy 1.6.2` MCP 发现增强（JSONC/BOM、Agent Plugins 1.0/1.1 与工作区符号链接隔离）**：
  - `src/agy-mcp-discovery.ts` 新增 `parseJsonc()`，原生解析含 `//` / `/* */` 注释、尾逗号及 UTF-8 BOM 的 `mcp_config.json` 与插件配置。
  - 支持 Agent Plugins 1.0/1.1 的 `<plugin>/mcp.json`（含 `stdio` / `streamable-http` / `sse` 传输、`${PLUGIN_ROOT}` 展开与工作区边界约束）以及插件隔离的 `<plugin>/com.google.antigravity/mcp_config.json` overlay。
  - 新增 `isPathInsideRoot()`（兼容 Windows `\\?\` 与 `\\?\UNC\` 扩展路径前缀）与 symlink 感知缓存指纹，将工作区发现路径、插件及命令约束在规范仓库根内，同时保留仓库内合法符号链接与受信任全局插件正常工作；同步更新中英文 README 徽章至 `agy CLI 1.6.2`。
- **支持通用 MCP Form Elicitation 桥接与 `ask_question` 防劫持收紧**：
  - 收紧 `elicitationToQuestions()` 为整表严格匹配（拒绝含非 `qN`/`qN_other` 属性、前导零键如 `q01`、非字符串/选择型 `qN_other` 或 MCP 专属 schema 约束的表单），避免劫持通用 MCP 表单。
  - 新增 `elicitationToForm()` 并接入 `SessionBridgeManager.handleElicitation()`，将通用 MCP 表单（`string`、`number`、`integer`、`boolean`、`enum`/`oneOf`/`anyOf` 与多选 `array`）渲染为 OpenCode 原生会话表单，提供格式校验（`email`/`uri`/`date`/`date-time`）、Unicode 码点长度校验、ReDoS 正则静态防护与安全标题截断；在不支持原生表单的宿主或不受支持的 schema 上安全返回 `decline`。

### What's Changed

- **Eliminate local fallback compaction during OpenCode background precompute and mid-turn auto-compaction:**
  - Add `classifyCompactionInvocation()` using `ctx.session.context` and `input.messages` to distinguish speculative `background` precompute from real `foreground` compaction. When an active ACP turn or `foregroundTurnCount > 0` is in progress and no external plugin already populated `input.result`, background precompute exits cleanly via `Effect.interrupt` instead of returning a local fallback summary—preventing stale `Local checkpoint` entries from poisoning OpenCode's precompute cache and being adopted verbatim on subsequent foreground auto-compaction.
  - When foreground auto-compaction fires at a paused Code Mode relayed-tool boundary, validate pre-flight invariants under the `compactingPromise` barrier, deliver remaining tool results (preserving lossless inline images and decoding `data:image/...;base64,...` blocks), drain relayed calls, cancel and settle the paused prompt, and run native `agy` `/compact` directly on the live ACP session. Also harden `/compact` cancellation checks (`stopReason === "cancelled"` + `interruptGeneration`), serialize concurrent `doStream` / `handleInterrupt` paths, and guard `buildThinAcpPromptBlocks()` against replaying stale user turns or images when a post-compaction prompt ends with tool/synthetic-media tails.
- **Adopt `agy 1.6.2` MCP discovery enhancements (JSONC/BOM, Agent Plugins 1.0/1.1 & workspace symlink confinement):**
  - Add `parseJsonc()` in `src/agy-mcp-discovery.ts` to parse `mcp_config.json` and plugin discovery files with `//` / `/* */` comments, trailing commas, and UTF-8 BOM.
  - Support Agent Plugins 1.0/1.1 `<plugin>/mcp.json` manifests (`stdio`, `streamable-http`, `sse`, bounded `${PLUGIN_ROOT}` expansion) and per-plugin isolated `<plugin>/com.google.antigravity/mcp_config.json` overlays.
  - Add `isPathInsideRoot()` (handling Windows `\\?\` and `\\?\UNC\` prefixes) and symlink-aware cache fingerprinting to confine workspace configs, plugins, and plugin commands inside the canonical repository root while keeping in-workspace symlinks and trusted global plugins working. Sync English and Chinese README badges/docs to `agy CLI 1.6.2`.
- **Bridge general MCP Form Elicitations & tighten `ask_question` matching:**
  - Tighten `elicitationToQuestions()` to strict whole-form matching (rejecting mixed non-`qN` fields, leading-zero keys like `q01`, non-text/choice `qN_other`, and MCP-only keywords) so general MCP forms are never hijacked.
  - Add `elicitationToForm()` wired into `SessionBridgeManager.handleElicitation()` to render general MCP forms (`string`, `number`, `integer`, `boolean`, `enum`/`oneOf`/`anyOf`, and multi-select `array`) via OpenCode native session forms, with format validation (`email`/`uri`/`date`/`date-time`), Unicode code-point length checks, static ReDoS protection on untrusted `pattern` regexes, surrogate-safe title truncation, and safe `decline` fallback when unsupported or native forms are unavailable.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.4...v0.7.5

---

## v0.7.4 - 2026-12-22

### 更新内容

- **修复无可见输出时 `steer` 触发 OpenCode `EmptyResponse` 循环导致消息积压**：按每个 OpenCode step 精确追踪 `stepHasVisibleOutput`（与 OpenCode `hasVisibleOutput` 对齐，仅非空白 `text-delta` 或 `tool-input-start` / `tool-call` 计入可见输出，思考 `reasoning` 与纯空白文本不计入），并在 `executeSteerCancel()`、启动期 `startupSteers` 让步以及武装 `pendingSteerCancel` 期间提前结算的 `finalizeTurnStop()` 中，当当前 step 尚无可见输出时改用 `finishReason: { unified: "tool-calls", raw: "steered" }`（已有可见输出时维持 `"stop"`）；既能立即跳出 `SessionRunner.runStep` 触发 `SessionInbox.promote` 排空积压的 steer 消息，又不会在 UI 产生空泡或污染跨模型上下文。
- **收口延迟 `steer` 并发竞态与历史/分叉判定边界**：统一抽取 `hasBlockingToolsForSteer()`，补齐 `handleIncomingMcpCall()` 已中止 `AbortSignal` 提前返回、`onAbort` 与中继工具 Step 2 `deliverToolResults()` 后的延迟 steer 补触发；`hasUnseenNonAcpContextHistory()` 跳过无可见输出的 `rawFinish === "steered"` 步骤，避免遮蔽跨模型历史；收窄 `hasPriorHistoryBeforeTrailingUser()`，避免全新会话经 `startupSteers` 后首轮误走 handoff 而丢失 `forkCheckpoint`。

### What's Changed

- **Fix stalled `steer` messages caused by OpenCode `EmptyResponse` retries on zero-visible-output steps:** Track `stepHasVisibleOutput` per OpenCode step (matching OpenCode's `hasVisibleOutput`: non-whitespace `text-delta` or `tool-input-start` / `tool-call`, excluding reasoning-only and whitespace-only output) across `emitPart` and Step 2 `bufferedParts` replay. When steering a step before any visible output—in `executeSteerCancel()`, startup `startupSteers` yield, or `finalizeTurnStop()` settling while `pendingSteerCancel` is armed—close with `finishReason: { unified: "tool-calls", raw: "steered" }` (keeping `"stop"` whenever visible output was emitted) so OpenCode bypasses `EmptyResponse`, exits `runStep`, and immediately promotes queued steer messages without UI or cross-model context pollution.
- **Close deferred-steer race conditions and history/fork edge cases:** Deduplicate steer blocking checks into `hasBlockingToolsForSteer()`, short-circuit pre-aborted MCP signals, and re-trigger deferred steer after MCP `onAbort` and Step 2 `deliverToolResults()`. Skip zero-visible-output `rawFinish === "steered"` steps in `hasUnseenNonAcpContextHistory()` so they never mask prior non-ACP history, and refine `hasPriorHistoryBeforeTrailingUser()` so fresh sessions after `startupSteers` stay on the thin prompt and retain their initial `forkCheckpoint`.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.3...v0.7.4

---

## v0.7.3 - 2026-12-19

### 更新内容

- **同步 `agy 1.6.1` 兜底模型目录（新增 Gemini Helium）**：在 `FALLBACK_MODELS` 中新增 `gemini-helium`（默认 `gemini-helium-high`，支持 `low / medium / high / xhigh`），将 `gemini-pro-orchestrator` 显示名更新为 `Orchestrator (Carbon)`，并移除已下线的 `gemini-pro-orchestrator-argon`；同步更新中英文 README 至 `agy CLI 1.6.1`。
- **补齐第三方模型配额耗尽拦截（`agy >= 1.5.32`）**：在 `API_ERROR_ABORT_PATTERN` 中补充识别 `Third-party quota reached`（即使缺少结构化错误元数据或 `429` 状态码），首轮即停并阻断外层重试循环，且仅熔断当前第三方模型池（`claude-gpt`），不影响 Gemini（含 Gemini Helium）池继续使用。
- **跨目录 / worktree 迁移保留原生 ACP 会话（`agy >= 1.6.1`）**：在观测到 `agy >= 1.6.1` 时，`handleSessionMoved()` 销毁旧目录子进程但保留持久化的 `acpSessionId` 与上下文同步基线（冷会话同样保留存储），下一轮在新 `cwd` 启动子进程并通过 `session/resume` 直接续接原生上下文；若 `session/resume` 失败或在旧版 / 未知版本 `agy` 上，自动平滑回退到 `session/new` 与纯文本衔接。

### What's Changed

- **Sync fallback model catalog for `agy 1.6.1` (Gemini Helium):** Add `gemini-helium` (`gemini-helium-high` default with `low / medium / high / xhigh` variants) to `FALLBACK_MODELS`, rename `gemini-pro-orchestrator` to `Orchestrator (Carbon)`, drop retired `gemini-pro-orchestrator-argon`, and update the English/Chinese README badges and docs to `agy CLI 1.6.1`.
- **Catch third-party quota exhaustion (`agy >= 1.5.32`):** Extend `API_ERROR_ABORT_PATTERN` to match `Third-party quota reached` even when structured error metadata or HTTP `429` codes are absent—halting on attempt #1, preventing outer retries, and tripping cooldown only for the affected `claude-gpt` pool while keeping Gemini (including Gemini Helium) pools available.
- **Preserve native ACP sessions across directory/worktree moves (`agy >= 1.6.1`):** Track the observed `agy` version so `handleSessionMoved()` tears down the old-directory process while preserving the persisted `acpSessionId` and context-sync baselines (including for cold sessions) on `agy >= 1.6.1`, resuming directly in the new `cwd` via `session/resume` and automatically falling back to `session/new` + plain-text handoff on resume failure or older `agy` versions.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.2...v0.7.3

---

## v0.7.2 - 2026-12-17

### 更新内容

- **修复跨模型压缩交接与空闲/纯原生工具压缩采纳**：基于 `ctx.session.context` 识别非 ACP 模型压缩与历史分叉，避免从其它模型切回 ACP 时误用陈旧轨迹立刻触发自动压缩；细化 `handleCompactionEnded()` 对空闲即时刷新、停泊进程延迟执行与纯原生工具回合的处理，并在 `runNativeCompact()` 内补齐配额冷却拦截。
- **修复内部压缩后用量抑制粘滞与重复 `/compact`**：当 `agy` 回合内触发自身自动压缩（`step_type = 23`）且 checkpoint 相对既有基线真实步进后，即时解除 `suppressContextOverflowUsage` 并清除待执行的 `pendingNativeCompact`，恢复真实上下文占用上报并避免回合末重复压缩。
- **修复滞后 `session.inbox.enqueued` 自取消与 steer 取消用量竞态**：在事件订阅层按会话追踪已结算 `inboxID` 并在 `handleSteer()` 内核对 `session.context`，彻底消除空闲子会话刚收消息即被延迟 `enqueued` 事件自取消并误转 `idle` 的竞态；同时在合法 steer 取消后有界等待 500ms 以完整回收 `gen_metadata` 用量。
- **修复本地 MCP Relay `keepAliveTimeout` 断连**：调高 `McpRelayServer` 的 `keepAliveTimeout` / `headersTimeout` 并禁用 `requestTimeout`，同时为 `/mcp/:sessionID` JSON-RPC 响应返回 `Connection: close`（保留 `/proxy/` 长连接），消除 Go 客户端复用空闲 loopback 连接触发的 `connection reset by peer`。
- **目录顺序无关指纹、分叉基线与原生后台任务边界提示**：`codemode-catalog` 改为按码点排序的顺序无关规范化指纹，分叉与回退原生分叉保留源轨迹 `S0` 基线；在系统提示追加精简、宿主无关的 `CODE_MODE_NATIVE_BACKGROUND_TASK_GUIDANCE`，引导模型通过原生生命周期管理内部后台任务而非将内部任务 ID 传入外部宿主等待工具。
- **统一进程销毁路径与接入宿主 Effect 日志**：收敛 `disposeProcWithoutCancel()`，消除立即销毁路径下 `SIGTERM` 与冗余 `session/cancel` / `session/close` 的关闭期竞态；通过捕获宿主 Effect logger 上下文路由运行时警告，避免 `opencode serve --service` 下 `console.warn` 静默丢弃；同步完成 `session-bridge` 内部模块化拆分与冗余清理。

### What's Changed

- **Cross-model compaction handoff & idle/native-tool compaction adoption:** Detect non-ACP compactions and history divergence via `ctx.session.context` so switching back from another provider rotates cleanly instead of resuming a stale ACP trajectory into immediate auto-compaction. Refine `handleCompactionEnded()` across idle immediate refresh, parked-process deferral, and native-only tool turns, with quota-cooldown guarding in `runNativeCompact()`.
- **Clear sticky overflow suppression & redundant `/compact` after internal compaction:** When `agy` advances its internal auto-compaction checkpoint (`step_type = 23`) strictly beyond an existing baseline mid-turn, immediately clear `suppressContextOverflowUsage` and `pendingNativeCompact` so post-compaction input/cache usage reports accurately and avoids a duplicate end-of-turn `/compact`.
- **Fix stale `session.inbox.enqueued` self-steer race & steer-cancel usage settle:** Track bounded per-session settled `inboxID`s on `delivered`/`cancelled` events and verify `session.context` in `handleSteer()` so lagging `enqueued` events never self-cancel a freshly started turn into premature `idle`. Keep a bounded 500ms settle wait on legitimate steer cancels to capture canceled `gen_metadata` usage.
- **Eliminate local MCP relay `connection reset by peer`:** Raise `McpRelayServer` `keepAliveTimeout`/`headersTimeout`, disable `requestTimeout`, and send `Connection: close` on `/mcp/:sessionID` JSON-RPC responses (keeping `/proxy/` keep-alive intact) to prevent Go's HTTP client from reusing half-closed loopback sockets.
- **Order-invariant catalog fingerprints, fork baselines & native background-task guidance:** Canonicalize Code Mode catalog fingerprints independent of namespace order, preserve source `S0` baselines across native `session/fork` and revert forks, and append a concise, host-agnostic `CODE_MODE_NATIVE_BACKGROUND_TASK_GUIDANCE` note clarifying that Antigravity-managed background tasks follow Antigravity's native lifecycle rather than external host wait registries.
- **Clean proc disposal ordering, host Effect warning logging & internal modularization:** Unify immediate teardown in `disposeProcWithoutCancel()` to stop firing redundant `session/cancel`/`session/close` right before `SIGTERM`/`killImmediate` (while preserving live-process cancels), route plugin runtime warnings through the captured host Effect logger so they reach `opencode.log` under `serve --service`, and split `session-bridge` into cohesive internal modules.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.1...v0.7.2

---

## v0.7.1 - 2026-12-16

### 更新内容

- **彻底拦截 OpenCode 中途系统指令更新与防假 steer**：修复 `stripDisallowedAcpInstructionMessages()` 在 OpenCode 2.5+ 上因 `role: "system"` 消息缺少 `metadata` 而失效的问题，统一拦截所有 `role: "system"` 与 `metadata.notice === "instructions"` 消息，消除 `api/*` 双发、HTML 转义污染及外层指令越权泄漏；同时在 `hasTrailingUserMessageAfterToolResults()` 与 `isCompactionCheckpointOnlyPrompt()` 中忽略纯 `<system-update>` 块，杜绝工具调用中途收到系统通知时误触发 steer 取消。
- **实时同步 epoch 内 `core/codemode` 变更，消除压缩后幽灵命名空间**：新增 `applyCodeModeCatalogUpdates()`，在拦截 `role: "system"` 消息前先将其中的 Code Mode 命名空间增删与全量替换重放到 epoch 初始目录上，避免 `agy` 内部自动压缩（`step_type = 23`）后从过时初值复活已下线的 MCP 命名空间。
- **提升宿主 `api/*` 指令触达率与压缩后轻量提醒**：在 `systemPrompt.append` 中将宿主 `api/*` 上下文移至 `# Code Mode` 目录之前；更新纯文本 Handoff 头部明确标示为新建底层会话（未继承历史工具调用与上下文读取）；手动 `/compact` 或 `agy` 内部自动压缩后，对未变更的 `S0` `api/*` 键附带一次性、宿主无关的单行轻量提醒（持久化至 v2 sync 状态并支持 `entry.list` 瞬时失败重试），在不重复灌入全文的前提下提示模型按需刷新。
- **相邻文本块自动补齐空行分隔**：新增 `separateAdjacentTextBlocks()` 并在 `proc.prompt` 派发前统一生效，防止 `agy acp` 拼接多个相邻文本块时把增量通知、preamble 或连续用户消息粘连在同一行。
- **`session.revert` 优先复用原生 `forkPoint`**：`handleSessionRevert()` 改为通过 `resolveNativeRevertFork()` 优先复用回退后末条有效 ACP assistant 消息的 `native.forkPoint` 走 `session/fork`（覆盖热会话与冷会话），保住长会话原生轨迹与上下文；无可用 `forkPoint`、版本不支持或失败时平滑降级为纯文本 Handoff，并在 Handoff 完成前延迟落盘空会话 ID。

### What's Changed

- **Reliable mid-session instruction notice stripping & false-steer guard:** Fix `stripDisallowedAcpInstructionMessages()` for OpenCode 2.5+, where `role: "system"` instruction notices arrive without `metadata`, by stripping all `role: "system"` and `metadata.notice === "instructions"` messages in ACP hooks—eliminating duplicate/HTML-escaped `api/*` delivery and outer-harness prompt leakage. Also ignore pure `<system-update>` user blocks in `hasTrailingUserMessageAfterToolResults()` and `isCompactionCheckpointOnlyPrompt()` so mid-turn system notices never falsely cancel an active turn as a user steer.
- **Live mid-epoch `core/codemode` catalog replay (no ghost namespaces after auto-compaction):** Add `applyCodeModeCatalogUpdates()` to replay mid-epoch `role: "system"` Code Mode additions, removals, and catalog replacements onto the epoch-initial catalog before stripping system notices, preventing `agy` internal auto-compaction (`step_type = 23`) from resurrecting disconnected MCP namespaces from stale epoch snapshots.
- **Improved host `api/*` visibility & one-shot post-compaction reminder:** Place host `api/*` `<context>` instructions before `# Code Mode` in `systemPrompt.append`, clarify in `TEXT_ONLY_HANDOFF_HEADER` that handoff starts a new underlying session without prior tool/context state, and emit a concise, host-agnostic one-shot reminder (`buildPostCompactionApiReminder()`) after manual or internal compaction for unchanged `S0` `api/*` keys (persisted in v2 sync state and retried on transient `entry.list` errors) without duplicating full instruction bodies.
- **Blank-line separation between adjacent text blocks:** Add `separateAdjacentTextBlocks()` before `proc.prompt` dispatch so `agy acp` no longer concatenates adjacent delta notices, preambles, or consecutive user blocks onto the same line.
- **Native `session/fork` reuse on `session.revert`:** Update `handleSessionRevert()` (for both live and cold sessions) to prefer `session/fork` at the last surviving ACP assistant turn's verified `native.forkPoint` via `resolveNativeRevertFork()`, preserving native trajectory state instead of always dropping to lossy plain-text handoff; gracefully falls back to deferred-storage handoff when unavailable or rejected.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.7.0...v0.7.1

---

## v0.7.0 - 2026-12-15

### 更新内容

- **适配 `agy 1.5.31` 模型家族默认推理强度**：区分「显式选择 variant 档位」与「未指定档位」。在 `agy >= 1.5.31` 上未指定档位时优先向 `session/set_model` / `session/set_config_option("model")` 下发基础模型家族 ID，不再强塞 `-medium`，从而遵循各家族服务端默认推理强度与用户已保存偏好；失败或旧版 `agy` 自动回退到发现时的默认档位。
- **接入 `agy acp` 原生 `/usage` 命令**：追踪 `available_commands_update` 中广播的 `usage` 能力；在当前会话存在空闲活跃 ACP 连接时，`/agy-usage` 直接调用原生 `/usage`（0 模型调用、0 token），同时展示实时会话上下文占用、累计 token 与刷新后的账号配额，并与前景回合、原生 `/compact` 及重置串行化避免竞态；会话忙碌、未启动、旧版 `agy` 及 Desktop 弹窗继续无缝走 `agy usage --json`。
- **不可重试媒体错误拦截**：在 `isNonRetryableAcpError()` 中补充识别 `INVALID_ARGUMENT`、空/零时长 MP4/MOV 视频、不支持或超限媒体及 HTTP `400` 报错，避免 OpenCode 外层对明确不可重试的媒体错误反复重试。
- **配额资格提示与缓存复位**：增强 `parseAgyUsageOutput()` 提取账号资格/验证/申诉提示与安全 `https://` 链接（过滤非 `https` 链接）；`/agy-usage refresh`、`/agy-reset`、`/agy-reload` 及对应 RPC 清空配额缓存，Desktop 弹窗 reset/reload 时清除旧错误；同步更新中英文 README 至 `agy CLI 1.5.31`。

### What's Changed

- **Model family default reasoning effort (`agy 1.5.31+`):** Distinguish explicit variant selection from default model selection. When no variant is explicitly chosen on `agy >= 1.5.31`, send the base model family ID via `session/set_model` / `session/set_config_option("model")` instead of forcing `-medium`, honoring each family's server-configured default effort and saved per-family preference (with automatic fallback for older `agy` versions).
- **Native ACP `/usage` command (`agy 1.5.31+`):** Track `usage` in `available_commands_update`. When the thread has an idle live ACP session advertising `/usage`, `/agy-usage` queries ACP's built-in `/usage` directly (0 model calls, 0 tokens) to show live session context usage, cumulative tokens, and refreshed account quota, serialized cleanly against foreground turns, native `/compact`, and resets. Busy/unstarted sessions, older `agy` versions, and the Desktop popover continue using `agy usage --json`.
- **Non-retryable media error guard:** Extend `isNonRetryableAcpError()` to catch `INVALID_ARGUMENT`, empty/zero-duration MP4/MOV video, unsupported or oversized media, and HTTP `400` errors so OpenCode's outer retry loop stops immediately on unrecoverable media failures.
- **Quota eligibility messaging & cache invalidation:** Extract account eligibility/verification/appeal messages and safe `https://` links (ignoring non-`https` URLs) in `parseAgyUsageOutput()`, clear cached quota snapshots on `/agy-usage refresh`, `/agy-reset`, `/agy-reload`, and their RPCs (plus stale GUI `usageError` on reset/reload), and update the English/Chinese README badges and docs to `agy CLI 1.5.31`.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.6.3...v0.7.0

---

## v0.6.3 - 2026-12-15

### 更新内容

- **压缩与重载后双基线增量同步**：改用「不可变初始基线 `S0` + 当前活跃态 `D_cur`」的纯 SHA-256 指纹模型持久化 Code Mode 目录与宿主 `api/*` 指令状态（不落盘任何提示词明文）。原生 `/compact` 或 `agy` 内部自动压缩（`step_type = 23`）后仅将 `D_cur` 回退至 `S0`，下一回合只补发相对 `S0` 的真实变更与失效移除通知，既不再遗失压缩前的动态更新，也避免重复注入 `agy` 系统提示中已保留的未变上下文。
- **插件重载与冷热身零误判**：热身或空闲压缩先于 `context` hook 恢复会话时，不再因缺少快照误判漂移或重复注入完整目录；兼容无 `S0` 记录的存量旧会话（仅在发生压缩后执行一次兜底刷新），且 `entry.list` 瞬时失败时保持脏标记待下轮重试，不再回退为同 epoch 旧快照。
- **兼容外部插件提供的压缩摘要**：当其它插件（如 OpenChamber）已在 `compaction` hook 中设置 `input.result` 时，插件不再提前返回跳过原生 `/compact` 副作用，而是保留对方摘要并同步执行原生压缩（回合中延迟压缩按实际采纳的外部摘要指纹匹配）。
- **指令 Epoch 自愈**：在 `session.compaction.ended` 或 `input.system` 的 `api/*` 集合变化时自动触发实时校验，弥补漏接 `session.instructions.updated` 事件的场景。

### What's Changed

- **Dual-baseline incremental sync across compaction and reloads:** Track Code Mode catalog and host `api/*` instruction state using an immutable initial `S0` baseline plus active `D_cur` state persisted strictly as SHA-256 fingerprints (zero plaintext stored). After native `/compact` or `agy` internal auto-compaction (`step_type = 23`), only `D_cur` reverts to `S0`, so the next turn delivers only `diff(S0, Live)` updates and removal notices without duplicating unchanged context already retained in `agy`'s system prompt.
- **No false drift on plugin reload or cold warm-up:** Resuming a session via `warmSession` or idle compaction before the `context` hook runs no longer treats an empty snapshot as catalog/instruction drift or re-injects duplicate baselines. Legacy sessions without an `S0` record fall back to a one-time refresh only after compaction, and transient `entry.list` errors retry on the next turn instead of regressing mid-epoch updates to stale snapshots.
- **Preserve external compaction summaries while running native `/compact`:** When another plugin already populates `input.result` in the `compaction` hook, the bridge still executes native `/compact` side effects (and matches mid-turn deferred compaction against the adopted external summary) without overwriting the other plugin's summary.
- **Instruction epoch self-healing:** Re-check live `api/*` instructions on `session.compaction.ended` and when `input.system` `api/*` snapshots change on dispatched sessions, recovering cleanly even if a `session.instructions.updated` event was missed.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.6.2...v0.6.3

---

## v0.6.2 - 2026-12-14

### 更新内容

- **保留长会话原生上下文**：Code Mode 工具目录或签名变化时不再销毁正在运行的 ACP 会话；已有历史的会话在工具面漂移时保留原生轨迹，并通过增量目录提示同步新增的工具命名空间，避免丢失长会话上下文。
- **插件重载宽限**：插件重载时默认为活跃回合和工具保留 30 秒自然收尾时间，期间拒绝新回合但允许在途工具续跑；可通过 `ANTIGRAVITY_ACP_RELOAD_GRACE_MS` 调整等待时间，设为 `0` 恢复立即取消。
- **恢复会话不重复系统提示**：`session/resume` 不再重新发送完整 `systemPrompt.append`，因为 `agy` 原生会话已经持久化了初始 catalog 和 `api/*` 指令；恢复后仅在内容实际变化时通过 prompt delta 同步。从原生 OpenCode 会话中途切换到 `agy` 仍通过 `session/new` 携带完整指令。
- **过滤混合来源指令通知**：来自多个来源的 OpenCode instruction 更新通知只有全部属于 Thin ACP 白名单时才保留，避免将大量 MCP/skill 说明带入上下文；目录和 `api/*` 更新统一通过插件增量路径传递。

### What's Changed

- **Preserve native context in long sessions:** Code Mode catalog or signature drift no longer tears down a running ACP session. Sessions with history keep their native trajectory on tool-surface drift and receive incremental catalog deltas for added namespaces, so long-session context is not lost.
- **Graceful plugin reload:** On plugin reload, in-flight ACP turns and tools get a 30-second grace window to finish naturally while new turns are rejected and tool continuations remain allowed. Configure it with `ANTIGRAVITY_ACP_RELOAD_GRACE_MS`; set it to `0` for immediate cancellation.
- **No duplicate system prompt on resume:** `session/resume` no longer resends the full `systemPrompt.append`, because the native `agy` conversation already persisted the initial catalog and `api/*` instructions. After resume, only actual drift is delivered through prompt deltas. Switching mid-session from a native OpenCode model to `agy` still receives the full instructions via `session/new`.
- **Filter mixed-source instruction notices:** OpenCode instruction-update notices are kept only when every source is on the Thin ACP allowlist, preventing large MCP/skill guidance blocks from entering context. Catalog and `api/*` updates flow through the bridge's single delta path.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.6.1...v0.6.2

---

## v0.6.1 - 2026-12-13

### 更新内容

- **ACP 认证超时**：将 `authenticate` 的等待上限从 10 秒延长至 60 秒，减少 `agy` 冷启动、刷新令牌或加载登录后配置时的发送失败。
- **启动期间补发消息**：在 ACP 启动、认证或设置模型时发送的 `steer` 补充消息会与原问题一起发给模型，无需等到下一回合。撤回补充消息或将其改为排队后，原问题仍会照常发送。

### What's Changed

- **ACP authentication timeout:** Increased the `authenticate` timeout from 10 to 60 seconds to reduce send failures while `agy` starts up, refreshes a token, or loads post-login settings.
- **Steering during startup:** A `steer` message sent during ACP startup, authentication, or model selection now reaches the model alongside the original prompt in the same turn. Withdrawing or requeuing the follow-up still lets the original prompt through.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.6.0...v0.6.1

---

## v0.6.0 - 2026-12-12

### 更新内容

- **适配 `agy 1.5.30` 流式用量**：本地会话库暂时读不到用量时，插件可通过相邻 `turnUsage` 快照计算最近一步输入和新增输出。工具中转和 `steer` 时也能上报用量，避免把整轮累计消耗当成上下文占用，或在最终响应到达时重复计数。旧版 `agy` 仍可使用。
- **中转工具审批**：非 Turbo 模式下，`agy` 通过 `autoReview` 明确要求审批的 `oc` 工具调用会交给 OpenCode 检查权限，涵盖直接调用和懒加载调用。
- **共享额度池**：当套餐仅提供分组说明、没有个人限额时，`/agy-usage` 和 Desktop 弹窗会展示分组名称与说明。
- **MCP 兼容性**：HTTP 代理透传客户端的 `User-Agent`，优先使用服务器配置的自定义值。工作区 MCP 去重支持只有 `.jj` 的 Jujutsu 仓库及次级工作区。

### What's Changed

- **Streaming usage in `agy 1.5.30`:** When local conversation usage is unavailable, the bridge uses consecutive `turnUsage` snapshots to recover the latest model input and newly generated output. This works at relay boundaries and during `steer`, without treating cumulative usage as context occupancy or counting the final response twice. Older `agy` versions remain supported.
- **Relay permissions:** Outside Turbo, explicit `autoReview` escalations go through OpenCode's permission checks for both eager and lazy `oc` tool calls.
- **Shared quotas:** `/agy-usage` and the Desktop popover show group names and descriptions for plans that report shared pools without individual limits.
- **MCP compatibility:** The HTTP proxy forwards the client's `User-Agent` unless the server config sets one. Workspace MCP deduplication now recognizes `.jj`-only Jujutsu repositories and secondary workspaces.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.14...v0.6.0

---

## v0.5.14 - 2026-12-12

### 更新内容

- **按模型轮次追踪上下文**：通过本地 `agy` 会话库只读核对调用 ID 和生成轮次。能确认归属时，工具的 `native.contextUsage` 记录该轮的输入和缓存读取量。同轮并行工具共享一次占用，迟到的工具不会让实时读数回退。
- **适配 OpenCode 后台预压缩**：工具中转时继续上报最新实测输入，移除原先提前报零的阈值。准备摘要期间仍可观察上下文增长；确认 OpenCode 采纳摘要后，才对本回合剩余步骤启用防重复压缩保护，并在回合结束后同步原生压缩。
- **跨压缩恢复工具结果**：按会话和调用 ID 保留在途工具的成功或失败结果，即使 OpenCode 延后采纳摘要、把工具结果合并进检查点，也能把结果交还给原调用，减少重复执行。
- **后台命令不再阻塞中转**：确认 `agy` 已为 `run_command` 创建对应后台任务后，允许并行的 MCP 调用继续执行。`running_in_background` 表示已转后台，不代表命令成功退出。

### What's Changed

- **Per-generation context tracking:** The plugin reads the local `agy` conversation database in read-only mode to match tool calls to model generations. Verified calls carry input and cache reads in `native.contextUsage`. Parallel calls share one measurement, and late calls don't rewind live usage.
- **OpenCode background compaction:** Relay steps now report the latest measured input without an early cutoff. Usage stays visible while OpenCode prepares a summary. Only after OpenCode applies it does the plugin guard against repeated compaction for the rest of the turn and schedule native compaction for turn end.
- **Tool results across checkpoints:** The plugin retains pending successes and failures by session and call ID. It can deliver them to the original caller even when OpenCode applies a cached summary later and folds structured results into checkpoint text, reducing duplicate execution.
- **Background commands:** Parallel MCP calls can proceed once `agy` records a matching background task for `run_command`. `running_in_background` confirms detachment, not a successful exit.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.13...v0.5.14

---

## v0.5.13 - 2026-12-12

### 更新内容

- **兼容 `agy 1.5.29` 与 OpenCode 2.5.1**：根据 ACP 声明的认证方式选择企业或统一 Google 登录；未指定思考档位时尊重当前模型的默认值。普通对话和独立生成均将 `refusal` 标记为 `content-filter`。开发 SDK 升至 2.5.1，保留 OpenCode 2.3.2 起的兼容范围。
- **历史回合 Fork**：在 `agy 1.5.28+` 上按已验证的消息 ID 分叉，支持 OpenCode 的 `before` 和 `through` 边界。父会话失效、无法核对检查点或上游拒绝分叉时，仅用子会话已有的纯文本衔接。
- **额度展示**：`/agy-usage`、RPC 与 Desktop 弹窗区分百分比、剩余次数、数据缺失和已停用状态，避免将未知或停用额度误报为耗尽。
- **原生提问**：优先通过 OpenCode 会话表单传递结构化答案，保留选项和自填文本中的标点。支持取消、中断与 `steer`；旧版宿主自动回退到 `question`，也可设置 `nativeForms: false`。

### What's Changed

- **`agy 1.5.29` and OpenCode 2.5.1 compatibility:** Negotiate Enterprise or unified Google sign-in from ACP's advertised methods, respect the current model's default effort, and report `refusal` as `content-filter` in both chat and isolated generation. The development SDK moves to 2.5.1 while the minimum OpenCode peer version stays at 2.3.2.
- **Historical forks:** On `agy 1.5.28+`, branch at a verified ACP message ID for OpenCode `before` and `through` boundaries. A stale parent, unverifiable checkpoint or rejected fork falls back to the child's copied text only.
- **Quota display:** `/agy-usage`, RPC and Desktop distinguish percentage, counted, unavailable and disabled balances. Missing or disabled limits no longer look exhausted.
- **Native questions:** OpenCode session forms preserve punctuation in structured choices and typed answers, with cancellation, interruption and `steer` handling. Older hosts fall back to the `question` tool. Set `nativeForms: false` to opt out.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.12...v0.5.13

---

## v0.5.12 - 2026-12-10

### 更新内容

- **适配 `agy 1.5.27` ACP 多模态输入（音频、视频、PDF）与 `-32602` 非重试处理**：
  - `src/acp-client.ts` 扩展 `AcpContentBlock` 支持内联 `audio` 块与 `resource` 嵌入二进制资源块，新增 `supportsAcpAudioPrompt()`、`supportsAcpEmbeddedContextPrompt()`、`supportsAcpMultimodalResourcePrompt()` 及 `isAcpInvalidParams()`（识别 JSON-RPC `-32602`）；
  - `src/history-sanitizer.ts` 新增 `buildAttachmentResourceUri()`，并在 `buildThinAcpPromptBlocks()` / `buildTextOnlyHandoffPromptBlocks()` 中按 `agy` 实测能力将 `audio/*` 转为内联 `audio` 块、将 `video/*` 与 `application/pdf` 转为 `resource` 嵌入资源块（自动剥离 `; codecs=...` 等 MIME 参数；旧版 `agy < 1.5.27` 自动优雅降级为 `[Attached file: ...]` 文本占位符），同时在 `isNonRetryableAcpError()` 中将 `-32602`（畸形或超限媒体）标记为不可重试错误；
  - `src/session-bridge.ts` 在主对话 `doStream` 与隔离 `doGenerate` 路径均透传探测到的多模态能力，且遇到 `-32602` 时保持健康 ACP 会话与熔断器状态不受影响；
  - `src/index.ts` 将模型 `capabilities.input` 扩展为 `["text", "image", "audio", "video", "pdf"]`，并补齐音频/视频/PDF 附件的本地回退标题。
- **适配 `agy 1.5.26` 默认单进程 HTTP MCP（`mcpCapabilities.http`），减少一半 `agy` 子进程开销**：
  - `src/acp-client.ts` 的 `buildAgySpawnArgs()` 默认不再强制传入 `--process-per-session`（由插件本身的 1 session = 1 `AcpProcess` 隔离直接承载单进程 HTTP MCP，避免每会话额外 fork 一个 `agy --worker` 进程），并新增 `supportsAcpHttpMcp()` 与 `needsAcpProcessPerSessionFallback()`；
  - `src/session-bridge.ts` 在 `ensureAcpSession()` 与 `ensureWarmSpare()` 中自动探测单进程是否支持 HTTP MCP：遇到旧版 `agy < 1.5.26` 或显式 `mcpCapabilities.http: false` 时自动回退并以 `--process-per-session` 重启并缓存回退标志；同时在 `src/config.ts` 新增 `processPerSession` / `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` 可选强制开关。
- **适配 `agy 1.5.26` 客户端 MCP 默认懒加载与 Eager Opt-in 元数据，并更新 UI 与文档说明**：
  - `src/acp-client.ts` 的 `launchSession()`（覆盖 `session/new`、`session/resume`、`session/fork`）现支持将 `_meta.antigravity.eagerMcpServers` 与 `_meta.antigravity.forceAllToolsEager` 与 `systemPrompt.append` 合并透传；
  - `src/config.ts` 新增 `eagerMcpServers`（`ANTIGRAVITY_ACP_EAGER_MCP_SERVERS`）与 `forceAllToolsEager`（`ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER`），`src/session-bridge.ts` 仅透传当前会话实际挂载在 `mcpServers` 中的服务名；
  - 更新 `/agy-mcp` 提示文案（`src/index.ts`）、Desktop GUI 弹窗说明（`src/gui.tsx` 与预构建 `dist/gui-experimental.cjs`）及中英文 README，并将 `README.md` / `README.zh-CN.md` 顶部 `agy CLI` 徽章更新至 `1.5.27`。

**验证与边界**：`tsc --noEmit`、`bun test`（494 项 / 33 文件，新增 `test/agy-1-5-27-adaptation.test.ts` 覆盖多模态能力探测、URI 构造、audio/video/PDF 转换与旧版降级、`-32602` 非重试且保活、单进程默认启动与旧版 `agy < 1.5.26` `ensureAcpSession`/`warmSpare` 自动回退、`_meta.antigravity.eagerMcpServers`/`forceAllToolsEager` 线协议合并与挂载过滤）、`vite build` 全部通过。

---

### What's Changed

- **Support `agy 1.5.27` ACP Multimodal Prompt Inputs (Audio, Video, PDF) & Non-Retryable `-32602` Handling**:
  - Extends `AcpContentBlock` in `src/acp-client.ts` with inline `audio` blocks and embedded binary `resource` blocks, adding `supportsAcpAudioPrompt()`, `supportsAcpEmbeddedContextPrompt()`, `supportsAcpMultimodalResourcePrompt()`, and `isAcpInvalidParams()` (`-32602`);
  - Adds `buildAttachmentResourceUri()` in `src/history-sanitizer.ts` and updates `buildThinAcpPromptBlocks()` / `buildTextOnlyHandoffPromptBlocks()` to emit inline `audio` blocks for `audio/*` and embedded `resource` blobs for `video/*` and `application/pdf` when advertised by `agy >= 1.5.27` (stripping MIME parameters such as `; codecs=...` and gracefully falling back to `[Attached file: ...]` text placeholders on older `agy`), while marking JSON-RPC `-32602` (malformed/oversized media) as non-retryable in `isNonRetryableAcpError()`;
  - Wires negotiated media capabilities through both `doStream` and isolated `doGenerate` in `src/session-bridge.ts` without tripping circuit breakers or tearing down healthy sessions on `-32602`;
  - Expands model `capabilities.input` in `src/index.ts` to `["text", "image", "audio", "video", "pdf"]` and adds fallback titles for audio/video/PDF attachments.
- **Adopt `agy 1.5.26` Default Single-Process HTTP MCP (`mcpCapabilities.http`) with Automatic Legacy Fallback**:
  - Drops hardcoded `--process-per-session` from `buildAgySpawnArgs()` in `src/acp-client.ts` (avoiding a duplicate `agy --worker` child process per OpenCode session on `agy >= 1.5.26`) and adds `supportsAcpHttpMcp()` / `needsAcpProcessPerSessionFallback()`;
  - Automatically detects older `agy < 1.5.26` (or explicit `mcpCapabilities.http: false`) during `ensureAcpSession()` and `ensureWarmSpare()` in `src/session-bridge.ts`, transparently respawning with `--process-per-session` and caching the fallback; exposes opt-in `processPerSession` / `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` in `src/config.ts`.
- **Support `agy 1.5.26` Lazy-by-Default Client MCP Eager Opt-In Metadata & Refresh UI/Docs**:
  - Merges `_meta.antigravity.eagerMcpServers` and `_meta.antigravity.forceAllToolsEager` alongside `systemPrompt.append` in `AcpProcess.launchSession()` across `session/new`, `session/resume`, and `session/fork`;
  - Adds `eagerMcpServers` (`ANTIGRAVITY_ACP_EAGER_MCP_SERVERS`) and `forceAllToolsEager` (`ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER`) in `src/config.ts`, filtering `eagerMcpServers` in `src/session-bridge.ts` to servers actually mounted on the session;
  - Updates `/agy-mcp` notices (`src/index.ts`), Desktop GUI mode descriptions (`src/gui.tsx` & `dist/gui-experimental.cjs`), and bilingual READMEs including bumping the top `agy CLI` badge to `1.5.27`.

**Verification & Limits**: `tsc --noEmit`, `bun test` (494 tests / 33 files, adding `test/agy-1-5-27-adaptation.test.ts` covering multimodal capability detection, resource URI formatting, audio/video/PDF conversion & legacy fallback, non-retryable `-32602` session preservation, single-process default & legacy `agy < 1.5.26` fallback across both `ensureAcpSession` and `warmSpare`, and wire-level `_meta.antigravity.eagerMcpServers` / `forceAllToolsEager` merging), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.11...v0.5.12

## v0.5.11 - 2026-12-08

### 更新内容

- **修复 `oc` Relay 中 Lazy MCP 工具（如 `openchamber_render`、`openchamber_secret`、`openchamber_workflow`、`skill`）经由 `call_mcp_tool` 调用时的循环死锁与 3 分钟超时**：
  - 修复此前 `src/session-bridge.ts` 中的 `isOcRelayToolName()` 仅识别急切加载的 `mcp_oc_*` 前缀，未识别 `agy` 通过内置元工具 `call_mcp_tool(ServerName: "oc", ToolName: "<tool>")` 发起的 Lazy `oc` Relay 工具调用，导致 `call_mcp_tool` 被误计入 `turn.activeNativeTools`（显示为 `acp_call_mcp_tool`），进而阻塞 `tryFlushToolCalls()` 下发对应的 OpenCode 工具调用并死锁至 3 分钟超时（例如 OpenChamber 渲染页面无法弹出）的问题；
  - 新增 `isOcRelayToolCall()` 统一识别 `mcp_oc_<tool>` 与指向 `oc` 已注册工具的 `call_mcp_tool`（同时覆盖 `tool_call` 事件过滤与非 Turbo 模式下的权限自动放行），避免重复原生工具卡片与死锁，同时保持非 `oc` 外部 MCP 与未注册工具仍走正常原生工具与审批流。
- **修复 OpenCode 延迟采纳后台预压缩缓存引发的“接连两次 compact”失步问题**：
  - 修复此前 OpenCode 后台预压缩调用 `compaction` hook 时，插件立即在底层 `agy` 执行 `/compact` 并将摘要返回给 OpenCode 缓存；若后续经历多轮对话上下文再次涨满后 OpenCode 直接 3ms 采纳该陈旧缓存（不再调 `compaction` hook），导致 `agy` 底层未执行 `/compact`、下一轮结束仍上报满载占用并立刻触发第二次自动压缩的问题；
  - 在 `src/history-sanitizer.ts` 新增 `hashCompactionSummary()` 与 `extractCompactionCheckpointFingerprints()`（仅对静态摘要正文做 SHA-256 指纹，不受 `<recent-context>` / `<subagents>` / `<background-work>` 变化影响），并在 `src/session-bridge.ts` 记录最近一次空闲 `compactSession()` 返回但尚未在 prompt 中出现的摘要指纹 `unobservedCompactionSummaryFp`；当该缓存摘要在经历新的对话轮次后被 OpenCode 延迟采纳时，在派发本轮 prompt 前自动同步执行一次底层 `/compact`（旧版 `agy < 1.3.5` 自动走 `softResetForHandoff` 轮换），同时确保紧邻压缩后的正常续跑与重启恢复会话绝不重复压缩。
- **过滤 Thin ACP 越权 `core/*` 指令更新并去除新文本块前导换行**：
  - 在 `src/index.ts` 新增 `stripDisallowedAcpInstructionMessages()`，过滤 OpenCode 会话中途注入且全部来源均不在 Thin ACP 白名单（Code Mode 下仅保留 `core/codemode` 与 `api/*`，Pure ACP 下全部过滤）内的 `notice: "instructions"` 消息；
  - 在 `src/session-bridge.ts` 中仅在开启新文本块前（且位于上游错误识别之后）剥离 `agy acp` 附带的前导换行符，保留块内段落换行与缩进。

**验证与边界**：`tsc --noEmit`、`bun test`（484 项 / 32 文件，新增 Lazy `call_mcp_tool` 端到端中继与外部 MCP 隔离测试、checkpoint 摘要指纹稳定性测试，以及延迟采纳后台预压缩缓存/紧邻续跑防重/重启恢复/旧版 `agy` 轮换等回归测试）、`vite build` 全部通过。

---

### What's Changed

- **Fix Circular Deadlock & 3-Minute Timeout for Lazy `oc` Relay MCP Tools Invoked via `call_mcp_tool` (e.g. `openchamber_render`, `openchamber_secret`, `openchamber_workflow`, `skill`)**:
  - Fixes a deadlock in `src/session-bridge.ts` where `isOcRelayToolName()` only matched eager `mcp_oc_*` tool names and missed lazy `oc` relay calls invoked through `agy`'s meta-tool `call_mcp_tool(ServerName: "oc", ToolName: "<tool>")`: `call_mcp_tool` was tracked as a blocking native tool (`acp_call_mcp_tool`) in `turn.activeNativeTools`, causing `tryFlushToolCalls()` to block dispatching the relayed OpenCode tool until `agy`'s 3-minute MCP client timeout expired (preventing inline OpenChamber rendered UI from appearing);
  - Adds `isOcRelayToolCall()` across both `tool_call` filtering and permission auto-approval so lazy `call_mcp_tool` calls targeting registered `oc` relay tools flush immediately to OpenCode without emitting duplicate `acp_call_mcp_tool` cards, while external non-`oc` MCP servers and unregistered tool names continue through normal native tool tracking and approval.
- **Prevent Back-to-Back Double Compaction When OpenCode Belatedly Adopts a Cached Background Pre-Compaction**:
  - Fixes a state desync where OpenCode's background pre-compaction invoked the `compaction` hook (running native `/compact` on `agy` and caching the summary), subsequent turns grew `agy`'s context back up without committing the checkpoint, and OpenCode later adopted the stale cached summary in milliseconds without calling the `compaction` hook again — leaving `agy` uncompacted and immediately triggering a second compaction on the following turn;
  - Adds `hashCompactionSummary()` and `extractCompactionCheckpointFingerprints()` in `src/history-sanitizer.ts` (hashing only the static summary body so `<recent-context>`, `<subagents>`, and `<background-work>` changes never cause false mismatches) and tracks `unobservedCompactionSummaryFp` on idle `compactSession()` in `src/session-bridge.ts`: if that cached summary is later adopted after intervening prompts (`hasPromptSinceLastCompact === true`), the bridge automatically syncs a native `/compact` (or `softResetForHandoff` rotation on `agy < 1.3.5`) before dispatching the prompt, while immediate post-compaction turns and restarted/resumed sessions never double-compact.
- **Filter Disallowed Thin ACP `core/*` Instruction Updates & Trim Leading Newlines on Fresh Text Blocks**:
  - Adds `stripDisallowedAcpInstructionMessages()` in `src/index.ts` to drop mid-session `notice: "instructions"` messages whose `instructionSources` are outside the Thin ACP allowlist (`core/codemode` and `api/*` in Code Mode; none in Pure ACP);
  - Strips leading line breaks when opening a fresh text block in `src/session-bridge.ts` (after upstream warning detection) while preserving internal paragraph breaks and indentation.

**Verification & Limits**: `tsc --noEmit`, `bun test` (484 tests / 32 files, adding regression coverage in `test/turn-and-permission.test.ts`, `test/compaction-checkpoint.test.ts`, and `test/native-compaction.test.ts` for lazy `oc` `call_mcp_tool` end-to-end relay and external MCP isolation, checkpoint fingerprint stability, belatedly adopted background compaction sync, immediate post-compaction non-duplication, resumed-session safety, and older-`agy` rotation), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.10...v0.5.11

## v0.5.10 - 2026-12-08

### 更新内容

- **修复 `dedup` 模式将 `agy` 中显式禁用的 MCP 倒灌进 ACP 会话、挤爆 ~20k-token 急切工具预算并驱逐 `oc`（`execute` / `subagent` / OpenChamber）工具的问题**：
  - 修复此前 `src/agy-mcp-discovery.ts` 在 `toDescriptor()` 中直接丢弃 `disabled: true` / `enabled: false` 条目，导致用户在 `~/.gemini/config/mcp_config.json` 或工作区 `.agents/mcp_config.json` 中显式关闭大体积 MCP 后，`dedup` 误将其视为“未在 `agy` 配置”并重新直通到高优先级 ACP `session/new` `mcpServers` 中，反而占满 `agy` ~20k-token 共享急切加载预算并把 `oc` 的 `execute`/`subagent`/`openchamber_*` 工具及全局 MCP（如 `gdp-mcp`）挤出上下文的问题；
  - `src/agy-mcp-discovery.ts` 新增 `discoverAgyMcpServers()`（同时返回 `active` 与 `disabled` 列表，保留 `discoverActiveAgyMcpServers()` 向后兼容），支持识别全局、插件及工作区（含仅含名称的禁用覆写）中显式禁用的 MCP，并在 `findDuplicateAgyMcp()` 中按“活跃项优先于禁用项”的层级匹配返回 `disabledInAgy: true`；
  - `src/session-bridge.ts` 在 `dedup` 模式下同时跳过 `agy` 活跃重复项与 `agy` 显式禁用项的 ACP 直通（禁止倒灌），同时保留 `agy` 禁用项在 Code Mode（`execute`）中按需零预算调用的能力（不纳入 `duplicateServerNames`，且 `agyMcpCount` 仍仅统计活跃服务）；`manual` 模式下用户显式勾选仍正常生效；
  - `src/rpc.ts`、`src/index.ts` 与 `src/gui.tsx` 同步透出 `disabledInAgy` 状态：`/agy-mcp list` 区分显示 `skipped (via Code Mode) [disabled in agy: ...]`，面板徽章区分展示 `disabled in agy` 与 `in agy`，并同步更新中英文 README。

**验证与边界**：`tsc --noEmit`、`bun test`（473 项 / 32 文件，在 `test/agy-mcp-discovery.test.ts` 与 `test/enhancements.test.ts` 新增全局/工作区 `disabled: true`/`enabled: false`/仅名称禁用覆写、活跃项优先匹配、`dedup` 禁倒灌且保留 Code Mode 按需调用、从 `agy` 移除后恢复直通及 `manual` 手动开启回归测试）、`vite build` 全部通过。

---

### What's Changed

- **Prevent `dedup` Mode from Backflowing Explicitly Disabled `agy` MCP Servers into ACP Sessions (Protecting the ~20k-Token Eager Tool Budget & `oc` Tools)**:
  - Fixes a regression trigger where `toDescriptor()` in `src/agy-mcp-discovery.ts` silently dropped `disabled: true` / `enabled: false` entries from `agy` config: disabling a large MCP server in `~/.gemini/config/mcp_config.json` or workspace `.agents/mcp_config.json` caused `dedup` mode to treat it as unconfigured and re-attach it directly to high-priority ACP `session/new` `mcpServers`, exhausting `agy`'s shared ~20k-token eager schema budget and evicting larger `oc` tools (`execute`, `subagent`, `openchamber_*`) and global MCPs;
  - Adds `discoverAgyMcpServers()` in `src/agy-mcp-discovery.ts` returning `{ active, disabled }` (keeping `discoverActiveAgyMcpServers()` backwards-compatible), supporting global, plugin, and workspace disable overrides (including name-only disable overrides without transport), and updates `findDuplicateAgyMcp()` to prioritize active matches over disabled matches while tagging disabled matches with `disabledInAgy: true`;
  - Updates `src/session-bridge.ts` so `dedup` mode skips direct ACP passthrough for explicitly `agy`-disabled servers (preventing backflow) without adding them to `duplicateServerNames` (keeping them reachable on demand inside Code Mode `execute` at zero eager schema cost, while `agyMcpCount` continues counting only active servers and `manual` mode still honors explicit opt-in);
  - Propagates `disabledInAgy` through `src/rpc.ts`, `src/index.ts`, and `src/gui.tsx` so `/agy-mcp list` reports `skipped (via Code Mode) [disabled in agy: ...]` and the GUI renders a distinct `disabled in agy` badge; updates `README.md` and `README.zh-CN.md`.

**Verification & Limits**: `tsc --noEmit`, `bun test` (473 tests / 32 files, adding regression coverage in `test/agy-mcp-discovery.test.ts` and `test/enhancements.test.ts` for global/workspace `disabled: true` / `enabled: false` / name-only disable overrides, active-over-disabled matching priority, `dedup` no-backflow with Code Mode retention, passthrough restoration on full removal, and `manual` opt-in), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.9...v0.5.10

## v0.5.9 - 2026-12-07

### 更新内容

- **修复跨 OpenCode step 的原生工具（`acp_schedule` / `acp_swarm_wait` 及 `ask_question` bypass 场景）触发 `Error: Tool result before call` 导致会话崩溃**：
  - 修复此前当 `acp_schedule` / `acp_swarm_wait` 处于后台等待（或未识别的 `ask_question` 触发 `bypassNativeTools` 提前 flush）时，`tryFlushToolCalls` 关闭当前 OpenCode step 流（`finish: "tool-calls"`）但仍将对应 `callId` 留在 `turn.activeNativeTools` 中，导致当前 step 报 `tool.result-missing`、且后续续跑 step 在定时器到期或用户 steer 触发 `finishUnconfirmedNativeTools` 时发出孤立 `tool-result`，引发 OpenCode 抛出 `Error: Tool result before call: <callId>` 并中止整场会话的问题；
  - 在 `src/session-bridge.ts` 新增 `settleOpenNativeToolsBeforeStepClose()` 并在 `tryFlushToolCalls` 关闭 step 流前调用：
    - 对被动后台等待工具（`acp_schedule` / `acp_swarm_wait`），在当前 step 内补发一条诚实的非错误过渡 `tool-result`（`status: "running_in_background"`），避免误报 `tool.result-missing`；
    - 对 `bypassNativeTools` 场景下残留的非被动阻塞原生工具，保持不伪造其 Step 1 结果；
    - 统一将上述 `callId` 从 `turn.activeNativeTools` 移除并加入 `turn.relayedUpdateIds`（同时在 `activeNativeTools` 清空时清理 `idleTextFlushTimer`），防止后续 step 收到延迟 `tool_call_update` 或 steer 清理时再发出无配对 `tool-call` 的孤立 `tool-result`。

**验证与边界**：`tsc --noEmit`、`bun test`（471 项 / 32 文件，在 `test/steer.test.ts` 强化跨 step `acp_schedule` 闭环校验，并新增 2 项覆盖“续跑 step 中用户 steer 不发孤立 `cancelled` `tool-result`”与“`bypassNativeTools` 续跑 step 忽略延迟 `tool_call_update`”的回归测试）、`vite build` 全部通过。

---

### What's Changed

- **Fix `Error: Tool result before call` Session Crashes When Native Tools Cross OpenCode Step Boundaries (`acp_schedule` / `acp_swarm_wait` & `bypassNativeTools`)**:
  - Fixes a crash where `tryFlushToolCalls` closed an OpenCode step stream (`finish: "tool-calls"`) while a passive background wait tool (`acp_schedule` / `acp_swarm_wait`) or a `bypassNativeTools`-flushed native tool remained in `turn.activeNativeTools`: the closing step failed with `tool.result-missing`, and when the timer later fired (or a user steer invoked `finishUnconfirmedNativeTools`) during the continuation step, emitting an orphan `tool-result` for the previous step's `callId` caused OpenCode to throw `Error: Tool result before call: <callId>` and fail `SessionRunner.drain`;
  - Adds `settleOpenNativeToolsBeforeStepClose()` in `src/session-bridge.ts`, called right before `tryFlushToolCalls` closes the current OpenCode step:
    - Emits a clean non-error transitional `tool-result` (`status: "running_in_background"`) in the closing step for passive wait tools (`acp_schedule` / `acp_swarm_wait`) so they do not fail with `tool.result-missing`;
    - Leaves unrelated blocking native tools under `bypassNativeTools` without fabricating a Step 1 result;
    - Moves all such `callId`s from `turn.activeNativeTools` into `turn.relayedUpdateIds` (and clears `idleTextFlushTimer` when empty) so late `tool_call_update` events or steer cleanup in subsequent OpenCode steps never emit an orphan `tool-result`.

**Verification & Limits**: `tsc --noEmit`, `bun test` (471 tests / 32 files, strengthening cross-step `acp_schedule` pairing assertions and adding 2 new regression tests in `test/steer.test.ts` for steer during continuation and `bypassNativeTools` late terminal updates), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.8...v0.5.9

## v0.5.8 - 2026-12-07

### 更新内容

- **修复 `agent_message_chunk` 误将模型正常正文识别为上游错误导致自我熔断与渲染截断**：
  - 修复此前桥接层对每一段流式文本块执行无锚点正则 `API_ERROR_ABORT_PATTERN.test(text)`，导致模型在正文、表格、代码或 `openui-lang` 块中提及 `(code 403)`、`PERMISSION_DENIED`、`RESOURCE_EXHAUSTED` 等词时被误判为上游 403/429 错误、立刻触发全局熔断并截断流输出的问题；
  - 在 `src/history-sanitizer.ts` 新增带围栏与行中状态感知的流式文本跟踪器（`StreamTextState` / `advanceStreamTextState`）以及严格面向 `agent_message_chunk` 的分类器 `extractUpstreamApiErrorChunk`、`isTransientNotFound404Chunk` 与 `extractTrajectoryDesyncChunk`：仅识别 `agy acp` 注入的列首 `⚠ ` 警告行（及非围栏/非行中的独立 `API error (attempt N):` / 404 / executor 完整错误行），同步加固 `isSyntheticRestartAfterError` 并接入主流程与隔离 `doGenerate` 流。
- **适配 `agy 1.5.25` `autoReview` 元数据与 `auto` 模式提权审批保护**：
  - `src/acp-client.ts` 新增 `supportsAcpAutoReview()`、`AcpProcess.supportsAutoReview()`、`extractAcpAutoReview()` 与 `formatAcpAutoReviewNote()`，探测 `initialize` 声明的 `agentCapabilities._meta.antigravity.autoReview`，并归一化提取 `tool_call` 与 `session/request_permission` 上的 `autoReview` 元数据（保留原始 `raw` 负载）；
  - `src/session-bridge.ts` 移除 `s.mode === "auto"` 对 `session/request_permission` 的无条件静默放行（仅 OpenCode relay 工具与 `turbo` 模式保持自动放行）：`auto` 模式下 `agy` 提权拦截的敏感路径（`.env`、`.git`、`.vscode`、`~/.gemini`）、`Ask` 规则、`force_ask` hook 及 `autoReview` 触发审批现会完整转发到 OpenCode 审批弹窗并透出触发原因，同时在 `tool-call` 流事件 `providerMetadata["antigravity-acp"].autoReview` 中区分自动放行与提权调用。
- **适配 `agy 1.5.25` 5 小时滚动限额错误语义（`"5-hour usage limit reached"`）**：
  - 扩展 `API_ERROR_ABORT_PATTERN` 与 `isNonRetryableAcpError` 覆盖 `5-hour usage limit` / `usage limit reached` / `usage.?limit`，命中时仅触发当前模型池 60s 冷却（保留活跃 ACP 会话且不影响其他模型池，方便立即切换模型），并阻止 OpenCode 外层无效重试；
  - 同步更新 `README.md` 与 `README.zh-CN.md` 顶部 `agy CLI` 徽章至 `1.5.25`。

**验证与边界**：`tsc --noEmit`、`bun test`（469 项 / 32 文件，新增 8 组覆盖 `openui-lang`/正文/代码围栏误触发防护、真实 mid-stream 403/5 小时限额熔断、`autoReview` 能力/元数据解析、`auto` 提权审批拒审及 `tool_call` 元数据透传的回归测试）、`vite build` 全部通过。

---

### What's Changed

- **Fix False-Positive Circuit Breaker & Stream Truncation on Model Prose in `agent_message_chunk`**:
  - Fixes a bug where matching streaming `agent_message_chunk` deltas with the unanchored `API_ERROR_ABORT_PATTERN` caused normal assistant prose, tables, code snippets, or `openui-lang` blocks mentioning `(code 403)`, `PERMISSION_DENIED`, or `RESOURCE_EXHAUSTED` to falsely trip the global breaker, kill the ACP process, and inject halt text mid-block;
  - Adds line/code-fence-aware stream state tracking (`StreamTextState`, `advanceStreamTextState`) and strict chunk-level classifiers (`extractUpstreamApiErrorChunk`, `isTransientNotFound404Chunk`, `extractTrajectoryDesyncChunk`) in `src/history-sanitizer.ts` wired into both primary streaming and isolated `doGenerate`, matching only column-0 `agy` `⚠ ` warning notices (and standalone non-fenced/non-mid-line `API error (attempt N):` / 404 / executor error chunks) while also hardening `isSyntheticRestartAfterError`.
- **Support `agy 1.5.25` `autoReview` Metadata & Preserve Escalated Approvals in `auto` Mode**:
  - Adds `supportsAcpAutoReview()`, `AcpProcess.supportsAutoReview()`, `extractAcpAutoReview()`, and `formatAcpAutoReviewNote()` in `src/acp-client.ts` to detect `agentCapabilities._meta.antigravity.autoReview` during `initialize` and extract normalized `autoReview` fields (`escalated`, `decision`, `trigger`, `reason`, plus verbatim `raw`) from `tool_call` and `session/request_permission` payloads;
  - Stops silently auto-allowing `session/request_permission` when `s.mode === "auto"` in `src/session-bridge.ts` (keeping silent auto-allow only for registered OpenCode relay tools and explicit `turbo` mode): escalated requests in `auto` mode (such as `.env`/`.git`/`.vscode`/`~/.gemini` sensitive paths, explicit `Ask` rules, `force_ask` hooks, and `autoReview` escalations) now forward to OpenCode's approval dialog with escalation details, and `tool_call` stream parts propagate `providerMetadata["antigravity-acp"].autoReview`.
- **Support `agy 1.5.25` Rolling 5-Hour Usage Limit Errors (`"5-hour usage limit reached"`)**:
  - Extends `API_ERROR_ABORT_PATTERN` and `isNonRetryableAcpError` to recognize `5-hour usage limit` / `usage limit reached`, tripping only the affected model pool's 60s cooldown (keeping the live session and other model pools ready for immediate model switching) while preventing outer OpenCode retry loops;
  - Updates the `agy CLI` badge in `README.md` and `README.zh-CN.md` to `1.5.25`.

**Verification & Limits**: `tsc --noEmit`, `bun test` (469 tests / 32 files, including 8 new regression tests covering prose/`openui-lang`/code-fence false-positive protection, real mid-stream 403 and 5-hour usage limit handling, `autoReview` parsing, escalated `auto` mode approval/denial, and `tool_call` metadata propagation), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.7...v0.5.8

## v0.5.7 - 2026-12-04

### 更新内容

- **补齐 MCP `type: "array"` 参数缺失的 `items` 定义，修复 Gemini `INVALID_ARGUMENT (400)` 校验失败**：
  - 修复在 `agy 1.5.24` 将更多远程 MCP 工具纳入 `Eager` 工具声明后，部分上游 MCP 工具（如 `3000_generate_hailuo_video` 的 `reference_image` / `reference_video` / `reference_audio`）仅声明 `type: "array"` 而缺失 `items` 字段，导致 Gemini API 报 `GenerateContentRequest.tools[0].function_declarations[*].parameters.properties[*].items: missing field` 并阻断整轮请求的问题；
  - 扩展 `src/mcp-relay.ts` 中本地回环代理与 `oc` 中转共用的 `sanitizeMcpInputSchema()`：递归检测 `type: "array"`（兼容大小写与联合类型数组如 `["array", "null"]`），在 `items` 缺失、`null`、布尔值、空数组 `[]`、空对象 `{}` 或缺少显式类型/组合约束（含空 `enum` 被清理后退化为空对象）时自动补齐兼容 Gemini 的 `items`（单元素 `prefixItems` 优先复用、含 `properties` 时推导 `type: "object"`、其余默认 `{ type: "string" }`），同时保持原输入不修改且对循环引用安全；
  - 同步更新 `README.md` 与 `README.zh-CN.md` 顶部 `agy CLI` 徽章至 `1.5.24` 并补充 Schema 清理说明。

**验证与边界**：`tsc --noEmit`、`bun test`（461 项 / 32 文件，新增 3 组覆盖 `3000_generate_hailuo_video` 真实结构、嵌套/空/非法 `items`、联合类型、`prefixItems`、循环引用及回环代理 JSON/SSE 透传的回归测试）、`vite build` 全部通过。

---

### What's Changed

- **Backfill Missing `items` on MCP `type: "array"` Parameters to Prevent Gemini `INVALID_ARGUMENT (400)` Failures**:
  - Fixes a regression surfaced with `agy 1.5.24` (where more remote MCP tools are eagerly declared in `GenerateContentRequest`) when upstream MCP servers expose `type: "array"` parameters without an `items` schema (e.g. `3000_generate_hailuo_video`'s `reference_image`, `reference_video`, and `reference_audio`), causing Gemini API HTTP 400 `parameters.properties[*].items: missing field` errors;
  - Extends `sanitizeMcpInputSchema()` in `src/mcp-relay.ts` (shared by both the authenticated loopback HTTP MCP proxy and the `oc` relay) to recursively detect `type: "array"` nodes (including uppercase `"ARRAY"` and type unions such as `["array", "null"]`) and backfill Gemini-compatible `items` whenever `items` is missing, `null`, boolean, an empty array `[]`, an empty object `{}`, or lacks an explicit type/combinator shape (including after empty-`enum` pruning): derives from single-element `prefixItems` when present, infers `type: "object"` when `items.properties` exists, and defaults to `{ type: "string" }` while remaining non-mutating and cycle-safe;
  - Updates the `agy CLI` badge in `README.md` and `README.zh-CN.md` to `1.5.24` and documents array `items` schema sanitization.

**Verification & Limits**: `tsc --noEmit`, `bun test` (461 tests / 32 files, including 3 new regression test groups covering the real `3000_generate_hailuo_video` schema, nested/empty/invalid `items`, type unions, `prefixItems`, cyclic arrays, and loopback proxy JSON/SSE sanitization), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.6...v0.5.7

## v0.5.6 - 2026-12-04

### 更新内容

- **主动预防中转工具步骤触发 OpenCode 中途自动压缩（根治 `"Superseded by new prompt"` 与子代理重复派发）**：
  - 修复在上下文已接近自定义 `contextLimit`（如 `500k` 窗口下约 `485k`）时，MCP 中转中间步 `finish: "tool-calls"` 如实上报高水位 `inputTokens`，导致 OpenCode v2 在工具结果回传前同步插入 `<conversation-checkpoint>` 并压扁结构化 `tool-result`、进而打断活跃 `agy` 回合、取消并发工具并遗留孤儿子会话的问题；
  - 新增 `resolveSessionTokenLimits` 与 `midTurnSafeInputCeiling`（按 `context - max(output, 25% * context)` 计算保守安全上限）：当中间 `tool-calls` 步骤达到该水位时，主动抑制中间步的 `inputTokens` 上报为 `0`（仍实时更新 `ComposerPill` 上下文占用并保留精确 `outputTokens / reasoning`），推迟自动压缩至回合正常结束的 `finish: "stop"` 边界，让原生 `/compact` 在空闲态干净执行并写入真实结构化摘要；
  - 若回合结束前未产生新的 `gen_metadata` 尾部行，`resolveTurnUsage` 会自动恢复最近一次被主动抑制的真实最新步上下文占用（同时仅计入尾部增量输出，不泄露多步累加 RPC sum），确保 `finish: "stop"` 准确触发空闲态压缩。
- **极端配置下的中转期压缩检查点工具结果兜底恢复**：
  - 即使因超大自定义 `compaction.buffer` 等原因仍在 `activeTurn` 期间触发了 `compactSession()`，桥接层会在压缩前从 `session.context` 快照已完成的 `AssistantTool` 结果；
  - 紧随其后的 `doStream()` 若识别到 `options.prompt` 仅包含 OpenCode v2 `<conversation-checkpoint>` 包装而缺失 `role: "tool"` 结果（`hasCompactionCheckpointInPrompt` / `isCompactionCheckpointOnlyPrompt`），会自动回填快照工具结果继续当前回合，不再误判为 `"Superseded by new prompt"`；若检查点后还附带了新的用户 steer 指令，也会先无损回填工具结果再执行 steer 切换。

**验证与边界**：`tsc --noEmit`、`bun test`（458 项 / 32 文件，新增 4 项中转期主动抑制、空尾部占用恢复、`<conversation-checkpoint>` 工具结果恢复与检查点后 steer 回归用例）、`vite build` 全部通过。

---

### What's Changed

- **Proactive Mid-Turn Overflow Suppression on Relayed `tool-calls` Steps (Eliminates `"Superseded by new prompt"` & Orphaned Subagents)**:
  - Fixes an issue where reporting high `inputTokens` on an intermediate MCP-relay `finish: "tool-calls"` step near a custom `contextLimit` (e.g. `485k` on a `500k` limit) caused OpenCode v2 to run synchronous mid-turn auto-compaction, flattening structured `tool-result` parts into `<conversation-checkpoint><recent-context>` so the next `doStream()` saw zero tool results, aborted the live `agy` turn with `"Superseded by new prompt"`, cancelled sibling tools, and left already-spawned subagents orphaned;
  - Adds `resolveSessionTokenLimits` and `midTurnSafeInputCeiling` (`context - max(output, 25% * context)`): intermediate `tool-calls` steps at or above this ceiling proactively report `inputTokens: 0` (while still updating live `ComposerPill` `contextUsage` and exact `outputTokens` / `reasoning`), deferring auto-compaction cleanly until `finish: "stop"` so native `/compact` runs while idle and records `agy`'s real structured checkpoint summary;
  - When no newer `gen_metadata` row lands between a proactively suppressed intermediate step and `finish: "stop"`, `resolveTurnUsage` restores the real latest-step input occupancy (while billing only remaining tail output, never leaking multi-step RPC sums).
- **Defense-in-Depth Tool-Result Recovery After Mid-Turn Compaction Checkpoints**:
  - If mid-turn compaction still fires during an active turn (e.g. with an unusually large `compaction.buffer`), `compactSession()` snapshots completed/errored `AssistantTool` results for `dispatchedCallIds` from `session.context`;
  - The immediately following `doStream()` detects OpenCode v2's `<conversation-checkpoint>` wrapper (`hasCompactionCheckpointInPrompt` / `isCompactionCheckpointOnlyPrompt`), feeds the recovered tool results back into the live turn without cancelling it, and cleanly handles any trailing user steer message after delivering the recovered tool results.

**Verification & Limits**: `tsc --noEmit`, `bun test` (458 tests / 32 files, including 4 new regression tests covering proactive mid-turn suppression, empty-tail occupancy restoration, `<conversation-checkpoint>` tool-result recovery, and post-checkpoint steer handoff), and `vite build` all pass.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.5...v0.5.6

## v0.5.5 - 2026-12-04

### 更新内容

- **接入 `agy acp` 原生 `/compact` 上下文压缩，根治反复自动压缩死循环**：
  - 彻底解决当 OpenCode 压缩触发线（如 `contextLimit: "500k"` 减 `compaction.buffer`）低于 `agy` 原生窗口时，旧版纯本地假压缩未释放底层上下文、导致每一步持续上报高水位并反复触发 auto-compaction 的问题；
  - 空闲触发压缩（手动 `/compact` 或回合结束后后台压缩）时，针对已有历史轨迹的 ACP 会话（含已回收需 `session/resume` 的持久化会话）直接调用 `agy` 内置 `/compact`，期间过滤压缩请求自身的高水位 `usage_update` 与标题更新，成功后清空过期上下文占用并去重连续重复调用；
  - 从 `agy` 会话 SQLite `steps` 表（`step_type = 23`）只读提取原生 `<summary>` 摘要回填给 OpenCode，不可用时无缝回退至 `buildLocalCompactionSummary`。
- **MCP 中转回合内延迟压缩与防连环触发**：
  - 当 OpenCode 在进行中的 `activeTurn`（MCP relay `finish: "tool-calls"` 间隙）触发自动压缩时，不再阻塞或并发抢占活跃 `session/prompt`，改为立即返回本地摘要并抑制本回合剩余步骤的 `inputTokens` 溢出上报（保留完整 `outputTokens / thoughtTokens` 与 ComposerPill 实时上下文占用）；
  - 待 `finalizeTurnStop` 回合结束后立即在后台补发一次原生 `/compact`，下一条新消息通过 `compactingPromise` 屏障等待压缩完成后再无缝续跑，并同步保护压缩中的进程不被 idle / park 回收。
- **`agy` 版本门控与低版本干净轮换回退**：
  - `AcpProcess` 在 `initialize` 时记录 `agentInfo.version` 并提供 `supportsNativeCompactVersion()`（严格门控 `>= 1.3.5`，即 `/compact` 引入版本），同时优先采信 `available_commands_update` 实时命令广播（含 `session/new` 与 `session/resume` 响应前到达的帧），绝不向不支持 `/compact` 的旧版 `agy` 盲发 `"/compact"` 文本；
  - 对 `< 1.3.5` 或未广播 `compact` 命令的 `agy`，自动改走 `softResetForHandoff` 轮换至同进程全新 `acpSessionId` 并携带压缩摘要 handoff，同样彻底释放底层上下文；原生 `/compact` 超时（90s）自动取消并进入 60s 失败退避，安全回退本地摘要。

**验证与边界**：`tsc --noEmit`、`bun test`（454 项 / 32 文件，新增 10 项原生压缩、版本门控与防循环单测）、`vite build` 全部通过；并已基于实机 `agy 1.5.23` 实测验证 `/compact` 静默生成 `step_type = 23` 摘要且下一轮真实 `inputTokens` 显著下降。

---

### What's Changed

- **Native `agy acp` `/compact` Integration & Auto-Compaction Loop Fix**:
  - Eliminates repeated auto-compaction loops when OpenCode's compaction threshold (e.g. `contextLimit: "500k"` minus `compaction.buffer`) is lower than `agy`'s native model context window, where local-only outer compaction previously left the underlying trajectory uncompacted and re-triggered compaction on every step;
  - On idle compaction (manual `/compact` or post-turn background compaction) for sessions with backing ACP history (including parked sessions resumed via `session/resume`), invokes `agy`'s built-in `/compact` command, suppresses stale pre-compact `usage_update` / `session_info_update` noise while compacting, clears stale `contextUsage` on success, and deduplicates immediate back-to-back calls;
  - Extracts the native structured `<summary>` checkpoint read-only from `agy`'s SQLite `steps` table (`step_type = 23`) for OpenCode's compaction record, falling back cleanly to `buildLocalCompactionSummary` when unavailable.
- **Mid-Turn MCP Relay Deferral & Anti-Loop Suppression**:
  - When auto-compaction triggers mid-turn between MCP relay `tool-calls` steps, never blocks or races the live `session/prompt`: returns the local summary immediately, suppresses `inputTokens` overflow reporting on remaining steps of that turn (while keeping accurate `outputTokens` / `thoughtTokens` and live ComposerPill context occupancy), and flushes deferred native `/compact` right after `finalizeTurnStop`;
  - Incoming follow-up turns await the `compactingPromise` barrier before dispatching, and idle/park/reset lifecycles coordinate cleanly with in-flight compactions.
- **Version Gating (`agy >= 1.3.5`) & Clean Rotation Fallback**:
  - Captures `agentInfo.version` from ACP `initialize` (`supportsNativeCompactVersion()` gated at `>= 1.3.5`, when `/compact` was introduced) and honors live `available_commands_update` announcements (including frames arriving before `session/new` or `session/resume` settles), never sending literal `"/compact"` text to older `agy` builds;
  - Falls back to `softResetForHandoff` on older `agy` (< 1.3.5 or without `compact` advertised) to rotate onto a fresh `acpSessionId` on the same live process with the compacted checkpoint handoff, and guards `/compact` with a 90s cancel timeout plus a 60s failure retry backoff.

**Verification & Limits**: `tsc --noEmit`, `bun test` (454 tests / 32 files, including 10 new tests covering version gating, checkpoint summary decoding, mid-turn relay anti-loop suppression, deferred compaction barriers, and older-`agy` rotation), and `vite build` all pass, backed by live `agy 1.5.23` verification confirming `step_type = 23` checkpoint generation and post-compaction token reduction.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.4...v0.5.5

## v0.5.4 - 2026-12-03

### 更新内容

- **适配 `agy 1.5.23` 原生 ACP `session/fork`**：
  - `AcpProcess` 新增 `supportsSessionFork()`（兼容 `sessionCapabilities.fork` 与 `session_capabilities.fork`）和 `forkSession()`，支持 `_meta.antigravity.systemPrompt.append` 与 tier 提取；
  - 插件订阅 OpenCode `session.forked` 事件并结合 `session.get` / `session.context` 与 `forkCheckpoint` 校验（同时兼容 OpenCode 展开态与 provider 嵌套态 `message.native`）：确认尾部完整分叉且父轨迹未推进时，通过原生 `session/fork` 直接继承父会话轨迹、工具历史与 prompt cache，并为子会话分配独立 `acpSessionId`、独立 lease 与自身 mode；历史中间分叉、父会话已 park、证据不足或 RPC 失败时自动回退至 `session/new` + 纯文本 handoff。
- **适配 `agy 1.5.23` `-32002`（Session Not Found）规范并自动自愈**：
  - 新增 `isAcpSessionNotFound()` 识别 JSON-RPC `-32002`，在 `setModel` / `setConfigOption` / `setMode` / `prompt` 命中时立即清理失效会话映射与 lease 并跳过坏 ID 的 `session/resume`；
  - 模型设置与首条尚无输出/工具活动的 `prompt` 共享每轮一次恢复额度，同轮自动重建会话并带纯文本 handoff 续跑；额度耗尽后由 `isNonRetryableAcpError` 阻止 OpenCode 外层无效重试。
- **后台工具等待期流式文本落盘优化**：
  - 当存在运行中的原生后台工具（如长耗时 `run_command` / 子代理）且文本流空闲满 `4s` 时，自动发送 `text-end` 落盘，避免阶段性进度汇报的末尾段落被缓冲压住及 UI 持续误报「正在撰写回复」，且完全不干预无后台工具时的常规流式输出；
  - 原生后台工具收到终态 `tool_call_update` 时若存在未闭合文本块，先发送 `text-end` 再发送 `tool-result`，避免唤醒后的新回复与旧播报粘连。
- **权限审批与兜底模型目录同步**：
  - `selectAcpAllowOption` 显式优先选择 `allow_once`、其次 `allow_always`、最后兼容无 `kind` 旧格式，契合 `agy 1.5.23` 收紧 Ask 规则持久化语义；
  - 同步 `FALLBACK_MODELS` 为 8 个模型族 / 20 个目标（含 `gemini-4-carbon` 与三个 Orchestrator），`thoughtOrder` 兜底补齐 `max`（仅服务端实际返回时暴露）。

**验证与边界**：`tsc --noEmit`、`bun test`（444 项 / 31 文件）、`vite build` 全部通过；并已基于实机 `agy 1.5.23` 完成跨进程原生 `session/fork` 记忆继承与 `-32002` 自动自愈端到端验证。

---

### What's Changed

- **Native ACP `session/fork` Support (`agy 1.5.23`)**:
  - Adds `supportsSessionFork()` (supporting both `sessionCapabilities.fork` and `session_capabilities.fork`) and `forkSession()` to `AcpProcess` with `_meta.antigravity.systemPrompt.append` and tier extraction;
  - Subscribes to OpenCode `session.forked` and verifies parent/child `session.context`, fork boundary, and `forkCheckpoint` (handling both OpenCode's unwrapped `message.native` and provider-scoped shapes): clean tip forks inherit the full native Antigravity trajectory and prompt cache with an isolated child `acpSessionId`, lease, and mode, while mid-history forks, parked parents, unverifiable states, or RPC failures fall back cleanly to `session/new` + plain-text handoff.
- **ACP `-32002` (Session Not Found) Detection & Auto-Recovery (`agy 1.5.23`)**:
  - Recognizes JSON-RPC `-32002` via `isAcpSessionNotFound()` across `setModel`, `setConfigOption`, `setMode`, and `prompt`, clearing stale session mappings/leases and skipping resume on lost IDs;
  - Shares a single per-turn recovery budget between model configuration and initial zero-activity prompts to recreate the ACP session with a plain-text handoff seamlessly in the same turn, while marking exhausted `-32002` errors non-retryable for OpenCode's outer retry loop.
- **Background-Wait Streaming Text Flush**:
  - Automatically emits `text-end` after `4s` of text-stream idleness while native background tools remain `in_progress`, flushing trailing progress paragraphs to storage and clearing false "writing reply" status indicators without ever splitting normal streaming turns when no background tool is active;
  - Closes any open interim text block before emitting terminal `tool-result` updates so post-wakeup replies stay cleanly separated.
- **Permission Selection & Fallback Model Catalog Sync**:
  - Updates `selectAcpAllowOption` to strictly prefer `allow_once` before `allow_always` (then legacy untyped allow options), matching `agy 1.5.23` tightened Ask-rule persistence;
  - Syncs `FALLBACK_MODELS` to the current 8 model families / 20 targets (including `gemini-4-carbon` and all three Orchestrator variants) and appends `max` to the default `thoughtOrder` ordering.

**Verification & Limits**: `tsc --noEmit`, `bun test` (444 tests / 31 files), and `vite build` all pass, alongside live `agy 1.5.23` end-to-end verification of cross-process native `session/fork` and `-32002` auto-recovery.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.3...v0.5.4

## v0.5.3 - 2026-12-03

### 更新内容

- **修正多步原生工具回合的上下文统计语义（对齐 `ClaudeAISDK`）**：
  - `readAgyUsageDeltaWithCursor` 改为以区间内**最后一轮** `gen_metadata` 的 `inputTokens` / `cachedReadTokens` 作为上下文窗口占用，`outputTokens` / `thoughtTokens` 继续按步累加；
  - `resolveTurnUsage` 在正常 `end_turn` 时也优先读取 SQLite `gen_metadata` 增量，根治多步原生工具循环因累计输入/缓存读取动辄突破百万甚至千万 token 而把 OpenCode 上下文条打爆、误触发外层自动压缩的问题；
  - `mergePromptUsage`（404 自动续跑）同步采用最新一轮上下文输入 + 累计输出语义；SQLite 不可用时，多步原生工具回合的回退 `rpcUsage` 会按本轮观察到的 `usage_update.used` 按比例收敛输入占用。
- **运行中实时上报与展示上下文占用**：
  - `AcpSessionState` 新增 `contextUsage` 字段，`AcpRpc` 新增 `events.stateChanged` 服务端推送通道并在插件入口自动接入 `onStateChanged`；
  - `SessionBridgeManager` 实时接收 `agy acp` 推来的 `usage_update`（缺省窗口上限时回退模型限制；未收到 `usage_update` 时在原生工具调用期按 ≥4s 节流兜底读取最新 `gen_metadata`），并在回合中转/结束时刷新明细、在重置或新建会话时清空；
  - Desktop GUI 的 `ComposerPill` 订阅 `stateChanged` 实时渲染上下文占用（如 `ACP · Auto · Running · 142k/1M (14%)`），≥75% 切换 `warning`、≥90% 切换 `danger`；弹窗新增 `Context window` 进度条与缓存/未缓存/输出明细；若宿主未转发 RPC 推送，仅在运行期间按 2.5s 兜底轮询、空闲即停。

**验证与边界**：`tsc --noEmit`、`bun test`（415 项 / 31 文件）、`vite build` 全部通过。Desktop GUI 弹窗联动与实时推送以自动化与构建验证为主，未做实机桌面 UI 验收。

---

### What's Changed

- **Fix Multi-Step Context Accounting Semantics (Matching `ClaudeAISDK`)**:
  - `readAgyUsageDeltaWithCursor` now reports `inputTokens` / `cachedReadTokens` from the **latest** `gen_metadata` call in each slice (actual context-window occupancy) while continuing to sum `outputTokens` / `thoughtTokens` across steps;
  - `resolveTurnUsage` now prefers SQLite `gen_metadata` on normal `end_turn` as well, preventing multi-step native tool loops from summing N rounds of cached reads into a single OpenCode message (which previously inflated context past 100% and triggered spurious outer auto-compaction);
  - `mergePromptUsage` (404 auto-continuation) adopts the same latest-input + cumulative-output semantics; when SQLite is unavailable on a multi-step turn, fallback RPC input tokens are proportionally capped to observed `usage_update.used` while preserving exact output/reasoning totals.
- **Real-Time Mid-Turn Context Occupancy Push & UI**:
  - Adds `contextUsage` to `AcpSessionState` and `events.stateChanged` to `AcpRpc`, wired to `SessionBridgeManager`'s `onStateChanged` in `src/index.ts`;
  - Captures live `usage_update` notifications from `agy acp` (falling back to model context limits when `size` is omitted, and to a throttled ≥4s latest `gen_metadata` peek when `usage_update` is absent), updates cached/uncached/output breakdown on step & turn completion, and clears stale occupancy on reset or fresh sessions;
  - Subscribes to `stateChanged` in `src/gui.tsx` for zero-polling real-time updates in `ComposerPill` (e.g. `ACP · Auto · Running · 142k/1M (14%)`, shifting to `warning` at ≥75% and `danger` at ≥90%) and adds a `Context window` progress bar + breakdown card in the popover, with a busy-only 2.5s polling fallback when a host does not forward RPC events.

**Verification & Limits**: `tsc --noEmit`, `bun test` (415 tests / 31 files), and `vite build` all pass. Desktop GUI popover rendering and live push are covered by automated unit/bundle tests and build checks rather than manual on-device verification.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.2...v0.5.3

## v0.5.2 - 2026-12-03

### 更新内容

- **修复全局事件订阅静默死亡**：单个会话事件处理器同步抛错或异步拒绝时，不再导致整条订阅永久终止（此前会表现为其他会话 Esc 无法取消、删除会话不回收子进程，且无任何日志）。现在逐事件捕获失败并输出带会话 ID 的警告，插件卸载时的 fiber 中断仍正常传播。
- **修复压缩检查点重放旧指令与吞掉新输入**：识别 `<recent-context>` 中的 `[Assistant tool call]:` / `[Tool result]:` / `[Tool error]:` 等标签并作为历史分界，存活 `agy` 会话不再被灌入旧 `[User]` 指令与工具日志；收紧 `<conversation-checkpoint>` 结构识别并顺序定位 `<recent-context>`，普通正文里的标签示例不再被误删，新用户文本含 `<recent-context>` 字面量时也不再被整条丢弃；纯图片跟进同样视为后续用户输入。
- **修复 `setCodeMode` 后历史静默丢失**：切换 Code Mode 后即使紧接着发生预热，下一轮也会正确携带历史 handoff。
- **权限边界收紧**：只有当前会话真正挂载并注册的 `oc` 中转工具才跳过审批与重复工具卡；命名为 `oc_*` 的直连/原生 MCP 工具在 ask/plan 等模式下恢复走 `permission.assert` 并正常显示工具卡片。
- **会话生命周期竞态修复**：`ensureAcpSession` 原地刷新纳入 `startLock` 并在每个 `await` 后校验失效，杜绝并发刷新产生孤儿会话、以及 reset 后写回旧存储；刷新期租约冲突改走隔离会话并保留 handoff；`deleteSession` 尊重前台 `foregroundCount`；`api/*` 指令瞬态拉取失败不再错误推进版本号导致增量永久丢失。
- **回合取消与迟到调用**：中断不再误清等待 `cancel` 期间接管的新回合；终态回合上迟到的 MCP 调用与 `ask_question` 立即结清而非悬挂；权限取消会中断底层 `permission.assert`；旧进程迟到的全局错误不再误删替代进程的持久化记录。
- **Token 记账补齐**：仅当整轮所有 `session/prompt` 均返回正数用量才走 RPC 汇总，任一次缺量或全零则按 SQLite 游标补账（修复 404 自动续跑丢账），整轮总量仍与 `ccusage` 严格一致；SQLite `immutable` 回退仅限指定错误且不再绕开 `SQLITE_BUSY`；初建空库无表时 baseline 返回 `-1`。
- **进程与协议健壮性**：忽略 `agy` stdout 中的非对象 JSON 帧（此前一行 `null` 会使整个 OpenCode 宿主进程退出）；`stdin` 写失败后主动回收子进程，`dispose()` 等待真实退出，避免 Node 下孤儿进程；Windows `.cmd` / `.bat` 经 `cmd.exe` 启动并在停止时终止进程树；同批多文件 diff 共用约 100ms 计算预算。
- **MCP 中继加固**：仅代理 `http:` / `https:` 目标；两个 POST 入口请求体限制 16 MiB；错误响应回显原始 JSON-RPC id（含 `0`）；Bearer 改为常量时间比较；读取请求体前即安装断连取消监听。
- **Desktop GUI 修复**：消除熔断期间 `warmSession` 无退避紧循环（每次熔断约 60 秒的 RPC 风暴）；启动失败保留轮询退避；冷却到期即使不开弹窗也会恢复状态显示；多工作区轮询透传原目录；弹窗保存/错误状态按会话访问隔离；`reset` / `reload` 失败显示错误提示。
- **配置语义修正**：显式关闭 turbo（`ANTIGRAVITY_ACP_TURBO=0` 或 `turbo: false`）时不再被 `defaultMode: "turbo"` 绕过；空白 `defaultMode` 回落到 `auto`；`mcpPassthroughMode: false` 映射为 `off`；环境变量 MCP 简写优先于配置项；本地 MCP 的空字符串 CLI 参数不再被过滤导致参数错位。
- **其他**：额度查询子进程超时后升级为 `SIGKILL`，避免单例永久锁死；GUI 与 Markdown 额度文案共用纯格式化模块；调试日志补齐 AWS 凭据、Basic/Token、URL userinfo 脱敏并覆盖对象键名；跨进程租约竞争耗尽改为 fail-closed、陈旧锁删除前复核；MCP 发现支持工作区 `enabled: true` 重新启用与菱形继承；模型变体归属最长匹配 base ID；原生子代理完成通知不再被同批日志覆盖。

**验证与边界**：`tsc --noEmit`、`bun test`（408 项 / 30 文件）、`vite build` 全部通过。Desktop 弹窗联动与 Windows 批处理启动仅有自动化与构建验证，未做实机验收。

---

### What's Changed

- **Fix Silent Death of the Global Event Subscription**: A single session event handler throwing synchronously or rejecting asynchronously no longer terminates the whole subscription (previously this silently broke Esc cancellation and child-process cleanup for other sessions, with no logs). Failures are now isolated per event and logged with the session ID, while fiber interruption on plugin unload still propagates.
- **Fix Compaction Checkpoint Replaying Old Instructions and Swallowing New Input**: Recognizes `[Assistant tool call]:` / `[Tool result]:` / `[Tool error]:` entries in `<recent-context>` as history boundaries so live `agy` sessions no longer receive stale `[User]` instructions plus tool logs; tightens `<conversation-checkpoint>` structural detection and locates `<recent-context>` sequentially, so inline tag examples survive and new user text containing a literal `<recent-context>` is no longer dropped; image-only follow-ups count as subsequent user input.
- **Fix Silent History Loss After `setCodeMode`**: The next turn carries the history handoff even when a warm-up happens right after switching Code Mode.
- **Tightened Permission Boundaries**: Only genuinely mounted and registered `oc` relay tools skip approval and duplicate tool cards; direct/native MCP servers named `oc_*` go through `permission.assert` again and render normal tool cards in ask/plan modes.
- **Session Lifecycle Race Fixes**: In-place `ensureAcpSession` refresh now runs under `startLock` with staleness checks after every `await`, eliminating orphan sessions from concurrent refreshes and stale storage writes after a reset; refresh-time lease conflicts fall back to an isolated session with handoff; `deleteSession` respects foreground `foregroundCount`; transient `api/*` instruction fetch failures no longer advance the delivered version and permanently drop deltas.
- **Turn Cancellation and Late Calls**: Interrupts no longer wipe a new turn that took over while awaiting `cancel`; late MCP calls and `ask_question` on finished turns settle immediately instead of hanging; permission cancellation interrupts the underlying `permission.assert`; late global errors from a replaced process no longer delete its successor's persisted record.
- **Token Accounting Backfill**: RPC usage aggregation is used only when every `session/prompt` in the turn returned positive usage, otherwise usage is backfilled from the SQLite cursor (fixing lost usage on automatic 404 continuation), while per-turn totals still match `ccusage` exactly; SQLite `immutable` fallback is restricted to specific errors and no longer bypasses `SQLITE_BUSY`; a fresh database without the table now yields baseline `-1`.
- **Process and Protocol Robustness**: Non-object JSON frames on `agy` stdout are ignored (a single `null` line previously crashed the entire OpenCode host process); child processes are reclaimed after `stdin` write failures and `dispose()` waits for actual exit, avoiding orphan processes under Node; Windows `.cmd` / `.bat` binaries launch via `cmd.exe` with process-tree termination; multi-file diffs in one batch share a ~100ms compute budget.
- **MCP Relay Hardening**: Only `http:` / `https:` proxy targets are accepted; both POST entries cap request bodies at 16 MiB; error responses echo the original JSON-RPC id (including `0`); Bearer comparison is constant-time; disconnect cancellation is installed before reading the request body.
- **Desktop GUI Fixes**: Eliminates the unthrottled `warmSession` retry loop during circuit breaker cooldowns (roughly 60 seconds of RPC storms per trip); starting failures keep their polling backoff; cooldown pills recover when they expire even with the popover closed; multi-workspace polling preserves the originating directory; popover saving/error state is isolated per session visit; `reset` / `reload` failures surface an error toast.
- **Config Semantics Fixes**: Explicitly disabling turbo (`ANTIGRAVITY_ACP_TURBO=0` or `turbo: false`) is no longer overridden by `defaultMode: "turbo"`; blank `defaultMode` falls back to `auto`; `mcpPassthroughMode: false` maps to `off`; MCP environment shorthand takes precedence over options; empty-string CLI arguments of local MCP servers are preserved instead of shifting argument positions.
- **More**: Quota subprocesses escalate to `SIGKILL` after timeout so the single-flight lock cannot wedge; GUI and Markdown quota text share a pure formatting module; debug logs redact AWS credentials, Basic/Token auth and URL userinfo, including object keys; cross-process lease contention now fails closed and stale locks are re-verified before deletion; MCP discovery supports workspace `enabled: true` re-enabling and diamond inheritance; model variants attach to the longest matching base ID; native subagent completion notices are no longer overwritten by same-batch log lines.

**Verification & Limits**: `tsc --noEmit`, `bun test` (408 tests / 30 files) and `vite build` all pass. Desktop popover interactions and Windows batch launching are covered by automation and build checks only, without on-device acceptance.

**Full Changelog / 完整变更**: https://github.com/AnotiaWang/opencode-antigravity-acp/compare/v0.5.1...v0.5.2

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
