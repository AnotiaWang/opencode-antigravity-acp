import { expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatQuotaPercent, formatResetCountdown, formatWindowLabel } from "../src/quota-format.js"
import { AgyQuotaService } from "../src/quota.js"

test("quota windows retain standard and compact aliases", () => {
  for (const [value, standard, compact] of [
    ["  5H ", "5h", "5h"],
    [" weekly ", "Weekly", "wk"],
    ["7D", "Weekly", "wk"],
    ["1W", "Weekly", "wk"],
    ["Week", "Week", "wk"],
    ["Daily", "Daily", "day"],
    ["1D", "Daily", "day"],
    ["24H", "Daily", "day"],
    ["Day", "Day", "day"],
    [" Custom ", "Custom", "Custom"],
    [" ", "Limit", "Limit"],
  ]) {
    expect(formatWindowLabel(value)).toBe(standard)
    expect(formatWindowLabel(value, { compact: true })).toBe(compact)
  }
})

test("quota percentages clamp, round, and handle non-finite input", () => {
  for (const [value, label] of [
    [-1, "0%"],
    [0, "0%"],
    [94.49, "94.5%"],
    [99.99, "100%"],
    [110, "100%"],
    [NaN, "0%"],
    [Infinity, "0%"],
    [-Infinity, "0%"],
  ] as const) {
    expect(formatQuotaPercent(value)).toBe(label)
  }
})

test("quota countdowns retain GUI, Markdown, and compact notice wording", () => {
  const now = Date.parse("2026-12-01T12:00:00Z")
  for (const [resetAt, markdown, gui, compact] of [
    ["2026-12-03T14:37:00Z", "in 2d 2h", "resets in 2d 2h", "2d 2h"],
    ["2026-12-02T12:00:00Z", "in 1d", "resets in 1d", "1d"],
    ["2026-12-01T14:30:00Z", "in 2h 30m", "resets in 2h 30m", "2h 30m"],
    ["2026-12-01T14:00:00Z", "in 2h", "resets in 2h", "2h"],
    ["2026-12-01T12:03:00Z", "in 3m", "resets in 3m", "3m"],
    ["2026-12-01T12:00:38Z", "in <1m", "resets in <1m", "<1m"],
    ["2026-12-01T12:00:00Z", "soon", "resets soon", "soon"],
    ["2026-12-01T11:59:00Z", "soon", "resets soon", "soon"],
    ["1970-01-01T00:00:00Z", null, null, null],
    ["invalid", null, null, null],
    [null, null, null, null],
  ] as const) {
    expect(formatResetCountdown(resetAt, now)).toBe(markdown)
    expect(formatResetCountdown(resetAt, now, { prefix: "resets " })).toBe(gui)
    expect(formatResetCountdown(resetAt, now, { compact: true })).toBe(compact)
  }
})

test.skipIf(process.platform === "win32")("quota times out a child that ignores SIGTERM and can refresh again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agy-quota-timeout-"))
  const binaryPath = join(directory, "agy")
  const pidFile = join(directory, "first.pid")
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let firstSettled = false
  try {
    await writeFile(binaryPath, `#!/bin/sh
if [ ! -f first.pid ]; then
  trap '' TERM
  printf '%s\\n' "$$" > first.pid
  while :; do :; done
fi
printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"window":"5h","remaining_fraction":0.5}]}]}}}'
`)
    await chmod(binaryPath, 0o700)

    const service = new AgyQuotaService({ binaryPath, cwd: directory, processTimeoutMs: 500 })
    const first = service.getSnapshot().finally(() => { firstSettled = true })
    const deadline = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("quota process did not settle before the watchdog")), 2500)
    })
    await expect(Promise.race([first, deadline])).rejects.toMatchObject({ name: "AgyQuotaError", code: "timeout" })
    expect(await readFile(pidFile, "utf8")).toMatch(/^\d+\n$/)

    const next = await Promise.race([service.getSnapshot({ force: true }), deadline])
    expect(next.cached).toBe(false)
    expect(next.snapshot.groups[0]?.buckets[0]?.remainingPercent).toBe(50)
  } finally {
    clearTimeout(watchdog)
    try {
      if (!firstSettled) {
        const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim())
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL")
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
          }
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})
