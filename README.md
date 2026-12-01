# opencode-antigravity-plugin

[![npm](https://img.shields.io/npm/v/opencode-antigravity-plugin.svg)](https://www.npmjs.com/package/opencode-antigravity-plugin)
[![CI](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/AnotiaWang/opencode-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Use your **Antigravity subscription models** inside **OpenCode Desktop & CLI** through Google's official local `agy acp` stdio protocol — seamless cross-model & same-process model switching via plain-text-only handoff, Code Mode by default, with Pure ACP opt-out.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio --process-per-session --disable-telemetry` Agent Client Protocol server installed by Google. It never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community ToS clarification: https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

- **Consumer default (`oauth-personal`):** thin personal Google sign-in via your local `agy` CLI. After `initialize`, the plugin calls official `authenticate` with `{ methodId: "oauth-personal" }`. Use this for normal personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`), the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP. Benign already-authenticated responses are ignored so cached/env auth keeps working.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses, that pattern routinely triggers abuse bans.

This plugin follows the same official-harness architecture used by tools like **T3 Code** and **Zed ACP**:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-plugin` (Code Mode default, Pure ACP opt-out) |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol (`agy acp --stdio --process-per-session --disable-telemetry`) |
| **Prompt injection** | Raw outer-harness system prompts / tool schemas leak upstream | Zero system injection — `input.system = []`, no `<workspace_tools_bridge>` / `<workspace_context>` (tool schemas never injected; `input.tools` reduced to `question` in Pure ACP opt-out, allowlist preserved in Code Mode default only for `mcp_oc_*` round-trips). The [optional preamble](#optional-preamble) is a user-supplied prompt block, not a system prompt. |
| **History replay** | Replays foreign model turns verbatim (incl. tool calls) | Never replays tool/reasoning state — cross-model switches send a plain-text-only handoff (`[Historical user/assistant]`, 16k cap) + latest prompt |
| **429 / Quota error handling** | Often retries repeatedly in tight loops | Fail-fast circuit breaker halts on attempt #1 and trips a 60s persisted cooldown |

---

## Features

- **Seamless cross-model & fast same-process switching (T3-Code-style `create_with_handoff`):** switch freely between Antigravity ACP and normal OpenCode models—or between different Antigravity models on the same `agy acp` process—in the same session with no lock-outs and no lost context. By default, the normal ACP-to-ACP flow sends only the raw latest human prompt + image attachments via `buildThinAcpPromptBlocks`. Switching models or returning from normal-model turns starts a fresh `agy acp` session (`session/new`) and restores the earlier conversation via a plain-text-only handoff (`buildTextOnlyHandoffPromptBlocks`: ONLY `[Historical user]` / `[Historical assistant]` text, 16k cap, dropping all reasoning, tool calls, tool results, schemas, todos, approvals) followed by the latest prompt. No tool/reasoning replay, ever. Toggling ACP modes reconnects automatically with the same seamless restore.
- **Code Mode by default + Pure ACP opt-out:** attaches only the single `oc` Code Mode MCP server (`execute`, `subagent`, etc.) without injecting tool schemas (switch via the ACP popover: `+ Code Mode` vs `Pure ACP`). Pure ACP opt-out uses `mcpServers: []` (zero bridged MCPs, 100% native `agy acp`).
- **Native tool cards:** known `agy` tools use [OpenCode display names and fields](#native-tool-names) in either ACP mode; `agy` still executes them.
- **Accurate token & context usage reporting:** tracks live `usage_update` context size and per-turn token usage (preserving usage on interrupts and isolating turns cleanly).
- **Robust process & session lifecycle:** process-group teardown, stdio guards, prompt deadlines and `AbortSignal` cancellation, plus session-scoped cleanup when OpenCode sessions are deleted.
- **Explicit ACP `authenticate()` + oauth env scrub:** after `initialize`, the bridge calls official `authenticate` (`oauth-personal` by default, `gemini-api-key` when `GEMINI_API_KEY` is set, or `ANTIGRAVITY_ACP_AUTH_METHOD` override), ignoring benign already-authenticated errors. When spawning `agy acp` for `oauth-personal`, ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide with the personal login (kept for `gemini-api-key` / `agent-platform`).
- **Dynamic Live Model & Reasoning Effort Discovery:** Queries `agy acp` (`session/new` `configOptions` + `models.availableModels`), caches the catalog in OpenCode plugin storage (6h TTL, deduplicated across open workspaces), and exposes all models with their individual reasoning efforts (`low`, `medium`, `high`, `xhigh` where supported) without family-collapsing in OpenCode Desktop (`/agy-reload` busts stale language-model caches on reload).
- **Mid-turn `steer` support (default on):** sending a steered follow-up while Antigravity is busy waits for any in-flight native or relayed tool call to finish cleanly (or cancels immediately on a second steer), sends `session/cancel`, closes the turn cleanly (`stop`/`steered`), and continues on the same live ACP session with completed tool context preserved. Also delivers trailing steer messages cleanly at Code Mode / `ask_question` boundaries without mutating tool output (`ANTIGRAVITY_ACP_STEER=off` or `options.steer: false` disables mid-turn steer cancellation).
- **Zero Impact on Normal OpenCode Usage:** `McpRelayServer` (only used for Code Mode) and `agy acp` processes start lazily only when an `antigravity-acp/*` model is invoked. Normal OpenCode providers keep full Code Mode and prompt/response paths untouched.
- **Native OpenCode Desktop Controls & Slash Commands:** Compact `ACP` composer popover for switching Approval Modes (`Turbo`, `Auto`, `Accept edits`, `Ask`, `Plan`), ACP modes (`+ Code Mode` vs `Pure ACP`), Direct MCP passthrough, viewing live Antigravity quota bars (5h & weekly limits per model pool, plan tier, reset countdowns — lazy-fetched when opened via official `agy -p "/usage" --output-format json` at 0 token cost with single-flight + 90s caching), or refreshing models (`/agy-reload`). `/agy-reset` stays available as a background slash command, and `/agy-usage`, `/agy-mode`, `/agy-codemode`, `/agy-mcp` work across OpenCode Desktop, TUI, and OpenChamber. Selecting an Antigravity model pre-warms `agy acp` in the background, so the status pill moves `Standby` → `Starting...` → `Connected` before you even send the first message.

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries.
2. **Zero outer-harness injection:** Outer `system` instructions are always cleared (`input.system = []`) for ACP models. Pure ACP opt-out reduces `input.tools` to OpenCode's `question` tool, used only to answer `ask_question`; the Code Mode default preserves the `input.tools` allowlist only so `mcp_oc_*` round-trips are permitted (tool schemas are never injected either way). No `appendSystemPrompt` is ever passed to `session/new` / `session/resume`. By default, `session/prompt` contains the latest human prompt and attachments, with a plain-text history handoff when needed. A user can explicitly supply an [optional preamble](#optional-preamble) for the first prompt.
3. **No tool/reasoning replay:** Cross-model switches carry over ONLY plain-text `[Historical user]` / `[Historical assistant]` turns (16k cap). Reasoning, tool calls/results, schemas, todos, and approvals are dropped — Antigravity always owns a clean native session after a switch.
4. **Fail-fast attempt-1 circuit breaker:** Detects upstream API/quota errors (`RESOURCE_EXHAUSTED`, `code 429`, `code 403`, `PERMISSION_DENIED`, `API error (attempt N)`), cancels/kills `agy acp` immediately, trips a persisted 60-second cooldown, and suppresses automatic replay after server restarts.
5. **Clean plugin disable / reload:** Disposing mid-turn terminates the AI SDK stream cleanly without emitting retryable error chunks so OpenCode doesn't enter retry loops.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine.
- **GUI surface stability:** The Desktop popover uses OpenCode v2's `gui-experimental` API (`@opencode/plugin/gui`), which is marked experimental by OpenCode and may evolve in future OpenCode releases.

---

## Prerequisites

1. **OpenCode** `>= 2.3.2`
2. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work)
   - If OpenCode Desktop launches from a GUI menu without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the plugin automatically probes common install paths and also supports setting `AGY_BIN=/path/to/agy`.

---

## Installation

### Option 1: Install via OpenCode CLI (Recommended)

```bash
opencode plugin add opencode-antigravity-plugin
opencode service restart
```

*(You can also install directly from GitHub via `opencode plugin add github:AnotiaWang/opencode-antigravity-acp`.)*

### Option 2: Clone into OpenCode's Auto-Discovered Plugin Folder

OpenCode v2 automatically discovers local plugins placed under `~/.config/opencode/plugins/` (no build step required — the compiled `dist/gui-experimental.cjs` bundle is included):

```bash
git clone https://github.com/AnotiaWang/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-plugin
opencode service restart
```

After restarting the OpenCode service, press `Ctrl+R` in OpenCode Desktop (if already open) and select any model under **Antigravity (ACP)** in the model picker.

---

## Controls & Slash Commands

When an **Antigravity (ACP)** model is active, an **`ACP`** pill appears above the composer in OpenCode Desktop (and cross-client slash commands work across OpenCode Desktop, OpenCode TUI, and OpenChamber):

- **Approval mode (bidirectionally synced via `current_mode_update`):**
  - `Turbo` — Launches `agy acp` with `--dangerously-skip-permissions` and keeps `agy` out of `auto` mode so the terminal sandbox is not auto-enabled.
  - `Auto` — Approves edits and shell commands automatically.
  - `Accept edits` — Approves file edits; prompts before shell commands.
  - `Ask` — Prompts before file edits and shell commands.
  - `Plan` — Creates a plan before executing changes.
- **Tool bridge & Direct MCP passthrough:**
  - `+ Code Mode` *(default)* — Attaches the single `oc` Code Mode MCP server *(reconnects automatically with conversation preserved; no tool schemas injected; duplicates of native `agy` tools like `read`/`edit`/`bash`/`webfetch`/`websearch`/`todowrite` and directly passed-through MCP servers are automatically excluded from `oc` so tools are never double-injected)*.
  - `Pure ACP` — Zero bridged Code Mode or OpenCode MCP tools (`mcpServers: []` unless direct passthrough is enabled); any custom non-MCP tools injected by OpenCode plugins or hosts such as OpenChamber still relay cleanly when present.
  - **Direct MCP passthrough & deduplication (`off` / `manual` / `dedup` / `all`):** Control how OpenCode MCP servers (`local` stdio or `remote` HTTP) attach directly to `agy acp` via `/agy-mcp`, the Desktop popover, or config (`ANTIGRAVITY_ACP_MCP_MODE` / `mcpPassthroughMode`):
    - `manual` *(default)* — Only explicitly selected servers attach directly (and are excluded from the `oc` relay to prevent double-injection); duplicates already active in `agy` are flagged with an `in agy` badge.
    - `dedup` — Automatically attaches all enabled OpenCode MCPs **except** those matching an active `agy` MCP server (discovered live across global/workspace/enabled-plugin `mcp_config.json` files and matched by normalized name, remote URL including cross-transport `mcp-remote <url>`, or stdio command/args). When Code Mode is enabled, `dedup` also filters both duplicate `agy` `<server>_*` tools and directly attached `<server>_*` tools out of the `oc` relay while keeping `execute`/`search`/`subagent`/`question` intact.
    - `all` — Attaches all enabled OpenCode MCP servers directly regardless of `agy` duplicates (excluding them from the `oc` relay to prevent double-injection).
    - `off` — Attaches zero direct OpenCode MCP servers.
    *(Note: `agy acp` shares a ~20k-token eager schema budget across direct MCPs, so prefer `dedup` or `manual` to avoid hitting the cap.)*
- **Quota display (zero turns, zero tokens):**
  - The Desktop `ACP` popover includes a compact **Quota** section showing your plan tier (when reported by `agy acp`), per-pool 5h & weekly remaining bars, reset countdowns, low-quota highlights (`<= 20%`), and a manual **Refresh** button. Quota is fetched lazily only when you open the popover or run `/agy-usage` (no background polling), backed by `agy -p "/usage" --output-format json` with single-flight deduplication and a 90s cache.
- **Actions & Slash commands:**
  - `/agy-usage [refresh | force]` — Display Antigravity subscription quota (plan tier, model pools, 5h & weekly remaining %, visual bars, and reset times) without consuming LLM tokens; pass `refresh` or `force` to bypass the 90s cache (Desktop, TUI, OpenChamber).
  - `/agy-mode [turbo|auto|accept-edits|ask|plan]` — Show or switch approval mode (Desktop, TUI, OpenChamber).
  - `/agy-codemode [on|off]` — Show or toggle `+ Code Mode` vs `Pure ACP` (Desktop, TUI, OpenChamber).
  - `/agy-mcp [list | mode <off|manual|dedup|all> | off | manual | dedup | all | on <name> | off <name> | toggle <name> | clear]` — Inspect or configure direct OpenCode MCP passthrough and deduplication (Desktop, TUI, OpenChamber).
  - `/agy-reset` — Disposes and resets the active Antigravity ACP session for the current session (Desktop).
  - `/agy-reload` — Forces live model & reasoning-effort discovery from `agy acp` and reloads providers (Desktop).

---

## Native tool names

Known `agy` tool calls show as native OpenCode cards by default. Only the displayed names and inputs change: `agy` still executes the tools and handles permissions. Unknown names with no recognized kind fall back to `acp_<name>` with raw inputs. Set `ANTIGRAVITY_ACP_NATIVE_TOOLS=off` to use legacy names and raw inputs for all native calls.

| `agy` tool names | Fallback ACP kind | OpenCode name | Example fields |
| :--- | :--- | :--- | :--- |
| `run_command`, `execute` | `execute` | `bash` | `CommandLine` → `command`, `toolSummary` → `description` |
| `read_file`, `view_file` | `read` | `read` | `Path` → `filePath` |
| `write_to_file` | `edit` with `CodeContent` or `content` | `write` | `TargetFile` → `filePath`, `CodeContent` → `content` |
| `edit_file`, `replace_file_content`, `multi_replace_file_content` | `edit` | `edit` | `Path` → `filePath`, `Target` → `oldString`, `Replacement` → `newString` |
| `grep_search`, `search` | `search` | `grep` | `Query` → `pattern`, `SearchPath` → `path` |
| `find_by_name` | — | `glob` | `Pattern` → `pattern`, `SearchDirectory` → `path` |
| `list_dir` | — | `list` | `DirectoryPath` → `path` |
| `read_url_content`, `search_web` | `fetch` | `webfetch` | `Url` → `url` |

Names take precedence over fallback kinds. Multi-edit cards map the first replacement chunk. If any required field is missing, the call falls back to `acp_<name>` with the raw input unchanged. Execution is unchanged.

### Add support for another agy tool

1. Add one row to `toolMappings` in [`src/native-tool-map.ts`](src/native-tool-map.ts): list the `agy` name(s), the OpenCode `toolName`, and aliases for each display field. Add a fallback `kind` only if it reliably identifies that shape.
2. Add one case to `examples` in [`test/native-tool-map.test.ts`](test/native-tool-map.test.ts) with a representative, sanitized input and the expected display fields. Run `bun test test/native-tool-map.test.ts`.

## Optional preamble

The zero-system-injection default is unchanged. To opt in, create `~/.config/opencode/antigravity-acp-preamble.md` under your home directory or point `ANTIGRAVITY_ACP_PREAMBLE_FILE` to another file. No preamble is sent unless the selected file exists, is readable, and renders to nonblank text. An override does not fall back to the default file. `ANTIGRAVITY_ACP_PREAMBLE=off` disables both paths.

The preamble is a separate text block at the start of the first prompt to a new ACP session, before any handoff history and the latest user message. It is not resent on follow-ups. The delivered marker is persisted per session, so a plugin reload neither skips a warmed session's first preamble nor repeats an already-delivered one. The bridge substitutes `{{SESSION_ID}}` (the OpenCode session ID) and `{{DIRECTORY}}` (the session's working directory). It omits lines matching internal OpenCode control signatures, ignores files larger than 64 KiB, and caps the rendered text at 4,000 characters.

The rendered text goes to the model, including any substituted values. Include only information you intend to share. See the [generic example](https://github.com/system1970/opencode-antigravity-acp/blob/main/examples/antigravity-acp-preamble.example.md).

## Debugging tool shapes

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` to log native tool shapes as JSON Lines. The bridge attempts one write per exact `agy` name/kind pair per plugin process and prints one warning to stderr when logging is enabled. Logged values are redacted (home directory path → `~`, email addresses → `<email>`, and token-like strings → `<redacted>`) before individual strings are truncated to 300 characters. Logging is off unless explicitly enabled; the output path alone does not enable it.

**Privacy:** Redaction is best-effort and the log can still contain command and file snippets. Keep it private and review it before sharing any excerpt. The bridge skips files it cannot open safely.

### Plugin options & environment variables

Most runtime options can be configured either via OpenCode plugin `options` in `opencode.json` (`turbo`, `sandbox`, `steer`, `extraDirs`, `mcpPassthroughMode`, `passthroughMcpServers`, `defaultMode`) or via environment variables (environment variables take precedence when set).

| Variable | Plugin option | Behavior |
| :--- | :--- | :--- |
| `ANTIGRAVITY_ACP_TURBO` | `turbo` | Off by default; `1`/`true` starts sessions in `Turbo` mode (`--dangerously-skip-permissions`, avoids `auto` sandbox). |
| `ANTIGRAVITY_ACP_SANDBOX` | `sandbox` | Off by default; `1`/`true` passes `--sandbox` to `agy acp`. |
| `ANTIGRAVITY_ACP_STEER` | `steer` | On by default; `0`/`false`/`off` disables mid-turn `steer` cancellation (queued messages wait for turn completion). |
| `ANTIGRAVITY_ACP_ADD_DIRS` | `extraDirs` | Additional workspace directories passed via `--add-dir` (`PATH`-delimited env var or string array; OpenCode worktrees are also included automatically). |
| `ANTIGRAVITY_ACP_MCP_MODE` | `mcpPassthroughMode` / `mcpMode` | Direct MCP passthrough mode: `manual` *(default)*, `dedup` *(aliases: `non-duplicate`, `unique`, `auto`)*, `all` (`*`), or `off` (`none`). |
| `ANTIGRAVITY_ACP_MCP_SERVERS` | `passthroughMcpServers` | Default allowlist of OpenCode MCP server names for `manual` mode (comma-separated env var or string array; also accepts single-token mode shorthands like `dedup` or `*`; toggleable at runtime via `/agy-mcp` or the Desktop popover). |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | — | On by default; `off` restores `acp_<name>` and raw inputs. |
| `ANTIGRAVITY_ACP_PREAMBLE` | — | `off` disables the preamble, even if a file is configured. Otherwise a populated file is required. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | — | Overrides `~/.config/opencode/antigravity-acp-preamble.md`. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | — | Only `1` enables logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | — | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
