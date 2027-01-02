import { describe, expect, test } from "bun:test"
import {
  MCP_MODE_OPTIONS,
  MODE_LABELS,
  MODE_OPTIONS,
  contextDetail,
  contextPercent,
  contextTone,
  fmtErr,
  formatContextSegment,
  formatContextSummary,
  formatQuotaBalance,
  formatQuotaGroupName,
  formatQuotaPercent,
  formatResetCountdown,
  formatTokenCount,
  formatUpdatedAgo,
  formatWindowLabel,
  quotaTone,
} from "../gui/format.js"

describe("gui format helpers", () => {
  test("fmtErr unwraps Error, strings and plain objects", () => {
    expect(fmtErr(new Error("boom"))).toBe("boom")
    expect(fmtErr("plain")).toBe("plain")
    expect(fmtErr({ code: 429 })).toBe('{"code":429}')
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(fmtErr(circular)).toBe("[object Object]")
  })

  test("formatTokenCount compacts token counts", () => {
    expect(formatTokenCount(0)).toBe("0")
    expect(formatTokenCount(-5)).toBe("0")
    expect(formatTokenCount(850)).toBe("850")
    expect(formatTokenCount(12_345)).toBe("12.3k")
    expect(formatTokenCount(142_000)).toBe("142k")
    expect(formatTokenCount(999_600)).toBe("1M")
    expect(formatTokenCount(1_500_000)).toBe("1.5M")
  })

  test("context usage percentages and tones follow the 75/90 thresholds", () => {
    expect(contextPercent(null)).toBeNull()
    expect(contextPercent({ used: 0, size: 1_000_000 })).toBeNull()
    expect(contextPercent({ used: 142_000, size: null })).toBeNull()
    expect(contextPercent({ used: 142_000, size: 1_000_000 })).toBe(14.2)
    expect(contextTone({ used: 749_000, size: 1_000_000 })).toBe("ok")
    expect(contextTone({ used: 750_000, size: 1_000_000 })).toBe("low")
    expect(contextTone({ used: 900_000, size: 1_000_000 })).toBe("critical")
    expect(contextTone(null)).toBe("ok")
  })

  test("context pill segment and popover summary", () => {
    expect(formatContextSegment({ used: 0, size: 1_000_000 })).toBeNull()
    expect(formatContextSegment({ used: 142_000, size: 1_000_000 })).toBe("142k/1M (14%)")
    expect(formatContextSegment({ used: 142_000, size: null })).toBe("142k ctx")
    expect(formatContextSummary({ used: 142_000, size: 1_000_000 })).toBe("142k / 1M · 14.2%")
    expect(formatContextSummary({ used: 140_000, size: 1_000_000 })).toBe("140k / 1M · 14%")
    expect(formatContextSummary({ used: 142_000, size: null })).toBe("142k token")
  })

  test("contextDetail shows cached/uncached/output token breakdown for gen_metadata", () => {
    expect(
      contextDetail({
        used: 142_000,
        size: 1_000_000,
        source: "gen_metadata",
        cachedReadTokens: 10_000,
        inputTokens: 142_000,
        outputTokens: 1_200,
      }),
    ).toBe("已缓存 10k · 未缓存 142k · 输出 1.2k")
    expect(contextDetail({ used: 142_000, size: 1_000_000, source: "usage_update" })).toBe(
      "本轮由 agy 上报的实时占用。",
    )
  })

  test("formatWindowLabel localizes quota windows", () => {
    expect(formatWindowLabel("5h")).toBe("5 小时")
    expect(formatWindowLabel("weekly")).toBe("每周")
    expect(formatWindowLabel("7d")).toBe("每周")
    expect(formatWindowLabel("daily")).toBe("每日")
    expect(formatWindowLabel("monthly")).toBe("monthly")
    expect(formatWindowLabel("")).toBe("限额")
  })

  test("quota balance formatting", () => {
    expect(formatQuotaPercent(82.94)).toBe("82.9%")
    expect(formatQuotaPercent(100)).toBe("100%")
    expect(formatQuotaPercent(120)).toBe("100%")
    expect(formatQuotaBalance({ disabled: true, remainingPercent: 50 })).toBe("已禁用")
    expect(formatQuotaBalance({ remainingPercent: 82.9 })).toBe("82.9%")
    expect(formatQuotaBalance({ remainingPercent: null, remainingAmount: 8 })).toBe("剩余 8")
    expect(formatQuotaBalance({ remainingPercent: null })).toBe("不可用")
  })

  test("quota tones follow the 20/10 thresholds", () => {
    expect(quotaTone(10)).toBe("critical")
    expect(quotaTone(10.1)).toBe("low")
    expect(quotaTone(20)).toBe("low")
    expect(quotaTone(20.1)).toBe("ok")
  })

  test("formatResetCountdown renders localized countdowns", () => {
    const now = Date.parse("2026-12-20T12:00:00Z")
    expect(formatResetCountdown(null, now)).toBeNull()
    expect(formatResetCountdown("not-a-date", now)).toBeNull()
    expect(formatResetCountdown("2026-12-20T11:59:00Z", now)).toBe("即将重置")
    expect(formatResetCountdown("2026-12-20T12:00:30Z", now)).toBe("不到 1 分钟后重置")
    expect(formatResetCountdown("2026-12-20T12:50:00Z", now)).toBe("50 分钟后重置")
    expect(formatResetCountdown("2026-12-20T15:50:00Z", now)).toBe("3 小时 50 分钟后重置")
    expect(formatResetCountdown("2026-12-20T14:00:00Z", now)).toBe("2 小时后重置")
    expect(formatResetCountdown("2026-12-26T09:00:00Z", now)).toBe("5 天 21 小时后重置")
    expect(formatResetCountdown("2026-12-23T12:00:00Z", now)).toBe("3 天后重置")
  })

  test("formatQuotaGroupName localizes known agy quota groups", () => {
    expect(formatQuotaGroupName("Gemini Models")).toBe("Gemini 模型")
    expect(formatQuotaGroupName("Claude and GPT models")).toBe("Claude 与 GPT 模型")
    expect(formatQuotaGroupName("Other pool")).toBe("Other pool")
  })

  test("formatUpdatedAgo renders relative update timestamps", () => {
    const now = Date.parse("2026-12-20T12:00:00Z")
    expect(formatUpdatedAgo(null, now)).toBeNull()
    expect(formatUpdatedAgo(undefined, now)).toBeNull()
    expect(formatUpdatedAgo(0, now)).toBeNull()
    expect(formatUpdatedAgo(now - 15_000, now)).toBe("刚刚更新")
    expect(formatUpdatedAgo(now - 5 * 60_000, now)).toBe("5 分钟前更新")
    expect(formatUpdatedAgo(now - 2 * 60 * 60_000, now)).toBe("2 小时前更新")
    expect(formatUpdatedAgo(now - 3 * 24 * 60 * 60_000, now)).toBe("3 天前更新")
  })

  test("mode option tables stay aligned with the RPC schema", () => {
    expect(MODE_OPTIONS.map((option) => option.id)).toEqual([
      "turbo",
      "auto",
      "accept-edits",
      "default",
      "plan",
    ])
    expect(MODE_LABELS.default).toBe("询问")
    for (const option of MODE_OPTIONS) {
      expect(MODE_LABELS[option.id]).toBe(option.label)
      expect(option.detail.length).toBeGreaterThan(0)
    }
    expect(MCP_MODE_OPTIONS.map((option) => option.id)).toEqual(["off", "manual", "dedup", "all"])
  })
})
