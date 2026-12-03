import type { AcpContextUsage } from "./rpc.js"

const HIGH_CONTEXT_THRESHOLD_PERCENT = 75
const CRITICAL_CONTEXT_THRESHOLD_PERCENT = 90

/**
 * Formats a token count compactly for the composer pill and context popover
 * (e.g. `850`, `12.4k`, `142k`, `1M`, `1.5M`).
 */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0"
  const n = Math.round(tokens)
  if (n < 1_000) return String(n)
  if (n < 1_000_000) {
    if (n < 100_000) {
      const k = Math.round((n / 1_000) * 10) / 10
      return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
    }
    const k = Math.round(n / 1_000)
    if (k >= 1_000) return "1M"
    return `${k}k`
  }
  const m = Math.round((n / 1_000_000) * 10) / 10
  return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`
}

/**
 * Returns the raw context occupancy percentage (`0..999`, rounded to 1 decimal),
 * or `null` when window size is unknown or used is not positive.
 */
export function contextUsagePercent(
  usage: AcpContextUsage | null | undefined,
): number | null {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  if (typeof usage.size !== "number" || !Number.isFinite(usage.size) || usage.size <= 0) {
    return null
  }
  const pct = (usage.used / usage.size) * 100
  return Math.min(999, Math.max(0, Math.round(pct * 10) / 10))
}

export function contextUsageTone(
  usage: AcpContextUsage | null | undefined,
): "ok" | "low" | "critical" {
  const pct = contextUsagePercent(usage)
  if (pct === null) return "ok"
  if (pct >= CRITICAL_CONTEXT_THRESHOLD_PERCENT) return "critical"
  if (pct >= HIGH_CONTEXT_THRESHOLD_PERCENT) return "low"
  return "ok"
}

/**
 * Compact context occupancy segment for the composer pill:
 * - `"142k/1M (14%)"` when window size is known
 * - `"142k ctx"` when window size is unknown
 * - `null` when no positive usage has been observed
 */
export function formatContextPillSegment(
  usage: AcpContextUsage | null | undefined,
): string | null {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  const usedLabel = formatTokenCount(usage.used)
  const pct = contextUsagePercent(usage)
  if (pct !== null && usage.size && usage.size > 0) {
    const roundedPct = Math.round(pct)
    return `${usedLabel}/${formatTokenCount(usage.size)} (${roundedPct}%)`
  }
  return `${usedLabel} ctx`
}

/**
 * Popover header summary text (e.g. `"142k / 1M · 14%"` or `"142k tokens"`).
 */
export function formatContextSummary(
  usage: AcpContextUsage | null | undefined,
): string | null {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return null
  const usedLabel = formatTokenCount(usage.used)
  const pct = contextUsagePercent(usage)
  if (pct !== null && usage.size && usage.size > 0) {
    const pctStr = Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`
    return `${usedLabel} / ${formatTokenCount(usage.size)} · ${pctStr}`
  }
  return `${usedLabel} tokens`
}
