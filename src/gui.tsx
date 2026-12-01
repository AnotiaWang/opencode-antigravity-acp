import {
  For,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  untrack,
  type Accessor,
  type Setter,
} from "solid-js"
import {
  Command,
  ComposerPill,
  Plugin,
  Style,
  type ComposerPillMenuProps,
  type ComposerPillTone,
  type ComposerPillView,
} from "@opencode/plugin/gui"
import {
  AcpRpc,
  type AcpMcpPassthroughMode,
  type AcpMode,
  type AcpSessionState,
  type AgyQuotaSnapshot,
  type AgyUsageRpcResult,
} from "./rpc.js"

const ACP_PROVIDER_ID = "antigravity-acp"
const ERROR_BACKOFF_MS = 10_000
const LOW_QUOTA_THRESHOLD_PERCENT = 20
const CRITICAL_QUOTA_THRESHOLD_PERCENT = 10

const MODE_LABELS: Record<AcpMode, string> = {
  turbo: "Turbo",
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: AcpMode
  readonly label: string
  readonly detail: string
}> = [
  {
    id: "turbo",
    label: "Turbo",
    detail: "Runs with --dangerously-skip-permissions and bypasses Auto's terminal sandbox.",
  },
  { id: "auto", label: "Auto", detail: "Approves edits and shell commands automatically." },
  {
    id: "accept-edits",
    label: "Accept edits",
    detail: "Approves file edits; prompts before shell commands.",
  },
  { id: "default", label: "Ask", detail: "Prompts before file edits and shell commands." },
  { id: "plan", label: "Plan", detail: "Creates a plan before executing changes." },
]

const MCP_MODE_OPTIONS: ReadonlyArray<{
  readonly id: AcpMcpPassthroughMode
  readonly label: string
  readonly detail: string
}> = [
  {
    id: "off",
    label: "Off",
    detail: "Direct MCP passthrough is off (zero OpenCode MCP servers attached to agy acp).",
  },
  {
    id: "manual",
    label: "Manual",
    detail:
      "Selected servers attach directly to agy acp (~20k-token shared eager schema budget; keep to high-frequency servers).",
  },
  {
    id: "dedup",
    label: "Dedup",
    detail:
      "Auto-attaches enabled OpenCode MCPs except those already active in agy (also skips duplicate top-level tools in the oc relay).",
  },
  {
    id: "all",
    label: "All",
    detail:
      "Auto-attaches all enabled OpenCode MCP servers regardless of agy duplicates (~20k-token shared eager schema budget).",
  },
]

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

function formatQuotaWindow(window: string): string {
  const lower = window.trim().toLowerCase()
  if (lower === "5h") return "5h"
  if (lower === "weekly" || lower === "7d" || lower === "1w") return "Weekly"
  if (lower === "daily" || lower === "1d" || lower === "24h") return "Daily"
  return window.trim() || "Limit"
}

