// Pure formatting helpers and option tables shared by the Antigravity ACP GUI plugin.
// CommonJS (Psychoscript loads gui/*.js directly); no host imports, so they are unit-testable.
// Mirrors src/context-format.ts and src/quota-format.ts for the popover & dialog copy (zh-CN).

const PROVIDER_ID = "antigravity-acp"
const RPC_ID = "antigravity-acp"
const ERROR_BACKOFF_MS = 10_000
const LOW_QUOTA_PERCENT = 20
const CRITICAL_QUOTA_PERCENT = 10
const HIGH_CONTEXT_PERCENT = 75
const CRITICAL_CONTEXT_PERCENT = 90

const MODE_LABELS = {
  turbo: "Turbo",
  auto: "自动",
  "accept-edits": "接受编辑",
  default: "询问",
  plan: "规划",
}

const MODE_OPTIONS = [
  {
    id: "turbo",
    label: "Turbo",
    detail: "使用 --dangerously-skip-permissions 运行，绕过自动模式的终端沙箱。",
  },
  { id: "auto", label: "自动", detail: "自动批准文件编辑和 Shell 命令。" },
  {
    id: "accept-edits",
    label: "接受编辑",
    detail: "自动批准文件编辑；执行 Shell 命令前仍会询问。",
  },
  { id: "default", label: "询问", detail: "文件编辑和 Shell 命令前都会询问。" },
  { id: "plan", label: "规划", detail: "先制定计划，再执行修改。" },
]

const MCP_MODE_OPTIONS = [
  {
    id: "off",
    label: "关闭",
    detail: "关闭直连 MCP 透传（不向 agy acp 附加任何 OpenCode MCP 服务）。",
  },
  {
    id: "manual",
    label: "手动",
    detail: "仅将选中的服务直连到 agy acp（agy >= 1.5.26 默认懒加载）。",
  },
  {
    id: "dedup",
    label: "去重",
    detail: "自动直连已启用的 OpenCode MCP，跳过 agy 中已启用或显式禁用的服务。",
  },
  {
    id: "all",
    label: "全部",
    detail: "无论 agy 中是否重复，直连所有已启用的 OpenCode MCP 服务。",
  },
]

// ---------------------------------------------------------------------------
// Formatting helpers (mirrors the server plugin's context/quota formatting)
// ---------------------------------------------------------------------------

/** @param {unknown} e */
function fmtErr(e) {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

/** @param {number} tokens */
function formatTokenCount(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0"
  const n = Math.round(tokens)
  if (n < 1_000) return String(n)
  if (n < 1_000_000) {
    if (n < 100_000) {
      const k = Math.round((n / 1_000) * 10) / 10
      return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
    }
    const k = Math.round(n / 1_000)
    return k >= 1_000 ? "1M" : `${k}k`
  }
  const m = Math.round((n / 1_000_000) * 10) / 10
  return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`
}

/** @param {any} usage */
function contextPercent(usage) {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  if (typeof usage.size !== "number" || !Number.isFinite(usage.size) || usage.size <= 0) return null
  const pct = (usage.used / usage.size) * 100
  return Math.min(999, Math.max(0, Math.round(pct * 10) / 10))
}

/** @param {any} usage */
function contextTone(usage) {
  const pct = contextPercent(usage)
  if (pct === null) return "ok"
  if (pct >= CRITICAL_CONTEXT_PERCENT) return "critical"
  if (pct >= HIGH_CONTEXT_PERCENT) return "low"
  return "ok"
}

/** @param {any} usage */
function formatContextSegment(usage) {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  const usedLabel = formatTokenCount(usage.used)
  const pct = contextPercent(usage)
  if (pct !== null && usage.size > 0) {
    return `${usedLabel}/${formatTokenCount(usage.size)} (${Math.round(pct)}%)`
  }
  return `${usedLabel} ctx`
}

/** @param {any} usage */
function formatContextSummary(usage) {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  const usedLabel = formatTokenCount(usage.used)
  const pct = contextPercent(usage)
  if (pct !== null && usage.size > 0) {
    const pctStr = Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`
    return `${usedLabel} / ${formatTokenCount(usage.size)} · ${pctStr}`
  }
  return `${usedLabel} token`
}

