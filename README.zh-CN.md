# opencode-antigravity-plugin

[![npm](https://img.shields.io/npm/v/opencode-antigravity-plugin.svg)](https://www.npmjs.com/package/opencode-antigravity-plugin)
[![CI](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml)
[![agy CLI](https://img.shields.io/badge/agy%20CLI-1.6.7-0ea5e9.svg)](https://antigravity.google/docs/ide/extensions/acp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

通过 Google 官方本地 `agy acp` stdio 协议，在 **OpenCode v2**（Desktop、TUI 与 OpenChamber）中使用你的 **Antigravity 订阅模型**——遵守服务条款、零 OAuth 抓取、支持跨模型切换、MCP 去重、回合中段 `steer` 与实时额度展示。

![Antigravity ACP 在 OpenCode Desktop 中运行 Gemini 4 Hydrogen](./assets/screenshot.jpg)

## 快速开始

**前置条件：** **OpenCode** `>= 2.3.2`（ACP 状态胶囊与弹窗需 OpenCode Desktop `>= 2.6`）以及已完成登录的 **Antigravity CLI**（`agy --version`）。若 OpenCode Desktop 启动时 `PATH` 中未包含 `~/.local/bin` 或 `/opt/homebrew/bin`，插件会自动探测常见路径（或设置 `AGY_BIN=/path/to/agy`）。

```bash
opencode plugin add opencode-antigravity-plugin
opencode service restart
```

也可以直接从 GitHub 安装（`opencode plugin add github:AnotiaWang/opencode-antigravity-acp`），或克隆到 OpenCode 自动发现的插件目录（`gui/plugin.toml` 为 Psychoscript GUI 插件，由 OpenCode Desktop 2.6+ 直接加载）：

```bash
git clone https://github.com/AnotiaWang/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-plugin
opencode service restart
```

若 OpenCode Desktop 已打开，按 `Ctrl+R` 刷新界面，随后在 **Antigravity (ACP)** 下选择模型即可使用。

## 服务条款合规与认证

本插件**仅**驱动 Google 官方本地 `agy acp --stdio --disable-telemetry` 服务（`agy >= 1.5.26` 默认单进程支持 HTTP MCP，旧版 `agy < 1.5.26` 自动回退 `--process-per-session`；与 Zed ACP、T3 Code 采用相同的官方 harness 架构）：

- **零凭据抓取或伪造：** 从不读取 OAuth 存储、不篡改 `agy` 请求头、不重放私有 HTTP 接口。
- **轻量化 ACP 提示词隔离：** 清空 OpenCode 的系统提示词，避免把外层 agent 指令、`AGENTS.md`、技能目录或工具 schema 注入 `agy`。在 **+ Code Mode** 下，仅通过 `agy acp` 官方的 `_meta.antigravity.systemPrompt.append` 通道传递去重后的 OpenCode 动态 `core/codemode` 工具目录与客户端附加的 `api/*` 会话指令（如 OpenChamber Lead 模式、brief、UI guidance、checkout、memory），并在会话中途增量同步变更（在 **Pure ACP** 或不支持 `systemPrompt.append` 的旧版 `agy` 中保持严格零注入）。
- **会话历史：** `agy` 已保留对话历史时，插件只发送新增输入，跳过已识别的 OpenCode 摘要。若需新建 ACP 会话，插件先为新消息、前置说明和指令更新预留空间，再用 180,000 字节 UTF-8 文本预算中的剩余空间带入历史（含摘要）。插件只裁剪历史，保留新消息和受支持的附件，不重放工具调用和思考过程。
  实测 `agy 1.6.4` 能通过 ACP 接收更大的输入，但模型请求只保留 `<USER_REQUEST>` 起始标签后的前 191,985 字节正文。插件会检查含分隔符和指令更新在内的最终文本。若去掉历史仍超过这个实测值，插件会提示缩短后补发，不会自动拆成多次模型请求。二进制附件不计入文本大小。不同版本的限制可能变化。
- **官方 `authenticate()` 流程：** 默认使用 `oauth-personal`（会自动清除子进程环境中的 `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS`）；当显式设置 `GEMINI_API_KEY` 时自动选择 `gemini-api-key`；并支持通过 `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform` 强制指定认证方式（`agent-platform` 使用 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + ADC）。

> 请求会消耗你真实的 Antigravity 账号与额度。请自行确认遵守 [Antigravity 服务条款](https://antigravity.google/terms)（[FAQ](https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login)、[ACP 认证文档](https://antigravity.google/docs/ide/extensions/acp#authentication)、[社区澄清](https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2)）。

## 核心能力

### Pure ACP 与 Code Mode

通过 `/agy-codemode` 或 Desktop 弹窗在 **+ Code Mode** 与 **Pure ACP** 之间切换：

- **+ Code Mode *（默认）*：** 挂载单个 `oc` Code Mode MCP 服务（包含 `execute`、`subagent` 等工具，并标记 `antigravity/alwaysLoad: true` 防止被 `agy` 降级为懒加载），同时通过 `_meta.antigravity.systemPrompt.append` 动态传递去重后的 `core/codemode` 目录与客户端 `api/*` 会话指令（支持会话中途增量更新 `api/*` 指令与 Code Mode 工具目录变更而不重建活跃 ACP 会话；在旧版 `agy` 上自动回退为紧凑的单行命名空间摘要）。自动遮蔽重叠的 OpenCode 内置工具（`read`、`write`、`edit`、`multiedit`、`apply_patch`、`bash`、`shell`、`grep`、`glob`、`ls`、`list`、`webfetch`、`websearch`、`todowrite`、`todoread`、`codesearch`、`question`）、已直连的 MCP 服务（`401` 需 OAuth 认证的远程服务除外）以及 `dedup` 去重命中项，避免工具重复暴露。
- **Pure ACP *（可选关闭）*：** 不桥接任何 Code Mode 或 OpenCode MCP 工具（除非显式开启直连透传，否则 `mcpServers: []`）。由 OpenCode 插件或宿主（如 OpenChamber）注入的非 MCP 自定义工具仍可正常中转（在 Desktop 中显示为 `Pure ACP (+N)`），重叠的 OpenCode 内置工具仍保持遮蔽。
- **审批模式（`/agy-mode`）：** 通过 `current_mode_update` 与宿主双向同步——支持 `Turbo`（`--dangerously-skip-permissions`，绕过 `Auto` 的终端沙箱）、`Auto` *（默认）*、`Accept edits`、`Ask` 和 `Plan`。
  从 `agy 1.5.30` 起，ACP 会应用 `settings.json` 中保存的 `allow`、`deny` 和 `ask` 规则。非 Turbo 模式下，`autoReview` 明确要求审批的 `oc` 中转调用也会交给 OpenCode 做权限检查。

  `agy` 在同一进程内会保留已关闭会话的 MCP 注册。刷新工具列表时，插件会同时更新中转地址和服务名（`oc`、`oc2`、`oc3` 等），避开已占用的名称。`eagerMcpServers` 仍填 `oc`。插件只将当前挂载名称和已注册工具都匹配的调用交给 OpenCode 审批和执行。

### MCP 透传与去重

通过 `/agy-mcp`、Desktop 弹窗，或 `ANTIGRAVITY_ACP_MCP_MODE` / `mcpPassthroughMode` 控制 OpenCode MCP 服务（`local` stdio / `remote` HTTP）如何直连到 `agy acp`：

| 模式 | 行为 |
| :--- | :--- |
| `off` | 不向 `agy acp` 直连任何 OpenCode MCP 服务。 |
| `manual` *（默认）* | 仅直连手动勾选的服务（自动从 `oc` 中转中排除以防重复注入），并对 `agy` 中已启用的服务标出 `in agy` 标识。 |
| `dedup` | 适用于 **CC Switch** 或共享 MCP 配置场景。自动发现 `agy` 全局、工作区（`.agents`/`.agent`/`_agents`/`_agent`）及已启用插件中已启用与显式禁用的 MCP 配置，按层级匹配去重（归一化名称 → 远程 URL，含跨传输 `mcp-remote <url>` → 规范化 stdio 命令与参数，含 `agy 1.6.5+` 裸 `agy-node` 回退 `node` 等价匹配）。自动直连未在 `agy` 配置的 OpenCode MCP，同时跳过 `agy` 已启用及显式禁用的服务（防止把 `agy` 侧关掉的 MCP 倒灌进会话，同时保留 `agy` 禁用项在 Code Mode 中按需调用），保持 `ctx.mcp` 只读，并在 `oc` 中转中过滤 `agy` 已启用重复项与直连 `<server>_*` 工具。 |
| `all` | 无论 `agy` 是否重复，均直连全部已启用的 OpenCode MCP 服务（并从 `oc` 中转中排除）。 |

远程 HTTP MCP 工具 schema（连同 `oc` 中转 schema）会经由插件的认证本地回环代理自动做 Gemini 兼容性清理，自动移除非法空 `enum` 条目并补齐 `type: "array"` 缺失的 `items` 定义，并对非 `tools/list` 流量保持透明流式透传。

代理默认透传客户端的 `User-Agent`，服务器配置中的自定义值优先。工作区配置发现以最近的 Git（`.git`）或 Jujutsu（`.jj`）根目录为边界，支持含注释、尾逗号与 UTF-8 BOM 的 JSONC 配置、Agent Plugins 1.0/1.1 的 `mcp.json` 与 `com.google.antigravity/mcp_config.json` overlay，并将工作区 symlink 限制在规范仓库根内（同时保持受信任的全局插件正常工作）。

为兼容 `agy 1.6.4`，请使用 ASCII 主机名的 HTTP(S) 地址，避免在地址中嵌入凭据或留空端口。插件会跳过无效地址，避免直连失败或去重时误隐藏宿主工具。显式禁用的配置仍然生效。工作区和 `plugin_data` 下的插件清单须位于各自的插件目录内。代理会忽略格式错误、过大或由传输层管理的请求头。工具的 `required` 引用未声明的字段时，插件会输出提示，保留原有必填约束交给 `agy` 校验。

> 在 `agy >= 1.5.26` 上，客户端直连 MCP 默认通过 `call_mcp_tool` 懒加载（如需将特定已挂载服务设为急切加载，可配置 `eagerMcpServers` / `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS` 或 `forceAllToolsEager`）。在旧版 `agy < 1.5.26` 上，直连 MCP 共享约 20k token 的急切 schema 预算——建议优先使用 `dedup` 或 `manual` 避免重复或工具被截断。

### 回合中段 `steer` 支持

默认启用（可通过 `ANTIGRAVITY_ACP_STEER=0` 或 `options.steer: false` 关闭）。如果在 ACP 启动、认证或设置模型时补发 `steer`，插件会等 OpenCode 把原问题和补充说明合在一起再发给模型。启动期间撤回补充或改回排队（`queue`）后，原问题会照常发送。

回合中发送 `steer` 时，插件会等待前台工具、中转调用、审批与提问完成，先交还 Code Mode 的工具结果或 `ask_question` 的回答（审批先于工具通知到达时，后续提问也会受到保护）。等待期间可以撤回补充消息或改回排队（`queue`）。

对于常规单 Agent 回合，插件发送 `session/cancel` 立刻中止进行中的思考或旧回复，并在同一活跃 ACP 会话上继续，使补充指令马上生效（等待前台工具完成时再发一条新的 `steer` 可立即取消）。在 `agy 1.5.0+` 上，若中转 MCP 工具结果与尾随用户消息同批返回（如取消交互卡片并改在聊天框回复），插件会先送出后续 `session/prompt` 并等待 `agy` 接管确认后再放行 HTTP 工具响应，确保模型在同一轮内同时看到工具结果与新消息。

当存在活跃的原生异步任务——包括已转后台的 `bash` 命令、运行中的 `schedule` / `swarm_wait`、本轮调用的 `invoke_subagent` / `send_message` / `run_workflow` / `post_message` / 非只读 `swarm`，或尚未 `kill` 的跨回合 `/swarm` worker——`agy 1.5.0+` 会自动切到原生 `session/prompt` 保活，不再发送 `session/cancel`，连续补发也不会误杀后台任务、原生子任务与 `/swarm` worker。前台命令等待期间转入后台时自动切为保活；后台工具结束或全部 `/swarm` worker 被 `kill` 后，后续 `steer` 自动恢复快速取消。保活状态下切换模型或思考档位时，补充消息会等当前请求结束后再切换并发送。需要中断任务时请使用「停止」。

在旧版或版本未知的 `agy`（`< 1.5.0`）上，原生子任务派发与活跃 `/swarm` 仍会等到当前请求结束以避免误杀子任务，其余场景与定时等待保持可取消。

关闭 `steer` 后，随工具结果一起收到的补充消息会等当前请求正常结束后再发送。若只有 OpenCode 的自动通知，插件识别后也会等到请求正常结束再转发。

### 额度展示（`/agy-usage`）

以 **0 轮次、0 token** 消耗查询实时用量与订阅额度：在 `agy >= 1.5.31` 上，当前会话存在空闲的活跃 ACP 连接时，`/agy-usage` 会直接调用 ACP 原生 `/usage` 命令（同步返回实时会话上下文占用、累计 token 与刷新后配额，无需额外冷启动子进程）；会话忙碌、尚未启动或 Desktop 弹窗拉取结构化数据时自动走 `agy usage --json`（需 `agy` 1.5.22+，更旧版回退 `agy -p "/usage" --output-format json --print-timeout 15s`）。并发请求自动合并，结果缓存 90 秒（`/agy-reset` 与 `/agy-reload` 时自动清空缓存），无后台轮询。

- 在 OpenCode Desktop、TUI 或 OpenChamber 中运行 `/agy-usage`（或 `/agy-usage refresh`）。
- `/agy-usage context` 显示已观察到的摘要来源、原生压缩记录、待执行的压缩、延迟摘要关联、交接前后大小和最近一次输入大小。它只读本地会话状态，不启动 `agy`、不查额度，也不显示消息正文。重载后部分字段可能显示为未知。
- 在 Desktop 打开 **`ACP`** 弹窗，按需懒加载 5 小时与每周剩余额度条、重置倒计时、低额度高亮（`<= 20%` 警告、`<= 10%` 严重）及订阅等级（来自 ACP 元数据）。
- 仅百分比额度显示进度条及低额度告警。按次数计的额度显示为 `8 remaining` 或 `0 remaining`，缺失和停用的额度分别显示为 `Unavailable` 和 `Disabled`。
- 共享额度池未提供个人限额时，命令和 Desktop 弹窗会显示分组名称和 `agy` 返回的说明。

### 历史分叉与提问

- **分叉：** `agy 1.5.28+` 支持从较早的已完成回合分叉。插件核对仍在线的父会话和子会话复制的回合检查点后，才会发送对应的 ACP 消息 ID。无法验证边界时，仅用已复制的纯文本衔接，不会把父会话后续回合带入子会话。
- **提问与 MCP 表单交互：** OpenCode 提供会话表单且启用了 `question` 工具时，`ask_question` 通过原生表单接收单选、多选和自填答案（旧版宿主或创建表单失败时回退到 `question` 工具）；通用 MCP 表单 elicitation（支持 `string`、`number`、`integer`、`boolean`、`enum`/`oneOf`/`anyOf` 与多选 `array`）同样通过 OpenCode 原生会话表单渲染与校验，不支持原生表单的宿主则安全 `decline`。关闭表单即取消请求。
- **思考档位：** 未显式指定档位时，`agy 1.5.31+` 下发基础模型家族 ID，由 `agy` 按各模型家族的服务端默认推理强度及已保存偏好决定档位（旧版 `agy` 回退到发现时的默认档位）；显式指定档位时始终按所选档位覆盖。

### Desktop GUI、原生工具卡与安全机制

- **`ACP` 状态胶囊与弹窗：** 选中模型时预热 `agy acp`（`Standby` → `Starting...` → `Connected`），通过 OpenCode Desktop 的 Psychoscript GUI API（`gui/plugin.toml`，Desktop 2.6+）提供审批模式、ACP/Code Mode、MCP 开关、按需额度条与模型重载，不影响其他 provider。
- **动态模型、多模态输入与思考档位发现：** 从 `agy acp` 动态拉取可用模型与每模型推理档位（支持 `low`、`medium`、`high`、`xhigh`），缓存 6 小时，可通过 `/agy-reload` 强制刷新。全版本原生透传图片附件，并在 `agy >= 1.5.27` 上支持内联音频（`audio/*`）与嵌入视频（`video/*`）/ PDF（`application/pdf`）多模态输入（旧版 `agy` 自动文本降级，对 `-32602`、`INVALID_ARGUMENT`、空/零时长视频及不支持/超限媒体报错直接阻断无效重试）。
- **原生工具卡与交互桥接：** 将常见 `agy` 工具（`run_command`、`read_file`、`write_to_file`、`edit_file`、`grep_search`、`find_by_name`、`list_dir`、`read_url_content`、`search_web` 等）映射为 OpenCode 原生工具卡（`bash`、`read`、`write`、`edit`、`grep`、`glob`、`list`、`webfetch`；可设 `ANTIGRAVITY_ACP_NATIVE_TOOLS=off` 关闭），并将 `ask_question` 与审批弹窗桥接到 OpenCode 原生 UI。
- **多段编辑（`agy` 1.5.22+）：** 单张编辑卡保留 `edit_file` 的全部替换片段与最终 diff；OpenChamber 和 OpenCode Desktop 审批框展示每段拟议改动，沿用现有 `antigravity.edit` 权限规则。注：OpenCode TUI 审批框目前不渲染带命名空间操作的 diff。
- **子会话委派与原生进度追踪：** 在 `+ Code Mode` 下优先引导通用子任务使用 OpenCode 原生 `subagent`（`mcp_oc_subagent`），以获得宿主完整子会话实时 UI 与取消能力；保留 `agy` 原生 `invoke_subagent` 用于 Antigravity 专属能力（`research`、`image-generator`、`workspace: "branch"`、`send_message`）。调用 `invoke_subagent` 时，工具卡完成后即确认派发，插件会增量监听 `agy` 的 `transcript.jsonl` 日志，将子 Agent 步骤序号、工具名与完成状态流式推送到思考区；日志不可用时仍不影响父会话正常返回结果。
- **生命周期与用量追踪：** 实时追踪 token / 上下文用量；本地执行自动标题而不消耗 ACP 回合；按会话能力协商自动通过 `additionalDirectories`（并保留 `--add-dir` 基线与旧版回退）挂载 OpenCode worktree；支持 `agy 1.5.23+` 原生 `session/fork` 与 `agy 1.6.1+` 跨目录迁移原生 `session/resume`（均带纯文本衔接回退）；会话删除或重载时自动回收子进程（插件重载时会为在途回合保留有限的自然收尾等待时间）。
  注：`agy` 1.5.22 的无头工作流用量统计修复尚未覆盖 ACP，单轮 token 用量仍可能漏报 `run_workflow` 子工作流消耗。
- **长任务的上下文占用：** 插件只读本地 `agy` 会话库，按调用 ID 将工具关联到模型轮次。能确认归属时，工具的 `native.contextUsage` 记录 `generationIndex` 和 `used`（未缓存输入 + 缓存读取）。并行工具共享一次占用，不能相加；工具返回内容在下一次模型请求中计入。纯 `agy` 内部调用会实时更新 ACP 状态，OpenCode 在工具中转或回合结束时判断压缩。
- **流式用量回退（`agy 1.5.30+`）：** 本地用量记录不可用时，插件用相邻 `turnUsage` 快照的差值还原最近一次模型输入，累计新增的输出，工具中转和 `steer` 时也能上报。整轮累计消耗不会被当作当前上下文占用。
- **原生压缩：** `agy` 自行管理上下文。ACP 会话空闲且与 OpenCode 的历史一致时，前台压缩（包括手动压缩）可以使用 `agy` 内置 `/compact`（`agy >= 1.3.5`）生成的摘要。其他插件已提供的摘要会优先保留。若不支持 `/compact`，OpenCode 采纳摘要后，插件可新建会话并用纯文本衔接历史。
- **本地兜底：** 若 OpenCode 在 `agy` 可以压缩前就需要前台摘要，插件可在本地摘录最多 24,000 个字符，无需额外调用模型。这份摘录和新会话交接都会为上一份摘要、用户消息及相关引用、助手回复和其他上下文分别预留空间。长消息可能省略中间部分，保留的消息仍按原顺序排列。
- **后台预压缩：** OpenCode 可以提前缓存历史摘要，采纳时再补上这期间的消息。`agy /compact` 会立即替换原生上下文，因此插件保留其他插件已提供的后台摘要；没有现成结果时，跳过已确认的 ACP 后台预计算，等到前台压缩时再生成摘要。原生会话已有的增量不会重复投递。
- **回合中压缩：** 若 OpenCode 在回合中采纳摘要，当前请求会继续执行，工具结果按调用 ID 交还，原生压缩推迟到会话空闲时或下次请求前。为避免旧窗口反复触发压缩，插件会暂时将该窗口的输入量报为 0，实时占用、输出和推理量仍正常记录。
- **延迟摘要复用：** 若本地摘要之后紧跟同一原生回合的最终回复，后续交接或前台压缩可用原生摘要覆盖这两条记录，后来的消息仍按顺序保留。插件先核对草稿、消息 ID、回复和原生压缩记录，只在内存中保留临时关联，使用时从原轨迹读取摘要。遇到内容改写、证据不足、重置或重载时，沿用当前可见历史。OpenCode 已保存的摘要保持不变。
- **压缩确认：** 若能读取原生压缩记录序号，`/compact` 后须确认序号推进，插件才会清除旧用量并恢复指令基线。已完成的原生自动压缩也可以满足待执行的请求。若初始序号不可读，插件保留依据命令完成状态恢复指令的兼容路径，跳过摘要复用。
- **后台命令：** 确认 `run_command` 已转后台后，中转工具可继续执行；`running_in_background` 只表示已转后台，不代表命令执行成功。
- **按额度池熔断与非重试护栏：** 遇到 `429`/`RESOURCE_EXHAUSTED`/配额耗尽（`Individual` / `Third-party quota reached`、5 小时限额）/`403`/`PERMISSION_DENIED` 时首次即停并抑制 OpenCode 重试循环（对内容安全拦截、地区/账号/许可证模型不可用及 TLS 证书错误同样直接阻断外层重试且不误触 60 秒额度池冷却），按额度池（`claude-gpt`、`gemini`、`other`；`403`/`PERMISSION_DENIED` 为 `global`）触发持久化 60 秒冷却，未受影响的模型池可立即继续使用。
- **可选前置说明与工具诊断：** 可在 `~/.config/opencode/antigravity-acp-preamble.md` 编写首轮前置说明（支持 `{{SESSION_ID}}` 与 `{{DIRECTORY}}` 占位符，每个会话跨重载仅注入一次；详见 [示例](./examples/antigravity-acp-preamble.example.md)）。设置 `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` 可输出脱敏后的 JSONL 工具结构日志。

## 斜杠命令

| 命令 | 支持客户端 | 说明 |
| :--- | :--- | :--- |
| `/agy-mode [turbo\|auto\|accept-edits\|ask\|plan]` | Desktop, TUI, OpenChamber | 查看或切换 ACP 审批模式。 |
| `/agy-codemode [on\|off]` | Desktop, TUI, OpenChamber | 查看或切换 `+ Code Mode` / `Pure ACP`。 |
| `/agy-mcp [list \| mode <off\|manual\|dedup\|all> \| off \| manual \| dedup \| all \| on <name> \| off <name> \| toggle <name> \| clear]` | Desktop, TUI, OpenChamber | 查看或配置 MCP 直连透传与去重模式。 |
| `/agy-usage [refresh\|force]` | Desktop, TUI, OpenChamber | `agy 1.5.31+` 空闲会话直调 ACP `/usage` 展示会话上下文、累计 token 与刷新配额，其余场景展示 5 小时与每周额度（0 token）；加 `refresh`/`force` 跳过 90 秒缓存。 |
| `/agy-usage context` | Desktop, TUI, OpenChamber | 在本地查看压缩、会话交接和输入大小。 |
| `/agy-reload` | Desktop | 强制重新发现实时模型与思考档位并重载 provider。 |
| `/agy-reset` | Desktop | 销毁并重置当前对话对应的活跃 Antigravity ACP 会话。 |

## 配置项

可通过 `opencode.json` 中的插件 `options` 或环境变量配置（**环境变量优先级更高**）：

| 环境变量 | `opencode.json` 选项 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ANTIGRAVITY_ACP_TURBO` *（别名：`ANTIGRAVITY_ACP_DANGEROUSLY_SKIP_PERMISSIONS`）* | `turbo` *（别名：`dangerouslySkipPermissions`）* | `false` | 设为 `1`/`true` 时以 `Turbo` 模式启动（`--dangerously-skip-permissions`，绕过 `Auto` 沙箱）。 |
| `ANTIGRAVITY_ACP_SANDBOX` | `sandbox` | `false` | 设为 `1`/`true` 时向 `agy acp` 传入 `--sandbox`。 |
| `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` | `processPerSession` | `false` | 设为 `1`/`true` 时即使在 `agy >= 1.5.26` 也强制传入 `--process-per-session`（旧版 `agy < 1.5.26` 需要 HTTP MCP 时会自动回退）。 |
| `ANTIGRAVITY_ACP_STEER` | `steer` *（别名：`steerEnabled`）* | `true` | 设为 `0`/`false`/`off` 时关闭回合中段补发，新消息会等当前请求结束后再发送。 |
| `ANTIGRAVITY_ACP_NATIVE_FORMS` | `nativeForms` | `true` | 设为 `0` 或 `false` 时，通过 `question` 工具转发提问。 |
| `ANTIGRAVITY_ACP_ADD_DIRS` | `extraDirs` *（别名：`addDirs`）* | `[]` | 额外 `--add-dir` 路径（环境变量按 `PATH` 分隔，或传数组；OpenCode worktree 已自动包含）。 |
| `ANTIGRAVITY_ACP_MCP_MODE` | `mcpPassthroughMode` *（别名：`mcpMode`）* | `"manual"` | 直连 MCP 模式：`off`（`none`）、`manual`、`dedup`（`unique`、`auto`）或 `all`（`*`）。 |
| `ANTIGRAVITY_ACP_MCP_SERVERS` | `passthroughMcpServers` *（别名：`mcpServers`）* | `[]` | `manual` 模式白名单（逗号分隔或数组；支持单值简写 `dedup`、`*`/`all`、`off`）。 |
| `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS` | `eagerMcpServers` | `[]` | 通过 `_meta.antigravity.eagerMcpServers` 指定在 `agy >= 1.5.26` 上保持急切加载 schema 的已挂载 MCP 名称（逗号分隔或数组）。 |
| `ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER` | `forceAllToolsEager` | `false` | 设为 `1`/`true` 时在 `session/new`、`session/resume` 与 `session/fork` 中传入 `_meta.antigravity.forceAllToolsEager: true`。 |
| `ANTIGRAVITY_ACP_CONTEXT_LIMIT` | `contextLimit` *（别名：`modelContextLimit`）* | `1048576` | 默认模型上下文窗口（token 数，支持正整数或 `"200k"`、`"1m"`、`"128_000"` 简写）。 |
| `ANTIGRAVITY_ACP_CONTEXT_LIMITS` | `contextLimits` *（别名：`modelContextLimits`）* | `{}` | 按模型或 `*` 通配符配置上下文上限（优先级：精确 ID > 最具体通配符 > `contextLimit` > `1048576`）。环境变量支持 JSON 或 `pattern=value` 列表（如 `claude-*=200k,gemini-*=1m`），并覆盖合并到选项中。 |
| `ANTIGRAVITY_ACP_OUTPUT_LIMIT` | `outputLimit` *（别名：`modelOutputLimit`）* | `65536` | 默认模型最大输出 token 数（同样支持数字/`k`/`m` 简写）。 |
| `ANTIGRAVITY_ACP_OUTPUT_LIMITS` | `outputLimits` *（别名：`modelOutputLimits`）* | `{}` | 按模型或 `*` 通配符配置输出上限（匹配与合并规则同 `contextLimits`）。 |
| — | `defaultMode` | `"auto"` | 初始审批模式（`turbo`、`auto`、`accept-edits`、`ask`/`default`、`plan`）；开启 `turbo` 时为 `"turbo"`。 |
| `AGY_BIN` | — | auto | 显式指定 `agy` 可执行文件路径。 |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | — | auto | 指定认证方式（`oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`）。当 `agy` 仅提供统一 Google 登录入口时（如 1.5.29），`oauth-business` 自动使用 `oauth-personal`。 |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | — | on | 设为 `off` 时恢复旧版 `acp_<name>` 工具名与原始输入结构。 |
| `ANTIGRAVITY_ACP_PREAMBLE` | — | on（文件存在时） | 设为 `off` 时禁用可选前置说明。 |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | — | `~/.config/opencode/antigravity-acp-preamble.md` | 自定义前置说明文件路径（文件上限 64 KiB，渲染后上限 4,000 字符）。 |
| `ANTIGRAVITY_ACP_RELOAD_GRACE_MS` | — | `30000` | 插件重载时为进行中的 ACP 回合/工具保留的自然收尾等待时间（毫秒）；设为 `0` 恢复立即取消。 |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | — | off | 设为 `1` 时开启脱敏 JSONL 原生工具结构日志。 |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | — | `<tmpdir>/antigravity-acp-toolcalls.jsonl` | 自定义工具结构调试日志输出路径。 |

在 `opencode.json` 中按模型配置上下文上限示例：

```json
{
  "plugin": [
    [
      "opencode-antigravity-plugin",
      {
        "contextLimits": {
          "claude-*": "200k",
          "gemini-*": "1m"
        }
      }
    ]
  ]
}
```

## 故障排查

- **找不到 `agy`：** 确认终端中 `agy --version` 可正常运行，或导出 `AGY_BIN=/path/to/agy`。
- **认证或 `/agy-usage` 报错：** 在终端运行一次 `agy` 完成登录，再重试 `/agy-usage refresh`。若同时导出了 `GEMINI_API_KEY` 但希望走个人订阅登录，请设置 `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal`。
- **触发 60 秒冷却：** 额度错误仅冷却对应模型的额度池（`claude-gpt`、`gemini` 或 `other`）——可切换到其他额度池模型立即继续，或等待 60 秒。
- **MCP 工具重复或缺失：** 建议使用 `/agy-mcp dedup`（尤其是配合 CC Switch 时）自动跳过 `agy` 已启用或已禁用的服务；在 `agy >= 1.5.26` 上直连 MCP 默认走懒加载（如需急切加载特定服务可设置 `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS`）。
- **模型列表过期或会话卡住：** 运行 `/agy-reload` 刷新模型列表，或运行 `/agy-reset` 重启当前 ACP 会话。
- **压缩或插件重载后缺少输入：** 消息 ID 或附件数据丢失时，仅凭摘要可能无法还原完整输入。若插件提示重发，请连同附件一起重新发送消息。插件重载或请求提前结束时，工具可能已经执行完毕，但补充消息尚未发出。请先核对工具结果，只补发遗漏的内容。

## 本地开发

```bash
bun install
bun run typecheck
bun test
```

Desktop GUI 部分位于 [`gui/`](./gui)，由 OpenCode Desktop 2.6+ 直接加载，无需构建；修改 `gui/*.js` 后在 OpenCode Desktop 中重载插件即可。

如需将新的 `agy` 工具映射为 OpenCode 原生工具卡，请在 [`src/native-tool-map.ts`](./src/native-tool-map.ts) 的 `toolMappings` 中添加条目，并在 [`test/native-tool-map.test.ts`](./test/native-tool-map.test.ts) 补充对应单元测试。

## 贡献、安全与许可

- [CHANGELOG.md](./CHANGELOG.md) — 中英双语版本更新记录
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 开发流程与架构安全不变量
- [SECURITY.md](./SECURITY.md) — 安全模型与漏洞反馈说明
- [MIT License](./LICENSE) © system1970
