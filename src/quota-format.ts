import type { AgyQuotaBucket } from "./rpc.js"

export const LOW_QUOTA_THRESHOLD_PERCENT = 20

export function formatWindowLabel(window: string, { compact = false } = {}): string {
  const label = window.trim()
  const lower = label.toLowerCase()
  if (lower === "5h") return "5h"
  if (lower === "weekly" || lower === "7d" || lower === "1w" || (compact && lower === "week")) {
    return compact ? "wk" : "Weekly"
  }
  if (lower === "daily" || lower === "1d" || lower === "24h" || (compact && lower === "day")) {
    return compact ? "day" : "Daily"
  }
  return label || "Limit"
}

export function formatQuotaPercent(percent: number): string {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const rounded = Math.round(clamped * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

export function formatQuotaBalance(bucket: AgyQuotaBucket): string {
  if (bucket.disabled) return "Disabled"
  if (bucket.remainingPercent !== null) return formatQuotaPercent(bucket.remainingPercent)
  if (bucket.remainingAmount !== undefined) return `${bucket.remainingAmount} remaining`
  return "Unavailable"
}

export function formatResetCountdown(
  resetAt: string | null,
  nowMs: number = Date.now(),
  { prefix = "", compact = false } = {},
): string | null {
  if (!resetAt) return null
  const target = Date.parse(resetAt)
  if (!Number.isFinite(target) || target <= 0) return null
  const diffMs = target - nowMs
  if (diffMs <= 0) return `${prefix}soon`

  const lead = compact ? prefix : `${prefix}in `
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return `${lead}<1m`
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${lead}${days}d ${hours}h` : `${lead}${days}d`
  if (hours > 0) return minutes > 0 ? `${lead}${hours}h ${minutes}m` : `${lead}${hours}h`
  return `${lead}${minutes}m`
}