/** @param {any} usage */
function contextDetail(usage) {
  if (
    usage.source === "gen_metadata" &&
    (usage.cachedReadTokens !== undefined || usage.inputTokens !== undefined)
  ) {
    const parts = []
    if (usage.cachedReadTokens !== undefined) parts.push(`已缓存 ${formatTokenCount(usage.cachedReadTokens)}`)
    if (usage.inputTokens !== undefined) parts.push(`未缓存 ${formatTokenCount(usage.inputTokens)}`)
    if (usage.outputTokens !== undefined && usage.outputTokens > 0) {
      parts.push(`输出 ${formatTokenCount(usage.outputTokens)}`)
    }
    if (parts.length > 0) return parts.join(" · ")
  }
  return "本轮由 agy 上报的实时占用。"
}

/** @param {string} window */
function formatWindowLabel(window) {
  const label = String(window || "").trim()
  const lower = label.toLowerCase()
  if (lower === "5h") return "5 小时"
  if (lower === "weekly" || lower === "7d" || lower === "1w" || lower === "week") return "每周"
  if (lower === "daily" || lower === "1d" || lower === "24h" || lower === "day") return "每日"
  return label || "限额"
}

/** @param {number} percent */
function formatQuotaPercent(percent) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const rounded = Math.round(clamped * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

/** @param {any} bucket */
function formatQuotaBalance(bucket) {
  if (bucket.disabled) return "已禁用"
  if (bucket.remainingPercent !== null && bucket.remainingPercent !== undefined) {
    return formatQuotaPercent(bucket.remainingPercent)
  }
  if (bucket.remainingAmount !== undefined) return `剩余 ${bucket.remainingAmount}`
  return "不可用"
}

/** @param {string | null} resetAt @param {number} nowMs */
function formatResetCountdown(resetAt, nowMs) {
  if (!resetAt) return null
  const target = Date.parse(resetAt)
  if (!Number.isFinite(target) || target <= 0) return null
  const diffMs = target - nowMs
  if (diffMs <= 0) return "即将重置"
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return "不到 1 分钟后重置"
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟后重置` : `${hours} 小时后重置`
  return `${minutes} 分钟后重置`
}

/** @param {string} name */
function formatQuotaGroupName(name) {
  const raw = String(name || "")
  if (raw === "Gemini Models") return "Gemini 模型"
  if (raw === "Claude and GPT models") return "Claude 与 GPT 模型"
  return raw
}

/** @param {number} remainingPercent */
function quotaTone(remainingPercent) {
  if (remainingPercent <= CRITICAL_QUOTA_PERCENT) return "critical"
  if (remainingPercent <= LOW_QUOTA_PERCENT) return "low"
  return "ok"
}

/** @param {number | null | undefined} fetchedAt @param {number} nowMs */
function formatUpdatedAgo(fetchedAt, nowMs) {
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return null
  const diffSec = Math.max(0, Math.floor((nowMs - fetchedAt) / 1000))
  if (diffSec < 60) return "刚刚更新"
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins} 分钟前更新`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前更新`
  return `${Math.floor(hours / 24)} 天前更新`
}

module.exports = {
  PROVIDER_ID,
  RPC_ID,
  ERROR_BACKOFF_MS,
  MODE_LABELS,
  MODE_OPTIONS,
  MCP_MODE_OPTIONS,
  fmtErr,
  formatTokenCount,
  contextPercent,
  contextTone,
  formatContextSegment,
  formatContextSummary,
  contextDetail,
  formatWindowLabel,
  formatQuotaPercent,
  formatQuotaBalance,
  formatResetCountdown,
  formatQuotaGroupName,
  quotaTone,
  formatUpdatedAgo,
}
