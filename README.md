# opencode-antigravity-plugin

[![npm](https://img.shields.io/npm/v/opencode-antigravity-plugin.svg)](https://www.npmjs.com/package/opencode-antigravity-plugin)
[![CI](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml)
[![agy CLI](https://img.shields.io/badge/agy%20CLI-1.6.7-0ea5e9.svg)](https://antigravity.google/docs/ide/extensions/acp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

Use your **Antigravity subscription models** in **OpenCode v2** (Desktop, TUI, and OpenChamber) via Google's official local `agy acp` stdio protocol — ToS-compliant, zero OAuth scraping, cross-model switching, MCP deduplication, mid-turn `steer`, and live quota display.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

## Quick Start

**Prerequisites:** **OpenCode** `>= 2.3.2` (OpenCode Desktop `>= 2.6` for the ACP pill & popover) and a signed-in **Antigravity CLI** (`agy --version`). If OpenCode Desktop launches without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the plugin probes common paths automatically (or set `AGY_BIN=/path/to/agy`).

```bash
opencode plugin add opencode-antigravity-plugin
opencode service restart
```

Or install from GitHub (`opencode plugin add github:AnotiaWang/opencode-antigravity-acp`) or clone into OpenCode's auto-discovered plugins folder (`gui/plugin.toml` is a Psychoscript GUI plugin loaded directly by OpenCode Desktop 2.6+):

```bash
git clone https://github.com/AnotiaWang/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-plugin
opencode service restart
```

Press `Ctrl+R` in OpenCode Desktop if open, then pick a model under **Antigravity (ACP)**.

## ToS Compliance & Auth

This plugin drives **only** Google's official local `agy acp --stdio --disable-telemetry` server (single-process HTTP MCP by default on `agy >= 1.5.26`, with automatic `--process-per-session` fallback on older `agy < 1.5.26`; the same official-harness architecture used by Zed ACP and T3 Code):

- **Zero credential scraping or spoofing:** Never reads OAuth storage, alters `agy` headers, or replays private HTTP endpoints.
- **Thin ACP prompt hygiene:** Clears OpenCode's system prompt to keep outer agent instructions, `AGENTS.md`, the skill catalog, and tool schemas out of `agy`. In **+ Code Mode**, only OpenCode's deduplicated dynamic `core/codemode` catalog and client-attached `api/*` session instructions (e.g. OpenChamber Lead mode, brief, UI guidance, checkout, memory) are forwarded via `agy acp`'s official `_meta.antigravity.systemPrompt.append` channel with incremental mid-session deltas (zero injection in **Pure ACP** or older `agy` binaries without `systemPrompt.append`).
- **Conversation history:** When `agy` already has the conversation, the plugin sends only new input and skips recognized OpenCode summaries. For a fresh session, the plugin reserves space for new messages, the preamble, and instruction updates first. It fills the remainder of a 180,000-byte UTF-8 text budget with history, including summaries. Only history is trimmed. Supported attachments stay with the new messages. Prior tool calls and reasoning are skipped.
  In tests with `agy 1.6.4`, ACP accepted larger inputs, but the model request kept only the first 191,985 bytes of text after the opening `<USER_REQUEST>` tag. The plugin checks the assembled text, including separators and instruction updates. If it exceeds this observed limit even with history removed, the plugin asks you to shorten and resend it. It never splits a request into separate model turns. Binary attachments are excluded from this byte count. Limits can vary across versions.
- **Official `authenticate()`:** Uses `oauth-personal` by default (scrubbing ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` from the child env), auto-selects `gemini-api-key` when `GEMINI_API_KEY` is set, and supports `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform` (`agent-platform` uses `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + ADC).

> Requests run against your real Antigravity account and quota. You are responsible for complying with the [Antigravity Terms](https://antigravity.google/terms) ([FAQ](https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login), [ACP Auth Docs](https://antigravity.google/docs/ide/extensions/acp#authentication), [Community Clarification](https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2)).

## Core Capabilities

### Pure ACP vs Code Mode

Toggle between **+ Code Mode** and **Pure ACP** via `/agy-codemode` or the Desktop popover:

- **+ Code Mode *(default)*:** Attaches the single `oc` Code Mode MCP server (`execute`, `subagent`, etc., marked `antigravity/alwaysLoad: true` so `agy` never demotes them to lazy loading) and dynamically forwards OpenCode's deduplicated `core/codemode` catalog plus client-attached `api/*` session instructions via `_meta.antigravity.systemPrompt.append` (with incremental mid-session deltas for live `api/*` updates and Code Mode catalog changes without recreating active ACP sessions, plus a compact 1-line Code Mode namespace fallback on older `agy` binaries). Automatically shadows overlapping OpenCode built-ins (`read`, `write`, `edit`, `multiedit`, `apply_patch`, `bash`, `shell`, `grep`, `glob`, `ls`, `list`, `webfetch`, `websearch`, `todowrite`, `todoread`, `codesearch`, `question`), directly attached MCP servers (except `401` OAuth-required remotes), and `dedup` duplicates so tools are never double-listed.
- **Pure ACP *(opt-out)*:** Zero bridged Code Mode or OpenCode MCP tools (`mcpServers: []` unless direct passthrough is enabled). Custom non-MCP tools injected by OpenCode plugins or hosts (such as OpenChamber) still relay cleanly (shown as `Pure ACP (+N)` in Desktop) while overlapping OpenCode built-ins remain shadowed.
- **Approval Modes (`/agy-mode`):** Bidirectionally synced via `current_mode_update` — `Turbo` (`--dangerously-skip-permissions`, bypasses `Auto`'s terminal sandbox), `Auto` *(default)*, `Accept edits`, `Ask`, and `Plan`.
  Starting with `agy 1.5.30`, ACP honors saved `allow`, `deny`, and `ask` rules in `settings.json`. Outside Turbo, explicit `autoReview` escalations go through OpenCode's permission checks even for `oc` relay tools.

  `agy` keeps MCP registrations after a session closes. When refreshing tools in the same process, the plugin gives the relay a fresh URL and an unused name (`oc`, `oc2`, `oc3`, etc.). Keep `oc` in `eagerMcpServers`. The plugin routes a call to OpenCode for approval and execution only when both the mounted relay name and the registered tool match.

### MCP Passthrough & Deduplication

Control how OpenCode MCP servers (`local` stdio / `remote` HTTP) attach directly to `agy acp` via `/agy-mcp`, the Desktop popover, or `ANTIGRAVITY_ACP_MCP_MODE` / `mcpPassthroughMode`:

| Mode | Behavior |
| :--- | :--- |
| `off` | Attaches zero OpenCode MCP servers directly to `agy acp`. |
| `manual` *(default)* | Attaches only selected servers (excluded from the `oc` relay to prevent double-injection) and marks servers already active in `agy` with an `in agy` badge. |
| `dedup` | Ideal for **CC Switch** and shared MCP setups. Discovers active and explicitly disabled `agy` global, workspace (`.agents`/`.agent`/`_agents`/`_agent`), and enabled-plugin MCP configs with tiered matching (normalized name → remote URL incl. cross-transport `mcp-remote <url>` → canonical stdio command/args, including bare `agy-node` → `node` fallback on `agy 1.6.5+`). Auto-attaches non-duplicate OpenCode MCPs, skips active duplicates and explicitly `agy`-disabled servers (preventing unwanted backflow while keeping `agy`-disabled servers reachable via Code Mode), keeps `ctx.mcp` read-only, and filters active `agy` duplicates and direct `<server>_*` tools out of the `oc` relay. |
| `all` | Attaches all enabled OpenCode MCP servers directly regardless of `agy` duplicates (excluding them from the `oc` relay). |

Remote HTTP MCP tool schemas (alongside `oc` relay schemas) are automatically sanitized for Gemini compatibility through the plugin's authenticated local loopback proxy, stripping invalid empty `enum` entries and backfilling missing `items` on `type: "array"` parameters while streaming non-`tools/list` traffic transparently.

The proxy forwards the client's `User-Agent` unless the server config sets one. Workspace discovery stops at the nearest Git (`.git`) or Jujutsu (`.jj`) root, parses JSONC/UTF-8 BOM configs (comments and trailing commas), reads Agent Plugins 1.0/1.1 `mcp.json` manifests with `com.google.antigravity/mcp_config.json` overlays, and confines workspace symlinks inside the canonical repository root while keeping trusted global plugins working.

For compatibility with `agy 1.6.4`, use HTTP(S) URLs with ASCII hostnames, no embedded credentials and no empty port. Invalid endpoints are skipped for direct passthrough and cannot hide host tools as active duplicates. Explicit disables still apply. Workspace and `plugin_data` plugin manifests must stay inside their respective plugin directories. The proxy skips malformed, oversized and transport-managed request headers. If a tool's `required` list references an undeclared property, the plugin warns and leaves the schema intact for `agy` to validate.

> On `agy >= 1.5.26`, client-configured direct MCP servers load lazily through `call_mcp_tool` by default (opt specific mounted servers into eager schema loading via `eagerMcpServers` / `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS`, or all via `forceAllToolsEager`). On older `agy < 1.5.26`, direct MCPs share a ~20k-token eager schema budget — prefer `dedup` or `manual` to avoid duplicates and dropped tools.

### Mid-Turn `steer` Support

Enabled by default (`ANTIGRAVITY_ACP_STEER=0` or `options.steer: false` to disable). If you steer during ACP startup, authentication, or model selection, the plugin lets OpenCode combine the original request and the follow-up before sending them to the model. If you withdraw the follow-up or switch it back to `queue` during startup, the original request proceeds as usual.

During a turn, `steer` waits for foreground tools, relayed calls, approvals, and questions to finish (including an `ask_question` approval that arrives before the tool notification), returning Code Mode results and question answers first. While waiting, you can withdraw the follow-up or switch it to `queue`.

For ordinary single-agent turns, the plugin cancels the in-flight generation (`session/cancel`) and continues on the same live ACP session so your follow-up takes effect immediately without waiting for the current thinking or reply step to finish (a second distinct `steer` while waiting for a foreground tool cancels immediately). When a relayed MCP tool returns together with a follow-up user message on `agy 1.5.0+`, the plugin dispatches the follow-up `session/prompt` before releasing the HTTP tool response so `agy` reads both in a single step.

When native async work is active — in-flight detached background `bash` commands, `schedule` / `swarm_wait`, per-turn `invoke_subagent` / `send_message` / `run_workflow` / `post_message` / active `swarm` calls, or live cross-turn `/swarm` workers — `agy 1.5.0+` automatically switches to native `session/prompt` steering without sending `session/cancel`, keeping background tasks, subagents, and `/swarm` workers alive even across repeated steers. When a foreground `bash` command detaches to the background while a steer is waiting, the turn flips to native steering automatically; once background tools complete or all `/swarm` workers are killed, subsequent steers revert to fast cancellation. When switching models or thinking levels under native steering, the follow-up waits for the current prompt to finish before applying the new target. Use **Stop** to cancel an active turn.

On older or unidentified `agy` versions (`< 1.5.0`), native child delegation and live `/swarm` workers defer follow-ups until turn end, while passive waits and ordinary turns remain cancellable.

With `steer` disabled, follow-ups received alongside tool results wait for the current request to finish normally. Recognized OpenCode notifications also wait when they arrive on their own.

### Quota Display (`/agy-usage`)

Inspect live subscription limits at **0 turns and 0 tokens**: on `agy >= 1.5.31`, `/agy-usage` calls ACP's built-in `/usage` command directly when the thread has an idle live ACP session (showing live session context, cumulative tokens, and refreshed quota without spawning another CLI process), and falls back to `agy usage --json` (agy 1.5.22+; older versions fall back to `agy -p "/usage" --output-format json --print-timeout 15s`) when busy, idle-unstarted, or used by the Desktop popover. Concurrent checks share one request, results are cached for 90s (cleared on `/agy-reset` and `/agy-reload`), and there is no background polling.

- Run `/agy-usage` (or `/agy-usage refresh`) in OpenCode Desktop, TUI, or OpenChamber.
- `/agy-usage context` shows the observed summary source, native checkpoint, pending compaction, deferred summary link, handoff sizes and last text size. It reads local session state without starting `agy`, checking quota or displaying message text. After a reload, some fields can be unknown.
- Open the Desktop **`ACP`** popover for lazy-loaded 5h & weekly remaining bars, reset countdowns, low-quota highlights (`<= 20%` warning, `<= 10%` critical), and your plan tier (from ACP metadata).
- Only percentage balances get bars and low-quota alerts. Counts show as `8 remaining` or `0 remaining`; missing or disabled limits show `Unavailable` or `Disabled`.
- For shared pools without individual limits, the command and Desktop popover show the group name and any description supplied by `agy`.

### Forks and questions

- **Fork:** `agy 1.5.28+` can branch after an earlier completed turn. The plugin checks the live parent and the copied turn's checkpoint before sending its ACP message ID. If the boundary cannot be verified, only the copied text is handed off. A historical fork never retries as a full copy of the parent.
- **Questions & MCP elicitations:** When OpenCode exposes session forms and the `question` tool is enabled, `ask_question` uses structured replies for single choice, multiple choice and typed text (older hosts and failed form creation fall back to the `question` tool), and general MCP form elicitations (`string`, `number`, `integer`, `boolean`, `enum`/`oneOf`/`anyOf`, and multi-select `array` schemas) render natively via OpenCode session forms and safely decline on hosts without form support. Dismissing a form cancels the request.
- **Thinking effort:** Without an explicit variant, `agy 1.5.31+` receives the base model family ID so `agy` honors each family's server-configured default reasoning effort and saved per-family choice (older `agy` falls back to the discovered default). Selecting an explicit variant always overrides it.

### Desktop GUI, Native Tools & Safety

- **`ACP` pill & popover:** Pre-warms `agy acp` on model selection (`Standby` → `Starting...` → `Connected`), exposing approval/ACP/MCP controls, lazy quota bars, and model reload via OpenCode Desktop's Psychoscript GUI API (`gui/plugin.toml`, Desktop 2.6+) without affecting other providers.
- **Dynamic models, multimodal input & thinking variants:** Discovers live models and per-model reasoning efforts (`low`, `medium`, `high`, `xhigh` where supported) from `agy acp` (6h cache; `/agy-reload` forces refresh). Forwards image attachments natively on all versions plus inline audio (`audio/*`) and embedded video (`video/*`) / PDF (`application/pdf`) attachments on `agy >= 1.5.27` (with graceful text fallback on older `agy` and non-retryable handling for `-32602`, `INVALID_ARGUMENT`, empty/zero-duration video, or unsupported/oversized media errors).
- **Native tool cards & prompts:** Maps known `agy` tools (`run_command`, `read_file`, `write_to_file`, `edit_file`, `grep_search`, `find_by_name`, `list_dir`, `read_url_content`, `search_web`, etc.) to native OpenCode cards (`bash`, `read`, `write`, `edit`, `grep`, `glob`, `list`, `webfetch`; disable with `ANTIGRAVITY_ACP_NATIVE_TOOLS=off`). Bridges `ask_question` and approvals to OpenCode's native UI.
- **Multi-edit (agy 1.5.22+):** One edit card retains every replacement and the final patch. OpenChamber and Desktop approvals include all proposed changes under the existing `antigravity.edit` permission. OpenCode TUI's permission prompt does not render diffs for namespaced actions.
- **Subagent delegation & native progress:** In `+ Code Mode`, the plugin steers general delegation toward OpenCode's native `subagent` (`mcp_oc_subagent`) for full live child-session UI and cancellation, reserving `agy`'s native `invoke_subagent` for Antigravity-specific capabilities (`research`, `image-generator`, `workspace: "branch"`, `send_message`). When `invoke_subagent` is used (in Pure ACP or for native capabilities), a completed card acknowledges dispatch and the plugin incrementally watches `agy`'s documented `transcript.jsonl` to stream child step numbers, tool names, and completion into the reasoning view; if transcripts are unavailable, the parent still returns its answer normally.
- **Lifecycle & usage:** Tracks live token/context usage, runs auto-titling locally without burning ACP turns, auto-adds OpenCode worktrees via negotiated per-session `additionalDirectories` (with `--add-dir` spawn baseline/fallback), supports native `session/fork` (`agy 1.5.23+`) and `session/resume` across directory moves (`agy 1.6.1+`) with plain-text handoff fallback, and tears down child processes on session delete/reload (plugin reloads grant in-flight turns a bounded grace window to finish naturally).
  The `agy` 1.5.22 headless workflow accounting fix does not extend to ACP: per-turn token usage can still exclude `run_workflow` workers.
- **Long-running context usage:** The plugin reads the local `agy` conversation database in read-only mode to match tool call IDs to model generations. When verified, `native.contextUsage` on the tool records `generationIndex` and `used` (uncached input + cache reads). Parallel tools share a measurement; don't sum them. Tool results count when sent in the next model request. Internal `agy` calls update ACP state live. OpenCode checks compaction at relay and turn boundaries.
- **Streaming usage fallback (`agy 1.5.30+`):** When local usage rows are unavailable, the bridge differences consecutive `turnUsage` snapshots to recover the latest model input and sum newly generated output, including at relay boundaries and during `steer`. The cumulative token total is not the current context size.
- **Native compaction:** `agy` manages its own context. When the ACP session is idle and its history matches OpenCode's, foreground compaction (including manual compaction) can use the summary from `agy`'s built-in `/compact` (`agy >= 1.3.5`). A summary already supplied by another plugin takes precedence. If `/compact` is unavailable, the plugin can start a fresh session with a text handoff once OpenCode applies the summary.
- **Local fallback:** When OpenCode needs a foreground summary before `agy` can compact, the plugin can save a text excerpt of up to 24,000 characters without an extra model call. Both this excerpt and the fresh-session handoff reserve space for the previous summary, user messages and related quotes, assistant replies, and other context. Long entries may lose their middle; retained messages stay in order.
- **Background compaction:** OpenCode can cache a summary and add intervening messages when it applies the checkpoint. `agy /compact` changes the native context immediately. The plugin preserves background summaries supplied by earlier plugins. Otherwise it skips confirmed ACP precomputation and waits for foreground compaction. Messages already in the native session stay there without being replayed.
- **Mid-turn compaction:** If OpenCode applies a summary mid-turn, the plugin keeps the request running, returns tool results by call ID, and defers native compaction until the session is idle or just before the next request. To avoid repeated compaction, it temporarily reports zero input for the old window. Live occupancy, output and reasoning remain available.
- **Deferred summary reuse:** If a local checkpoint is followed directly by the reply that finished the same native turn, a later text handoff or foreground compaction can use the native summary for that pair. Newer messages follow in order. The plugin verifies the draft, message IDs, reply and native checkpoint before reuse. It keeps only a temporary association and reads the summary from the original trajectory. Edits, missing evidence, reset or reload leave the visible history in place. The previously saved OpenCode summary stays unchanged.
- **Compaction confirmation:** When the native checkpoint index is readable, `/compact` must advance it before the plugin clears usage or resets instruction delivery. A completed automatic checkpoint also satisfies a pending request. When the initial index is unavailable, the plugin retains its command-completion fallback and skips summary reuse.
- **Background commands:** A confirmed background `run_command` lets relays proceed; `running_in_background` acknowledges detachment, not a successful exit.
- **Per-pool circuit breaker & non-retryable guards:** Halts on attempt #1 for `429`/`RESOURCE_EXHAUSTED`/quota-exhaustion (`Individual` / `Third-party quota reached`, 5-hour limits)/`403`/`PERMISSION_DENIED`, suppresses OpenCode retry loops (including content-safety blocks, location/account/license model rejections, and TLS certificate errors without falsely tripping 60s pool cooldowns), and trips a persisted 60s cooldown per quota pool (`claude-gpt`, `gemini`, `other`) — or `global` on `403`/`PERMISSION_DENIED` — keeping unaffected pools usable immediately.
- **Optional preamble & tool diagnostics:** Put a first-prompt note in `~/.config/opencode/antigravity-acp-preamble.md` (substitutes `{{SESSION_ID}}` and `{{DIRECTORY}}`, delivered once per session across reloads; see [example](./examples/antigravity-acp-preamble.example.md)). Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` for redacted JSONL tool-shape logging.

## Slash Commands

| Command | Clients | Description |
| :--- | :--- | :--- |
| `/agy-mode [turbo\|auto\|accept-edits\|ask\|plan]` | Desktop, TUI, OpenChamber | Show or switch the ACP approval mode. |
| `/agy-codemode [on\|off]` | Desktop, TUI, OpenChamber | Show or toggle `+ Code Mode` vs `Pure ACP`. |
| `/agy-mcp [list \| mode <off\|manual\|dedup\|all> \| off \| manual \| dedup \| all \| on <name> \| off <name> \| toggle <name> \| clear]` | Desktop, TUI, OpenChamber | Inspect or configure direct MCP passthrough and deduplication. |
| `/agy-usage [refresh\|force]` | Desktop, TUI, OpenChamber | Show live session usage + refreshed quota via ACP `/usage` (`agy 1.5.31+` on idle live sessions) or 5h & weekly quota bars (0 tokens); `refresh`/`force` bypasses the 90s cache. |
| `/agy-usage context` | Desktop, TUI, OpenChamber | Show local compaction, handoff and input diagnostics. |
| `/agy-reload` | Desktop | Force live model & reasoning-effort discovery and reload providers. |
| `/agy-reset` | Desktop | Dispose and reset the active Antigravity ACP session for the current thread. |

## Configuration

Set via OpenCode plugin `options` in `opencode.json` or environment variables (**env vars take precedence**):

| Environment Variable | `opencode.json` Option | Default | Behavior |
| :--- | :--- | :--- | :--- |
| `ANTIGRAVITY_ACP_TURBO` *(alias: `ANTIGRAVITY_ACP_DANGEROUSLY_SKIP_PERMISSIONS`)* | `turbo` *(alias: `dangerouslySkipPermissions`)* | `false` | `1`/`true` starts in `Turbo` mode (`--dangerously-skip-permissions`, bypasses `Auto` sandbox). |
| `ANTIGRAVITY_ACP_SANDBOX` | `sandbox` | `false` | `1`/`true` passes `--sandbox` to `agy acp`. |
| `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` | `processPerSession` | `false` | `1`/`true` forces `--process-per-session` even on `agy >= 1.5.26` (legacy `agy < 1.5.26` falls back automatically when HTTP MCP is needed). |
| `ANTIGRAVITY_ACP_STEER` | `steer` *(alias: `steerEnabled`)* | `true` | `0`/`false`/`off` disables mid-turn delivery. Follow-ups wait for the current request to finish. |
| `ANTIGRAVITY_ACP_NATIVE_FORMS` | `nativeForms` | `true` | Set to `0` or `false` to relay questions through the `question` tool instead of the session form API. |
| `ANTIGRAVITY_ACP_ADD_DIRS` | `extraDirs` *(alias: `addDirs`)* | `[]` | Extra `--add-dir` paths (`PATH`-delimited env var or array; OpenCode worktrees auto-included). |
| `ANTIGRAVITY_ACP_MCP_MODE` | `mcpPassthroughMode` *(alias: `mcpMode`)* | `"manual"` | Direct MCP mode: `off` (`none`), `manual`, `dedup` (`unique`, `auto`), or `all` (`*`). |
| `ANTIGRAVITY_ACP_MCP_SERVERS` | `passthroughMcpServers` *(alias: `mcpServers`)* | `[]` | Allowlist for `manual` mode (comma-separated or array; accepts single-token shorthands `dedup`, `*`/`all`, `off`). |
| `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS` | `eagerMcpServers` | `[]` | Mounted MCP server names passed via `_meta.antigravity.eagerMcpServers` to opt into eager tool schemas on `agy >= 1.5.26` (comma-separated or array). |
| `ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER` | `forceAllToolsEager` | `false` | `1`/`true` passes `_meta.antigravity.forceAllToolsEager: true` on `session/new`, `session/resume`, and `session/fork`. |
| `ANTIGRAVITY_ACP_CONTEXT_LIMIT` | `contextLimit` *(alias: `modelContextLimit`)* | `1048576` | Default model context window in tokens (accepts positive integers or strings like `"200k"`, `"1m"`, `"128_000"`). |
| `ANTIGRAVITY_ACP_CONTEXT_LIMITS` | `contextLimits` *(alias: `modelContextLimits`)* | `{}` | Per-model or `*`-wildcard context limits (exact ID > most-specific wildcard > `contextLimit` > `1048576`). Env accepts JSON or `pattern=value` pairs (e.g. `claude-*=200k,gemini-*=1m`) and merges over options. |
| `ANTIGRAVITY_ACP_OUTPUT_LIMIT` | `outputLimit` *(alias: `modelOutputLimit`)* | `65536` | Default max output tokens per model (same number/`k`/`m` format). |
| `ANTIGRAVITY_ACP_OUTPUT_LIMITS` | `outputLimits` *(alias: `modelOutputLimits`)* | `{}` | Per-model or `*`-wildcard output limits (same matching and merge semantics as `contextLimits`). |
| — | `defaultMode` | `"auto"` | Initial approval mode (`turbo`, `auto`, `accept-edits`, `ask`/`default`, `plan`); `"turbo"` when `turbo` is true. |
| `AGY_BIN` | — | auto | Explicit path to the `agy` binary. |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | — | auto | Select `oauth-personal`, `oauth-business`, `gemini-api-key` or `agent-platform`. On `agy` versions offering only unified Google sign-in (including 1.5.29), `oauth-business` automatically uses `oauth-personal`. |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | — | on | `off` restores legacy `acp_<name>` tool names and raw inputs. |
| `ANTIGRAVITY_ACP_PREAMBLE` | — | on (if file exists) | `off` disables the optional preamble. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | — | `~/.config/opencode/antigravity-acp-preamble.md` | Custom preamble path (64 KiB file limit, 4,000-char rendered cap). |
| `ANTIGRAVITY_ACP_RELOAD_GRACE_MS` | — | `30000` | Grace window in milliseconds for in-flight ACP turns/tools to finish naturally on plugin reload; `0` restores immediate cancellation. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | — | off | `1` enables redacted JSONL native tool-shape logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | — | `<tmpdir>/antigravity-acp-toolcalls.jsonl` | Custom output path for tool-shape debug logs. |

Example per-model context limits in `opencode.json`:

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

## Troubleshooting

- **`agy` not found:** Confirm `agy --version` works in your shell, or export `AGY_BIN=/path/to/agy`.
- **Auth or `/agy-usage` errors:** Run `agy` once to sign in, then retry `/agy-usage refresh`. If `GEMINI_API_KEY` is exported alongside a personal login, set `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal`.
- **60s cooldown active:** Quota errors cool down only that model's pool (`claude-gpt`, `gemini`, or `other`) — switch to another pool to continue immediately, or wait 60s.
- **Duplicate or missing MCP tools:** Use `/agy-mcp dedup` (especially with CC Switch) to skip servers already active or disabled in `agy`; on `agy >= 1.5.26` direct client MCPs load lazily by default (set `ANTIGRAVITY_ACP_EAGER_MCP_SERVERS` for servers you want loaded eagerly).
- **Stale models or wedged session:** Run `/agy-reload` to refresh models, or `/agy-reset` to restart the current ACP session.
- **Missing input after compaction or plugin reload:** If message IDs or attachment data are missing, the plugin may be unable to recover your full input from a summary. If prompted, resend the message with its attachments. A reload or an early stop can leave a follow-up unsent even if the tool finished. Check the tool result first, then resend only the missing input.

## Development

```bash
bun install
bun run typecheck
bun test
```

The Desktop GUI part in [`gui/`](./gui) is loaded directly by OpenCode Desktop 2.6+ with no build step; edit `gui/*.js` and reload the plugin in OpenCode Desktop.

To map another `agy` tool to a native OpenCode card, add an entry to `toolMappings` in [`src/native-tool-map.ts`](./src/native-tool-map.ts) and a matching test in [`test/native-tool-map.test.ts`](./test/native-tool-map.test.ts).

## Contributing, Security & License

- [CHANGELOG.md](./CHANGELOG.md) — bilingual release history
- [CONTRIBUTING.md](./CONTRIBUTING.md) — development workflow and safety invariants
- [SECURITY.md](./SECURITY.md) — security model and vulnerability reporting
- [MIT License](./LICENSE) © system1970