function formatQuotaPct(percent: number): string {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const rounded = Math.round(clamped * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

function formatQuotaReset(resetAt: string | null, nowMs: number): string | null {
  if (!resetAt) return null
  const target = Date.parse(resetAt)
  if (!Number.isFinite(target) || target <= 0) return null
  const diffMs = target - nowMs
  if (diffMs <= 0) return "resets soon"
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return "resets in <1m"
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `resets in ${days}d ${hours}h` : `resets in ${days}d`
  if (hours > 0) return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`
  return `resets in ${minutes}m`
}

function quotaBarTone(remainingPercent: number): "ok" | "low" | "critical" {
  if (remainingPercent <= CRITICAL_QUOTA_THRESHOLD_PERCENT) return "critical"
  if (remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT) return "low"
  return "ok"
}

const css = `
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn[data-mode="turbo"] {
  grid-column: 1 / -1;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-mcp-mode-seg {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-mcp-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-block-size: 26px;
  padding: 3px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 15px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-mcp-mode-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-mcp-mode-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-mcp-mode-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-mcp-mode-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-mcp-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
}

.agy-mcp-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  border-radius: 6px;
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12px;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
}
.agy-mcp-btn:hover:not(:disabled) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-mcp-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  border-color: rgba(255, 255, 255, 0.16);
}
.agy-mcp-btn:disabled {
  opacity: 0.65;
  cursor: default;
}
.agy-mcp-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-mcp-tags {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.agy-mcp-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  line-height: 15px;
  white-space: nowrap;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
}
.agy-mcp-badge[data-tone="agy"] {
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-mcp-badge[data-tone="auth"] {
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
  border: 0.5px solid var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
}
.agy-mcp-badge[data-tone="skipped"] {
  background: rgba(255, 255, 255, 0.07);
  color: var(--v2-text-text-faint, #888888);
}
.agy-mcp-tag {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--v2-text-text-faint, #888888);
}

.agy-quota-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.agy-quota-refresh {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
}
.agy-quota-refresh:hover:not(:disabled) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-quota-refresh:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-quota-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-quota-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-quota-loading {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  line-height: 16px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-quota-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.agy-quota-group + .agy-quota-group {
  padding-top: 7px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.06));
}

.agy-quota-group-name {
  font-size: 11.5px;
  font-weight: 540;
  line-height: 15px;
  color: var(--v2-text-text-base, #fafafa);
}

.agy-quota-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.agy-quota-row-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  line-height: 15px;
}

.agy-quota-win {
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-quota-vals {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
}

.agy-quota-pct {
  font-weight: 550;
  color: var(--v2-text-text-base, #fafafa);
}
.agy-quota-pct[data-tone="low"] {
  color: var(--v2-state-fg-warning, #f59e0b);
}
.agy-quota-pct[data-tone="critical"] {
  color: var(--v2-state-fg-danger, #f87171);
}

.agy-quota-reset {
  font-size: 10.5px;
  color: var(--v2-text-text-faint, #888888);
}

.agy-quota-track {
  position: relative;
  height: 4px;
  width: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: var(--v2-background-bg-layer-02, rgba(255, 255, 255, 0.1));
}

.agy-quota-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--v2-state-fg-success, #4ade80);
  transition: width 160ms ease;
}
.agy-quota-fill[data-tone="low"] {
  background: var(--v2-state-fg-warning, #f59e0b);
}
.agy-quota-fill[data-tone="critical"] {
  background: var(--v2-state-fg-danger, #f87171);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`

interface RpcCallOptions {
  readonly location?: { readonly directory: string }
  readonly signal?: AbortSignal
}

interface AcpRpcClient {
  getState(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  setMode(
    input: { readonly sessionID: string; readonly mode: AcpMode },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  setCodeMode(
    input: {
      readonly sessionID: string
      readonly codeModeEnabled: boolean
    },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  setPassthroughMcp(
    input: {
      readonly sessionID: string
      readonly serverName: string
      readonly enabled: boolean
    },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  setMcpPassthroughMode(
    input: {
      readonly sessionID: string
      readonly mode: AcpMcpPassthroughMode
    },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  resetSession(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  warmSession(input: { readonly sessionID?: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  reloadModels(
    input: Record<string, never>,
    options?: RpcCallOptions,
  ): Promise<{ readonly modelCount: number }>
  getUsage(
    input: { readonly force?: boolean },
    options?: RpcCallOptions,
  ): Promise<AgyUsageRpcResult>
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)

    const getRpc = () => ctx.client.rpc(AcpRpc) as unknown as AcpRpcClient
    const signals = new Map<string, [Accessor<AcpSessionState | undefined>, Setter<AcpSessionState | undefined>]>()
    const loaded = new Set<string>()
    const inFlight = new Set<string>()
    const failedAt = new Map<string, number>()
    const warmedSessions = new Set<string>()
    const startingPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const startingPollAttempts = new Map<string, number>()
    // Per-session request ordering: every state-changing RPC captures a
    // generation at issue time; only the newest generation may install state.
    // This stops an older getState arriving after a newer warm/setMode from
    // overwriting Starting/Connected with stale Standby.
    const requestGen = new Map<string, number>()
    const appliedGen = new Map<string, number>()
    const fetchStatePromises = new Map<string, Promise<void>>()
    const [usageSnapshot, setUsageSnapshot] = createSignal<AgyQuotaSnapshot | null>(null)
    const [usageLoading, setUsageLoading] = createSignal(false)
    const [usageError, setUsageError] = createSignal<string | null>(null)
    let usageInFlight: Promise<void> | null = null
    let usageRequestSeq = 0

    const nextGen = (sessionID: string): number => {
      const g = (requestGen.get(sessionID) ?? 0) + 1
      requestGen.set(sessionID, g)
      return g
    }

    const getSessionSignal = (sessionID: string) => {
      let entry = signals.get(sessionID)
      if (!entry) {
        entry = createSignal<AcpSessionState | undefined>(undefined)
        signals.set(sessionID, entry)
      }
      return entry
    }

    const buildOpts = (directory?: string): RpcCallOptions => ({
      ...(directory ? { location: { directory } } : {}),
      signal: ctx.signal,
    })

    const updateSessionState = (sessionID: string, next: AcpSessionState, gen?: number) => {
      if (gen !== undefined) {
        const applied = appliedGen.get(sessionID) ?? 0
        if (gen < applied) return
        appliedGen.set(sessionID, gen)
      } else {
        appliedGen.set(sessionID, requestGen.get(sessionID) ?? 0)
      }
      const [readState, setState] = getSessionSignal(sessionID)
      const prev = untrack(readState)
      loaded.add(sessionID)
      failedAt.delete(sessionID)
      setState(next)
      if (prev?.starting && !next.starting && !next.connected) {
        // A previously-starting session settled without connecting (warm failed
        // quietly or the proc died on arrival): clear the warm marker so a
        // later selection retries instead of pinning the miss forever.
        warmedSessions.delete(sessionID)
      }
      if (!next.starting) startingPollAttempts.delete(sessionID)
      // Keep polling while the session is still starting so the pill animates
      // Standby -> Starting... -> Connected even for slow cold spawns.
      if (next.starting && !ctx.signal.aborted) {
        // Directory is best-effort here; the poll's force-fetch works without it.
        untrack(() => scheduleStartingPoll(sessionID, undefined))
      }
    }

    const fetchState = (
      sessionID: string,
      directory?: string,
      force = false,
    ): Promise<void> => {
      if (!sessionID || ctx.signal.aborted) return Promise.resolve()
      if (!force) {
        if (loaded.has(sessionID) || inFlight.has(sessionID)) return Promise.resolve()
        const lastFail = failedAt.get(sessionID)
        if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS)
          return Promise.resolve()
      }
      const gen = nextGen(sessionID)
      inFlight.add(sessionID)
      const p: Promise<void> = getRpc()
        .getState({ sessionID }, buildOpts(directory))
        .then((next: AcpSessionState) => {
          if (ctx.signal.aborted) return
          updateSessionState(sessionID, next, gen)
        })
        .catch(() => {
          failedAt.set(sessionID, Date.now())
        })
        .finally(() => {
          inFlight.delete(sessionID)
        })
      fetchStatePromises.set(sessionID, p)
      void p.finally(() => {
        if (fetchStatePromises.get(sessionID) === p) fetchStatePromises.delete(sessionID)
      })
      return p
    }

    const scheduleInitialFetch = (sessionID: string, directory?: string) => {
      if (!sessionID || loaded.has(sessionID) || inFlight.has(sessionID)) return
      const lastFail = failedAt.get(sessionID)
      if (lastFail !== undefined && Date.now() - lastFail < ERROR_BACKOFF_MS) return
      queueMicrotask(() => {
        untrack(() => fetchState(sessionID, directory, false))
      })
    }

    // Pre-warm `agy acp` the moment an Antigravity model is selected so the
    // first turn doesn't pay a cold spawn. Server-side deduplicated; quiet on failure.
    // Poll scheduling happens from the warm result, not the (necessarily stale)
    // synchronous state read in show().
    const warmAcpSession = (sessionID: string, directory?: string) => {
      if (!sessionID || ctx.signal.aborted) return
      if (warmedSessions.has(sessionID)) {
        // An evicted/disconnected session may re-warm when reselected: a stale
        // warm marker must not pin the miss forever.
        const cur = untrack(() => getSessionSignal(sessionID)[0]())
        if (cur?.connected || cur?.starting) return
        warmedSessions.delete(sessionID)
      }
      warmedSessions.add(sessionID)
      const gen = nextGen(sessionID)
      void getRpc()
        .warmSession({ sessionID }, buildOpts(directory))
        .then((next: AcpSessionState) => {
          if (ctx.signal.aborted) return
          if (!next.starting && !next.connected) {
            // Quiet no-op (circuit open / disposed): allow a later retry.
            warmedSessions.delete(sessionID)
          }
          updateSessionState(sessionID, next, gen)
        })
        .catch(() => {
          warmedSessions.delete(sessionID)
        })
    }

    // While a session reports starting, re-fetch with backoff until it settles
    // to Connected/Error (or the plugin unloads). Attempts reset on settle.
    const scheduleStartingPoll = (sessionID: string, directory?: string) => {
      if (!sessionID || ctx.signal.aborted || startingPollTimers.has(sessionID)) return
      const attempts = startingPollAttempts.get(sessionID) ?? 0
      startingPollAttempts.set(sessionID, attempts + 1)
      const delay = Math.min(1500 * Math.pow(2, attempts), 12000)
      startingPollTimers.set(
        sessionID,
        setTimeout(() => {
          startingPollTimers.delete(sessionID)
          if (ctx.signal.aborted) return
          const cur = untrack(() => getSessionSignal(sessionID)[0]())
          if (!cur?.starting) {
            startingPollAttempts.delete(sessionID)
            return
          }
          // Wait for the current fetchState promise to settle before
          // scheduling the next poll so polls never overlap or reorder.
          const run = () => fetchState(sessionID, directory, true)
          const inFlightPoll = fetchStatePromises.get(sessionID)
          const after: Promise<void> = inFlightPoll
            ? inFlightPoll.then(run, run)
            : run()
          void after.finally(() => {
            if (ctx.signal.aborted) return
            const latest = untrack(() => getSessionSignal(sessionID)[0]())
            if (latest?.starting) untrack(() => scheduleStartingPoll(sessionID, directory))
          })
        }, delay),
      )
    }

    // Lazily fetch Antigravity quota ONLY when the popover opens or the user
    // clicks Refresh — never background-polled. Server side enforces 90s TTL
    // + single-flight deduplication across callers.
    const fetchUsage = (directory?: string, force = false): Promise<void> => {
      if (ctx.signal.aborted) return Promise.resolve()
      if (usageInFlight && !force) return usageInFlight
      const seq = ++usageRequestSeq
      setUsageLoading(true)
      if (force) setUsageError(null)
      const p: Promise<void> = getRpc()
        .getUsage({ force }, buildOpts(directory))
        .then((res: AgyUsageRpcResult) => {
          if (ctx.signal.aborted || seq !== usageRequestSeq) return
          if (res.ok && res.snapshot) {
            setUsageSnapshot(res.snapshot)
            setUsageError(null)
          } else {
            setUsageError(res.error ?? "Failed to load Antigravity quota.")
          }
        })
        .catch((err) => {
          if (ctx.signal.aborted || seq !== usageRequestSeq) return
          setUsageError(fmtErr(err))
        })
        .finally(() => {
          if (usageInFlight === p) usageInFlight = null
          if (!ctx.signal.aborted && seq === usageRequestSeq) {
            setUsageLoading(false)
          }
        })
      usageInFlight = p
      return p
    }

    function AcpControlsPopover(input: ComposerPillMenuProps) {
      const uid = createUniqueId()
      const [modeSaving, setModeSaving] = createSignal<AcpMode | null>(null)
      const [codeModeSaving, setCodeModeSaving] = createSignal(false)
      const [mcpModeSaving, setMcpModeSaving] = createSignal<AcpMcpPassthroughMode | null>(null)
      const [mcpSaving, setMcpSaving] = createSignal<string | null>(null)
      const [reloading, setReloading] = createSignal(false)
      const [actionError, setActionError] = createSignal<string | null>(null)
      const [now, setNow] = createSignal(Date.now())

      const sessionID = () => input.session.id
      const directory = () => input.session.directory
      const state = () => getSessionSignal(sessionID())[0]()

      // Refresh live status & lazily fetch quota when the popover opens
      createEffect(() => {
        const sid = sessionID()
        const dir = directory()
        untrack(() => {
          void fetchState(sid, dir, true)
          void fetchUsage(dir, false)
        })
      })

      // Live countdown ticker only while popover is open AND cooldown is active
      createEffect(() => {
        const until = state()?.cooldownUntil
        if (!until || until <= Date.now()) return
        setNow(Date.now())
        const id = setInterval(() => {
          const t = Date.now()
          setNow(t)
          if (t >= until) clearInterval(id)
        }, 1000)
        onCleanup(() => clearInterval(id))
      })

      // Gently update reset countdowns once per minute ONLY while popover is open
      createEffect(() => {
        const snap = usageSnapshot()
        if (!snap || !snap.groups.some((g) => g.buckets.some((b) => Boolean(b.resetAt)))) return
        setNow(Date.now())
        const id = setInterval(() => {
          setNow(Date.now())
        }, 60_000)
        onCleanup(() => clearInterval(id))
      })

      const activeMode = (): AcpMode => state()?.mode ?? "auto"
      const codeModeEnabled = () => state()?.codeModeEnabled ?? true
      const activeModeMeta = () => MODE_OPTIONS.find((m) => m.id === activeMode()) ?? MODE_OPTIONS[1]
      const mcpMode = (): AcpMcpPassthroughMode => state()?.mcpPassthroughMode ?? "manual"
      const activeMcpModeMeta = () =>
        MCP_MODE_OPTIONS.find((m) => m.id === mcpMode()) ?? MCP_MODE_OPTIONS[1]
      const availableMcps = () => state()?.availableMcpServers ?? []
      const directMcpCount = () => state()?.passthroughMcpServers?.length ?? 0
      const agyMcpCount = () => state()?.agyMcpCount ?? 0

      const cooldownSeconds = () => {
        const until = state()?.cooldownUntil
        if (!until) return 0
        const rem = until - now()
        return rem > 0 ? Math.ceil(rem / 1000) : 0
      }

      const dotState = () => {
        const st = state()
        if (st?.busy) return "busy"
        if (st?.starting) return "busy"
        if (cooldownSeconds() > 0) return "cooldown"
        if (st?.lastError) return "error"
        if (st?.connected) return "connected"
        return "idle"
      }

      const statusText = () => {
        const st = state()
        if (st?.busy) return "Running"
        if (st?.starting) return "Starting..."
        const secs = cooldownSeconds()
        if (secs > 0) return `Cooldown · ${secs}s`
        if (st?.lastError) return "Error"
        if (st?.connected) return "Connected"
        return "Standby"
      }

      const alertInfo = (): { readonly tone: "warning" | "danger"; readonly text: string } | undefined => {
        const localErr = actionError()
        if (localErr) return { tone: "danger", text: localErr }
        const secs = cooldownSeconds()
        const st = state()
        if (secs > 0) {
          return {
            tone: "warning",
            text: `Circuit breaker paused requests for ${secs}s after upstream API error${st?.lastError ? `: ${st.lastError}` : "."}`,
          }
        }
        if (st?.lastError) return { tone: "danger", text: st.lastError }
        return undefined
      }

      const bridgeBadgeText = () => {
        const st = state()
        if (!st) return "Code Mode"
        if (st.codeModeEnabled) {
          return st.relayedToolCount > 0 ? `Code Mode (${st.relayedToolCount})` : "Code Mode"
        }
        return st.relayedToolCount > 0 ? `Pure ACP (+${st.relayedToolCount})` : "Pure ACP"
      }

      const selectMode = async (mode: AcpMode) => {
        if (modeSaving() !== null || activeMode() === mode) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setModeSaving(mode)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setMode({ sessionID: sid, mode }, buildOpts(dir))
          updateSessionState(sid, next, gen)
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setModeSaving(null)
        }
      }

      const selectCodeMode = async (nextCodeMode: boolean) => {
        if (codeModeSaving() || codeModeEnabled() === nextCodeMode) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setCodeModeSaving(true)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setCodeMode(
            { sessionID: sid, codeModeEnabled: nextCodeMode },
            buildOpts(dir),
          )
          updateSessionState(sid, next, gen)
          ctx.toast.show({
            title: "ACP mode updated",
            description: nextCodeMode
              ? "Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)"
              : "Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",
            variant: "success",
          })
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setCodeModeSaving(false)
        }
      }

      const selectMcpMode = async (nextMode: AcpMcpPassthroughMode) => {
        if (mcpModeSaving() !== null || mcpMode() === nextMode) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setMcpModeSaving(nextMode)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setMcpPassthroughMode(
            { sessionID: sid, mode: nextMode },
            buildOpts(dir),
          )
          updateSessionState(sid, next, gen)
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setMcpModeSaving(null)
        }
      }

      const togglePassthroughMcp = async (serverName: string, nextEnabled: boolean) => {
        if (mcpSaving() !== null) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setMcpSaving(serverName)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setPassthroughMcp(
            { sessionID: sid, serverName, enabled: nextEnabled },
            buildOpts(dir),
          )
          updateSessionState(sid, next, gen)
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setMcpSaving(null)
        }
      }

      const handleReloadModels = async () => {
        if (reloading()) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setReloading(true)
        try {
          const res = await getRpc().reloadModels({}, buildOpts(dir))
          void fetchState(sid, dir, true)
          ctx.toast.show({
            title: "Antigravity models refreshed",
            description: `${res.modelCount} models available`,
            variant: "success",
          })
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setReloading(false)
        }
      }

      const modeHeadingId = `${uid}-mode`
      const modeHintId = `${uid}-mode-hint`
      const bridgeHeadingId = `${uid}-bridge`
      const bridgeHintId = `${uid}-bridge-hint`
      const mcpHeadingId = `${uid}-mcp`
      const mcpHintId = `${uid}-mcp-hint`
      const quotaHeadingId = `${uid}-quota`
      const displayPlanTier = () => usageSnapshot()?.planTier ?? state()?.planTier ?? null

      return (
        <div class="agy-pop">
          <div class="agy-status">
            <div class="agy-status-main">
              <span class="agy-dot" data-state={dotState()} aria-hidden="true" />
              <span class="agy-status-text">{statusText()}</span>
            </div>
            <div class="agy-meta-chips">
              <Show when={state()?.sandboxEnabled}>
                <span class="agy-chip">Sandbox</span>
              </Show>
              <span class="agy-chip">{bridgeBadgeText()}</span>
            </div>
          </div>

          <Show when={alertInfo()}>
            {(info) => (
              <div role="alert" class="agy-alert" data-tone={info().tone} title={info().text}>
                <span class="agy-alert-icon" aria-hidden="true">
                  <ctx.ui.Icon
                    name={info().tone === "warning" ? "warning" : "circle-exclamation"}
                    size="small"
                  />
                </span>
                <span class="agy-alert-body">{info().text}</span>
              </div>
            )}
          </Show>

          <div class="agy-sec">
            <div class="agy-sec-head">
              <span id={modeHeadingId} class="agy-sec-title">
                Approval mode
              </span>
            </div>
            <div role="group" aria-labelledby={modeHeadingId} class="agy-mode-grid">
              <For each={MODE_OPTIONS}>
                {(opt) => {
                  const selected = () => activeMode() === opt.id
                  const saving = () => modeSaving() === opt.id
                  return (
                    <button
                      type="button"
                      class="agy-seg-btn"
                      data-mode={opt.id}
                      aria-pressed={selected()}
                      aria-describedby={modeHintId}
                      disabled={modeSaving() !== null}
                      onClick={() => void selectMode(opt.id)}
                    >
                      <span>{opt.label}</span>
                      <Show
                        when={!saving()}
                        fallback={<ctx.ui.Loader size="small" />}
                      >
                        <Show when={selected()}>
                          <span class="agy-check-icon" aria-hidden="true">
                            <ctx.ui.Icon name="check-small" size="small" />
                          </span>
                        </Show>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
            <p id={modeHintId} class="agy-hint">
              {activeModeMeta().detail}
            </p>
          </div>

          <div class="agy-sec">
            <div class="agy-sec-head">
              <span id={bridgeHeadingId} class="agy-sec-title">
                ACP mode
              </span>
              <span class="agy-sec-badge">{bridgeBadgeText()}</span>
            </div>
            <div role="group" aria-labelledby={bridgeHeadingId} class="agy-bridge-seg">
              <button
                type="button"
                class="agy-bridge-btn"
                aria-pressed={!codeModeEnabled()}
                aria-describedby={bridgeHintId}
                disabled={codeModeSaving()}
                onClick={() => void selectCodeMode(false)}
              >
                <Show when={codeModeSaving() && codeModeEnabled()}>
                  <ctx.ui.Loader size="small" />
                </Show>
                <span>Pure ACP</span>
              </button>
              <button
                type="button"
                class="agy-bridge-btn"
                aria-pressed={codeModeEnabled()}
                aria-describedby={bridgeHintId}
                disabled={codeModeSaving()}
                onClick={() => void selectCodeMode(true)}
              >
                <Show when={codeModeSaving() && !codeModeEnabled()}>
                  <ctx.ui.Loader size="small" />
                </Show>
                <span>+ Code Mode</span>
              </button>
            </div>
            <p id={bridgeHintId} class="agy-hint">
              {codeModeEnabled()
                ? "Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context)."
                : "Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."}
            </p>
          </div>

          <Show when={availableMcps().length > 0 || mcpMode() !== "manual"}>
            <div class="agy-sec">
              <div class="agy-sec-head">
                <span id={mcpHeadingId} class="agy-sec-title">
                  Direct MCP passthrough
                </span>
                <span class="agy-sec-badge">
                  {mcpMode() === "off"
                    ? "Off"
                    : directMcpCount() > 0
                      ? `${directMcpCount()} active`
                      : "None"}
                  {agyMcpCount() > 0 ? ` · ${agyMcpCount()} in agy` : ""}
                </span>
              </div>
              <div role="group" aria-labelledby={mcpHeadingId} class="agy-mcp-mode-seg">
                <For each={MCP_MODE_OPTIONS}>
                  {(opt) => {
                    const selected = () => mcpMode() === opt.id
                    const saving = () => mcpModeSaving() === opt.id
                    return (
                      <button
                        type="button"
                        class="agy-mcp-mode-btn"
                        aria-pressed={selected()}
                        aria-describedby={mcpHintId}
                        disabled={mcpModeSaving() !== null || mcpSaving() !== null}
                        onClick={() => void selectMcpMode(opt.id)}
                      >
                        <Show when={saving()}>
                          <ctx.ui.Loader size="small" />
                        </Show>
                        <span>{opt.label}</span>
                      </button>
                    )
                  }}
                </For>
              </div>
              <Show when={availableMcps().length > 0}>
                <div role="group" aria-labelledby={mcpHeadingId} class="agy-mcp-list">
                  <For each={availableMcps()}>
                    {(srv) => {
                      const saving = () => mcpSaving() === srv.name
                      const dupTitle = () =>
                        srv.duplicateOf
                          ? `Already active in agy as "${srv.duplicateOf.agyName}" (matched by ${srv.duplicateOf.matchBy}, ${srv.duplicateOf.source})`
                          : undefined
                      const authTitle = () =>
                        srv.authRequired
                          ? "Upstream returned 401: OpenCode OAuth tokens cannot be forwarded directly to agy. Use Code Mode or sign in via agy."
                          : undefined
                      const rowTitle = () => {
                        const parts = [authTitle(), dupTitle()].filter(Boolean)
                        return parts.length > 0 ? parts.join(" · ") : undefined
                      }
                      return (
                        <button
                          type="button"
                          class="agy-mcp-btn"
                          aria-pressed={srv.enabled}
                          aria-describedby={mcpHintId}
                          title={rowTitle()}
                          disabled={
                            srv.disabled ||
                            mcpMode() !== "manual" ||
                            mcpSaving() !== null ||
                            mcpModeSaving() !== null
                          }
                          onClick={() => void togglePassthroughMcp(srv.name, !srv.enabled)}
                        >
                          <span class="agy-mcp-name">{srv.name}</span>
                          <span class="agy-mcp-tags">
                            <Show when={srv.authRequired}>
                              <span class="agy-mcp-badge" data-tone="auth" title={authTitle()}>
                                auth required
                              </span>
                            </Show>
                            <Show when={srv.duplicateOf}>
                              <span class="agy-mcp-badge" data-tone="agy" title={dupTitle()}>
                                in agy
                              </span>
                            </Show>
                            <Show when={srv.skippedByDedup}>
                              <span class="agy-mcp-badge" data-tone="skipped" title={dupTitle()}>
                                skipped
                              </span>
                            </Show>
                            <span class="agy-mcp-tag">
                              <Show
                                when={!saving()}
                                fallback={<ctx.ui.Loader size="small" />}
                              >
                                {srv.disabled
                                  ? "disabled"
                                  : srv.skippedByDedup
                                    ? srv.type
                                    : srv.enabled
                                      ? `${srv.type} · ON`
                                      : srv.type}
                              </Show>
                            </span>
                          </span>
                        </button>
                      )
                    }}
                  </For>
                </div>
              </Show>
              <p id={mcpHintId} class="agy-hint">
                {activeMcpModeMeta().detail}
              </p>
            </div>
          </Show>

          <div class="agy-sec">
            <div class="agy-sec-head">
              <div class="agy-quota-head-left">
                <span id={quotaHeadingId} class="agy-sec-title">
                  Quota
                </span>
                <Show when={displayPlanTier()}>
                  {(tier) => <span class="agy-chip">{tier()}</span>}
                </Show>
              </div>
              <button
                type="button"
                class="agy-quota-refresh"
                aria-label="Refresh Antigravity quota"
                disabled={usageLoading()}
                onClick={() => void fetchUsage(directory(), true)}
              >
                <Show
                  when={usageLoading()}
                  fallback={<ctx.ui.Icon name="refresh" size="small" />}
                >
                  <ctx.ui.Loader size="small" />
                </Show>
                <span>Refresh</span>
              </button>
            </div>

            <div role="region" aria-labelledby={quotaHeadingId} class="agy-quota-card">
              <Show when={usageLoading() && !usageSnapshot() && !usageError()}>
                <div class="agy-quota-loading">
                  <ctx.ui.Loader size="small" />
                  <span>Checking Antigravity quota...</span>
                </div>
              </Show>

              <Show when={usageError()}>
                {(errText) => (
                  <div role="alert" class="agy-alert" data-tone="danger" title={errText()}>
                    <span class="agy-alert-icon" aria-hidden="true">
                      <ctx.ui.Icon name="circle-exclamation" size="small" />
                    </span>
                    <span class="agy-alert-body">{errText()}</span>
                  </div>
                )}
              </Show>

              <Show when={usageSnapshot()}>
                {(snap) => (
                  <Show
                    when={snap().groups.length > 0}
                    fallback={<p class="agy-hint">No quota buckets returned.</p>}
                  >
                    <For each={snap().groups}>
                      {(group) => (
                        <div class="agy-quota-group">
                          <div class="agy-quota-group-name">{group.name}</div>
                          <For each={group.buckets}>
                            {(bucket) => {
                              const winLabel = () => formatQuotaWindow(bucket.window)
                              const pctText = () => formatQuotaPct(bucket.remainingPercent)
                              const tone = () => quotaBarTone(bucket.remainingPercent)
                              const resetText = () => formatQuotaReset(bucket.resetAt, now())
                              const fillWidth = () =>
                                `${Math.max(0, Math.min(100, bucket.remainingPercent))}%`
                              return (
                                <div class="agy-quota-row">
                                  <div class="agy-quota-row-meta">
                                    <span class="agy-quota-win">{winLabel()}</span>
                                    <span class="agy-quota-vals">
                                      <span class="agy-quota-pct" data-tone={tone()}>
                                        {pctText()}
                                      </span>
                                      <Show when={resetText()}>
                                        {(reset) => (
                                          <span class="agy-quota-reset">{`· ${reset()}`}</span>
                                        )}
                                      </Show>
                                    </span>
                                  </div>
                                  <div
                                    role="progressbar"
                                    aria-label={`${group.name} ${winLabel()} remaining`}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-valuenow={Math.round(bucket.remainingPercent)}
                                    class="agy-quota-track"
                                  >
                                    <div
                                      class="agy-quota-fill"
                                      data-tone={tone()}
                                      style={{ width: fillWidth() }}
                                    />
                                  </div>
                                </div>
                              )
                            }}
                          </For>
                        </div>
                      )}
                    </For>
                  </Show>
                )}
              </Show>
            </div>
          </div>

          <div class="agy-actions">
            <ctx.ui.Button
              size="small"
              variant="neutral"
              icon="refresh"
              busy={reloading()}
              class="agy-action-btn"
              onClick={() => void handleReloadModels()}
            >
              {`Models (${state()?.modelCount ?? 9})`}
            </ctx.ui.Button>
          </div>
        </div>
      )
    }

    ctx.add(ComposerPill, {
      id: "controls",
      order: -10,
      show(input): ComposerPillView | undefined {
        const model = input.screen.composer.model()
        if (model?.providerID !== ACP_PROVIDER_ID) return undefined

        const sessionID = input.session.id
        const directory = input.session.directory
        const [readState] = untrack(() => getSessionSignal(sessionID))
        scheduleInitialFetch(sessionID, directory)
        // Pre-warm `agy acp` on selection/mount and on session switches while
        // an Antigravity model stays selected — pill goes Standby -> Starting... -> Connected.
        untrack(() => warmAcpSession(sessionID, directory))

        const state = readState()
        const activeMode: AcpMode = state?.mode ?? "auto"
        const cooldownActive = Boolean(state?.cooldownUntil && state.cooldownUntil > Date.now())

        if (state?.starting) {
          untrack(() => scheduleStartingPoll(sessionID, directory))
        }

        let label = `ACP · ${MODE_LABELS[activeMode]}`
        let tone: ComposerPillTone | undefined
        if (state?.busy) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Running`
          tone = "success"
        } else if (state?.starting) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Starting...`
        } else if (cooldownActive) {
          label = "ACP · Cooldown"
          tone = "warning"
        } else if (state?.lastError) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Error`
          tone = "danger"
        } else if (state?.connected) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Connected`
          tone = "success"
        }

        return {
          icon: "brain",
          label,
          title: "Antigravity ACP",
          tone,
        }
      },
      menu: (input) => AcpControlsPopover(input),
    })

    const currentSessionTarget = () => {
      const cur = ctx.sessions.current()
      if (!cur) return undefined
      const directory = (cur as { readonly directory?: string }).directory ?? cur.location?.directory
      return { sessionID: cur.id, directory }
    }

    ctx.add(
      Command,
      (): Command => ({
        id: "reset",
        title: "Antigravity ACP: Reset Session",
        section: "session",
        slash: { name: "agy-reset" },
        run: async () => {
          const target = currentSessionTarget()
          if (!target) return
          // Capture the generation BEFORE the reset RPC: only this reset may
          // install its result, so a late reset response cannot overwrite a
          // newer setCodeMode update that landed mid-flight.
          const gen = nextGen(target.sessionID)
          const next = await getRpc().resetSession(
            { sessionID: target.sessionID },
            buildOpts(target.directory),
          )
          updateSessionState(target.sessionID, next, gen)
          ctx.toast.show({ title: "Antigravity ACP session reset", variant: "success" })
        },
      }),
    )

    ctx.add(
      Command,
      (): Command => ({
        id: "reload",
        title: "Antigravity ACP: Reload Models",
        section: "model",
        slash: { name: "agy-reload" },
        run: async () => {
          const target = currentSessionTarget()
          const res = await getRpc().reloadModels({}, buildOpts(target?.directory))
          if (target) void fetchState(target.sessionID, target.directory, true)
          ctx.toast.show({
            title: "Antigravity models refreshed",
            description: `${res.modelCount} models available`,
            variant: "success",
          })
        },
      }),
    )

    return () => {
      signals.clear()
      loaded.clear()
      inFlight.clear()
      failedAt.clear()
      warmedSessions.clear()
      requestGen.clear()
      appliedGen.clear()
      fetchStatePromises.clear()
      for (const t of startingPollTimers.values()) clearTimeout(t)
      startingPollTimers.clear()
      startingPollAttempts.clear()
      usageInFlight = null
      usageRequestSeq += 1
      setUsageSnapshot(null)
      setUsageError(null)
      setUsageLoading(false)
    }
  },
})
