import { execFile } from "node:child_process"
import { AgyNotFoundError, buildAgySpawnEnv, resolveAgyBinary } from "./acp-client.js"
import { formatQuotaBalance, formatQuotaPercent, formatResetCountdown, formatWindowLabel } from "./quota-format.js"
import type { AgyQuotaBucket, AgyQuotaGroup, AgyQuotaSnapshot } from "./rpc.js"

export { formatQuotaPercent, formatResetCountdown, formatWindowLabel }
export type { AgyQuotaBucket, AgyQuotaGroup, AgyQuotaSnapshot }

export const DEFAULT_QUOTA_TTL_MS = 90_000
export const DEFAULT_QUOTA_PRINT_TIMEOUT_SECONDS = 15
export const LOW_QUOTA_THRESHOLD_PERCENT = 20

export type AgyQuotaErrorCode =
  | "missing_binary"
  | "timeout"
  | "auth_required"
  | "malformed_json"
  | "invalid_payload"
  | "command_failed"

export class AgyQuotaError extends Error {
  readonly code: AgyQuotaErrorCode

  constructor(code: AgyQuotaErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "AgyQuotaError"
    this.code = code
  }
}

export interface QuotaCommandRequest {
  readonly binary: string
  readonly args: readonly string[]
  readonly env: Record<string, string | undefined>
  readonly cwd?: string
  readonly timeoutMs: number
}

export interface QuotaCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly timedOut?: boolean
  readonly errorCode?: string
  readonly errorMessage?: string
}

export type QuotaCommandRunner = (request: QuotaCommandRequest) => Promise<QuotaCommandResult>

export interface AgyQuotaFetchResult {
  readonly snapshot: AgyQuotaSnapshot
  readonly cached: boolean
}

export interface AgyQuotaServiceOptions {
  readonly ttlMs?: number
  readonly printTimeoutSeconds?: number
  readonly processTimeoutMs?: number
  readonly binaryPath?: string
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly getPlanTier?: () => string | null
  readonly runner?: QuotaCommandRunner
}

let testQuotaRunnerOverride: QuotaCommandRunner | undefined

/**
 * Test-only hook allowing `src/index.ts` integration tests to supply a
 * deterministic quota runner without spawning live `agy`.
 */
export function setQuotaRunnerForTests(runner: QuotaCommandRunner | undefined): void {
  testQuotaRunnerOverride = runner
}

function buildLegacyAgyUsageArgs(
  printTimeoutSeconds: number = DEFAULT_QUOTA_PRINT_TIMEOUT_SECONDS,
): string[] {
  const secs =
    Number.isFinite(printTimeoutSeconds) && printTimeoutSeconds > 0
      ? Math.round(printTimeoutSeconds)
      : DEFAULT_QUOTA_PRINT_TIMEOUT_SECONDS
  return ["-p", "/usage", "--output-format", "json", "--print-timeout", `${secs}s`]
}

export function defaultQuotaCommandRunner(request: QuotaCommandRequest): Promise<QuotaCommandResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: QuotaCommandResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    try {
      execFile(
        request.binary,
        [...request.args],
        {
          cwd: request.cwd,
          env: request.env as NodeJS.ProcessEnv,
          timeout: request.timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : String(stdout ?? "")
          const errOut = typeof stderr === "string" ? stderr : String(stderr ?? "")
          if (!error) {
            finish({ stdout: out, stderr: errOut, exitCode: 0 })
            return
          }
          const errObj = error as NodeJS.ErrnoException & {
            readonly killed?: boolean
            readonly signal?: string | null
            readonly code?: string | number
          }
          const timedOut = Boolean((errObj.killed && errObj.signal) || errObj.code === "ETIMEDOUT")
          const exitCode = typeof errObj.code === "number" ? errObj.code : null
          finish({
            stdout: out,
            stderr: errOut,
            exitCode,
            timedOut,
            errorCode: typeof errObj.code === "string" ? errObj.code : undefined,
            errorMessage: error.message,
          })
        },
      )
    } catch (err) {
      const errObj = err as NodeJS.ErrnoException
      finish({
        stdout: "",
        stderr: "",
        exitCode: null,
        errorCode: typeof errObj?.code === "string" ? errObj.code : undefined,
        errorMessage: err instanceof Error ? err.message : String(err),
      })
    }
  })
}

export function parseWindowSeconds(window: string): number | null {
  const normalized = window.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === "5h") return 5 * 3600
  if (normalized === "weekly" || normalized === "week" || normalized === "7d" || normalized === "1w") {
    return 7 * 86_400
  }
  if (normalized === "daily" || normalized === "day" || normalized === "1d" || normalized === "24h") {
    return 86_400
  }
  const match = /^(\d+)\s*([smhdw])$/.exec(normalized)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = match[2]
  if (unit === "s") return amount
  if (unit === "m") return amount * 60
  if (unit === "h") return amount * 3600
  if (unit === "d") return amount * 86_400
  if (unit === "w") return amount * 7 * 86_400
  return null
}

export function normalizeResetAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms) || ms <= 0) return null
  return trimmed
}

function defaultBucketName(window: string): string {
  const lower = window.trim().toLowerCase()
  if (lower === "5h") return "Five Hour Limit Remaining"
  if (lower === "weekly" || lower === "7d" || lower === "1w") return "Weekly Limit Remaining"
  if (lower === "daily" || lower === "1d" || lower === "24h") return "Daily Limit Remaining"
  return window ? `${window} Limit Remaining` : "Limit Remaining"
}

function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function isAuthErrorText(text: string): boolean {
  return /not (authenticated|logged in|signed in)|unauthenticated|authentication (failed|required|error)|login required|please sign in|sign in with ["']?agy|oauth.*(expired|invalid|failed)|invalid_grant|credentials? (not found|missing|expired)/i.test(
    text,
  )
}

function isTimeoutErrorText(text: string): boolean {
  return /print-timeout|timed out|timeout exceeded|deadline exceeded|context deadline/i.test(text)
}

function parseJsonObjectFromStdout(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new AgyQuotaError("malformed_json", "Antigravity CLI returned empty output for /usage.")
  }

  try {
    const direct = JSON.parse(trimmed)
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>
    }
    throw new AgyQuotaError(
      "malformed_json",
      "Antigravity CLI returned non-object JSON for /usage.",
    )
  } catch (err) {
    if (err instanceof AgyQuotaError) throw err
    // Fallback only if CLI emitted leading warning/banner text before a JSON object.
    const firstBrace = trimmed.indexOf("{")
    const lastBrace = trimmed.lastIndexOf("}")
    if (firstBrace > 0 && lastBrace > firstBrace) {
      const candidate = trimmed.slice(firstBrace, lastBrace + 1)
      try {
        const recovered = JSON.parse(candidate)
        if (
          recovered &&
          typeof recovered === "object" &&
          !Array.isArray(recovered) &&
          ("command" in recovered || "status" in recovered)
        ) {
          return recovered as Record<string, unknown>
        }
      } catch {}
    }
    throw new AgyQuotaError(
      "malformed_json",
      `Failed to parse JSON output from Antigravity quota check: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }
}

function extractSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function extractEligibilityInfo(payload: Record<string, unknown>): string {
  const cmdData = (payload.command as { readonly data?: unknown } | undefined)?.data
  const data =
    cmdData && typeof cmdData === "object" && !Array.isArray(cmdData)
      ? (cmdData as Record<string, unknown>)
      : undefined
  const eligibilityObj =
    data?.eligibility && typeof data.eligibility === "object" && !Array.isArray(data.eligibility)
      ? (data.eligibility as Record<string, unknown>)
      : undefined

  const msgCandidates = [
    data?.eligibilityMessage,
    data?.eligibility_message,
    eligibilityObj?.message,
    eligibilityObj?.reason,
    data?.ineligibleReason,
    data?.ineligible_reason,
    data?.error,
    data?.message,
  ]
  let message = ""
  for (const c of msgCandidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      message = c.trim()
      break
    }
  }

  const urlCandidates = [
    data?.appealUrl,
    data?.appeal_url,
    data?.verificationUrl,
    data?.verification_url,
    eligibilityObj?.appealUrl,
    eligibilityObj?.appeal_url,
    eligibilityObj?.verificationUrl,
    eligibilityObj?.verification_url,
    eligibilityObj?.url,
    data?.upgradeUri,
    data?.upgrade_uri,
  ]
  let link: string | null = null
  for (const c of urlCandidates) {
    const safe = extractSafeHttpsUrl(c)
    if (safe) {
      link = safe
      break
    }
  }

  if (message && link && !message.includes(link)) return `${message} (${link})`
  return message || link || ""
}

function extractPayloadErrorText(payload: Record<string, unknown>): string {
  const eligibility = extractEligibilityInfo(payload)
  const candidates = [
    payload.error,
    (payload.error as { readonly message?: unknown } | undefined)?.message,
    payload.message,
    (payload.command as { readonly error?: unknown } | undefined)?.error,
    eligibility,
    payload.response,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      const trimmed = c.trim()
      if (eligibility && !trimmed.includes(eligibility) && trimmed !== eligibility) {
        const linkOnly = extractSafeHttpsUrl(eligibility)
        if (linkOnly) return `${trimmed} (${linkOnly})`
      }
      return trimmed
    }
  }
  return ""
}

function extractPlanTierFromPayload(payload: Record<string, unknown>): string | null {
  const cmdData = (payload.command as { readonly data?: unknown } | undefined)?.data
  if (!cmdData || typeof cmdData !== "object") return null
  const data = cmdData as Record<string, unknown>
  const direct =
    typeof data.planTier === "string"
      ? data.planTier
      : typeof data.plan_tier === "string"
        ? data.plan_tier
        : typeof (data.tier as { readonly name?: unknown } | undefined)?.name === "string"
          ? ((data.tier as { readonly name: string }).name)
          : ""
  const trimmed = direct.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Both `agy usage --json` and print-mode `/usage` return the same JSON envelope.
 */
export function parseAgyUsageOutput(
  stdout: string,
  options?: {
    readonly fetchedAt?: number
    readonly planTier?: string | null
  },
): AgyQuotaSnapshot {
  const payload = parseJsonObjectFromStdout(stdout)

  const status = typeof payload.status === "string" ? payload.status.trim().toUpperCase() : undefined
  if (status && status !== "SUCCESS") {
    const detail = extractPayloadErrorText(payload)
    if (isAuthErrorText(detail)) {
      throw new AgyQuotaError(
        "auth_required",
        'Antigravity authentication required. Run "agy" in your terminal to sign in, then retry.',
      )
    }
    if (isTimeoutErrorText(detail)) {
      throw new AgyQuotaError(
        "timeout",
        `Antigravity quota check timed out${detail ? `: ${detail}` : "."}`,
      )
    }
    throw new AgyQuotaError(
      "command_failed",
      `Antigravity /usage returned status "${payload.status}"${detail ? `: ${detail}` : "."}`,
    )
  }

  const command = payload.command as Record<string, unknown> | undefined
  const data = command?.data as Record<string, unknown> | undefined
  const rawGroups = data?.groups
  const eligibilityInfo = extractEligibilityInfo(payload)
  if (!Array.isArray(rawGroups)) {
    const detail = eligibilityInfo || extractPayloadErrorText(payload)
    if (detail) {
      if (isAuthErrorText(detail)) {
        throw new AgyQuotaError(
          "auth_required",
          'Antigravity authentication required. Run "agy" in your terminal to sign in, then retry.',
        )
      }
      throw new AgyQuotaError("command_failed", detail)
    }
    throw new AgyQuotaError(
      "invalid_payload",
      'Antigravity /usage JSON did not contain "command.data.groups".',
    )
  }

  const groups: AgyQuotaGroup[] = []
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== "object") continue
    const g = rawGroup as Record<string, unknown>
    const groupName = typeof g.name === "string" && g.name.trim() ? g.name.trim() : "Models"
    const groupDesc =
      typeof g.description === "string" && g.description.trim() ? g.description.trim() : null
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : []
    const groupSlug = slugify(groupName) || "pool"

    const buckets: AgyQuotaBucket[] = []
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue
      const b = rawBucket as Record<string, unknown>
      const rawFrac =
        typeof b.remaining_fraction === "number"
          ? b.remaining_fraction
          : typeof b.remainingFraction === "number"
            ? b.remainingFraction
            : NaN
      // Missing balances are not exhausted. Disabled buckets can even carry
      // a numeric placeholder, so their status takes priority over both units.
      const disabled = b.disabled === true
      const rawAmount = b.remaining_amount ?? b.remainingAmount
      const amount = typeof rawAmount === "string" && /^\d+$/.test(rawAmount) ? Number(rawAmount) : rawAmount
      const remainingFraction = !disabled && Number.isFinite(rawFrac) ? Math.min(1, Math.max(0, rawFrac)) : null
      const remainingPercent = remainingFraction === null ? null : Math.round(remainingFraction * 1000) / 10
      const usedPercent = remainingPercent === null ? null : Math.round((100 - remainingPercent) * 10) / 10

      const windowStr = typeof b.window === "string" && b.window.trim() ? b.window.trim() : "unknown"
      const windowSeconds = parseWindowSeconds(windowStr)
      const id =
        typeof b.id === "string" && b.id.trim()
          ? b.id.trim()
          : `${groupSlug}-${slugify(windowStr) || "bucket"}`
      const name =
        typeof b.name === "string" && b.name.trim() ? b.name.trim() : defaultBucketName(windowStr)
      const resetAt = disabled ? null : normalizeResetAt(b.reset_time ?? b.resetAt)

      buckets.push({
        id,
        name,
        window: windowStr,
        windowSeconds,
        remainingFraction,
        remainingPercent,
        usedPercent,
        ...(disabled ? { disabled: true } : {}),
        ...(!disabled && remainingFraction === null && typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0
          ? { remainingAmount: amount } : {}),
        resetAt,
      })
    }

    // Order shorter windows first (e.g. 5h before weekly), preserving relative order on ties.
    buckets.sort((a, b) => {
      const aSec = a.windowSeconds ?? Number.POSITIVE_INFINITY
      const bSec = b.windowSeconds ?? Number.POSITIVE_INFINITY
      return aSec - bSec
    })

    groups.push({
      name: groupName,
      description: groupDesc,
      buckets,
    })
  }

  if (groups.length === 0 && eligibilityInfo) {
    groups.push({
      name: "Account Eligibility",
      description: eligibilityInfo,
      buckets: [],
    })
  }

  const explicitTier =
    typeof options?.planTier === "string" && options.planTier.trim()
      ? options.planTier.trim()
      : null
  const planTier = explicitTier ?? extractPlanTierFromPayload(payload)

  return {
    fetchedAt: options?.fetchedAt ?? Date.now(),
    planTier,
    groups,
  }
}

export class AgyQuotaService {
  private readonly ttlMs: number
  private readonly printTimeoutSeconds: number
  private readonly processTimeoutMs: number
  private readonly binaryPath?: string
  private readonly cwd?: string
  private readonly env?: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly getPlanTier?: () => string | null
  private readonly runner?: QuotaCommandRunner

  private cachedSnapshot: AgyQuotaSnapshot | null = null
  private inFlight: Promise<AgyQuotaSnapshot> | null = null

  constructor(options?: AgyQuotaServiceOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_QUOTA_TTL_MS
    this.printTimeoutSeconds =
      options?.printTimeoutSeconds ?? DEFAULT_QUOTA_PRINT_TIMEOUT_SECONDS
    this.processTimeoutMs =
      options?.processTimeoutMs ?? (this.printTimeoutSeconds + 5) * 1000
    this.binaryPath = options?.binaryPath
    this.cwd = options?.cwd
    this.env = options?.env
    this.now = options?.now ?? (() => Date.now())
    this.getPlanTier = options?.getPlanTier
    this.runner = options?.runner
  }

  getCachedSnapshot(): AgyQuotaSnapshot | null {
    return this.cachedSnapshot
  }

  clearCache(): void {
    this.cachedSnapshot = null
  }

  private withLatestPlanTier(snapshot: AgyQuotaSnapshot): AgyQuotaSnapshot {
    const liveTier = this.getPlanTier?.()?.trim() || null
    if (liveTier && snapshot.planTier !== liveTier) {
      return { ...snapshot, planTier: liveTier }
    }
    return snapshot
  }

  async getSnapshot(options?: { readonly force?: boolean }): Promise<AgyQuotaFetchResult> {
    const force = Boolean(options?.force)
    const now = this.now()

    if (!force && this.cachedSnapshot && now - this.cachedSnapshot.fetchedAt < this.ttlMs) {
      return {
        snapshot: this.withLatestPlanTier(this.cachedSnapshot),
        cached: true,
      }
    }

    // Single-flight deduplication: concurrent callers (including overlapping
    // force refreshes) share the same active quota check.
    if (this.inFlight) {
      const snapshot = await this.inFlight
      return {
        snapshot: this.withLatestPlanTier(snapshot),
        cached: false,
      }
    }

    const run = this.fetchLiveSnapshot()
    this.inFlight = run
    try {
      const snapshot = await run
      this.cachedSnapshot = snapshot
      return {
        snapshot: this.withLatestPlanTier(snapshot),
        cached: false,
      }
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null
      }
    }
  }

  private async fetchLiveSnapshot(): Promise<AgyQuotaSnapshot> {
    const sourceEnv = this.env ?? process.env
    const binary = this.binaryPath ?? resolveAgyBinary(sourceEnv)
    const runner = this.runner ?? testQuotaRunnerOverride ?? defaultQuotaCommandRunner
    const request = {
      binary,
      env: buildAgySpawnEnv(sourceEnv),
      cwd: this.cwd,
      timeoutMs: this.processTimeoutMs,
    }

    let args = ["usage", "--json"]
    let result: QuotaCommandResult
    try {
      result = await runner({ ...request, args })
      // Pre-1.5.22 agy rejects `usage` as a positional argument before doing any work.
      if (
        result.exitCode !== null &&
        result.exitCode !== 0 &&
        /^(?:error:\s*)?(?:unexpected argument|unknown (?:command|subcommand))\s+["']?usage["']?(?=[\s.]|$)/im.test(
          result.stderr,
        )
      ) {
        args = buildLegacyAgyUsageArgs(this.printTimeoutSeconds)
        result = await runner({ ...request, args })
      }
    } catch (err) {
      if (err instanceof AgyQuotaError) throw err
      if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new AgyQuotaError("missing_binary", new AgyNotFoundError(binary).message, {
          cause: err,
        })
      }
      throw new AgyQuotaError(
        "command_failed",
        `Failed to run "${binary} ${args.join(" ")}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      )
    }

    if (result.errorCode === "ENOENT") {
      throw new AgyQuotaError("missing_binary", new AgyNotFoundError(binary).message)
    }

    // On non-zero exits execFile's error message includes the command line,
    // whose `--print-timeout` flag would otherwise look like a timeout error.
    const combinedDiagnostics = [
      result.stderr,
      result.stdout,
      result.exitCode === null ? result.errorMessage : undefined,
    ]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join("\n")

    if (result.timedOut) {
      throw new AgyQuotaError(
        "timeout",
        `Antigravity quota check timed out after ${this.processTimeoutMs / 1000}s. Retry with /agy-usage refresh.`,
      )
    }

    // Even if exitCode is non-zero (or null due to spawn/signal error), try parsing
    // JSON first when stdout looks like a JSON envelope (agy may return structured
    // status/error JSON on stdout).
    const failedExecution =
      (result.exitCode !== 0 && result.exitCode !== null) ||
      (result.exitCode === null && Boolean(result.errorCode || result.errorMessage))
    if (failedExecution) {
      if (result.stdout.trim().startsWith("{")) {
        try {
          return parseAgyUsageOutput(result.stdout, {
            fetchedAt: this.now(),
            planTier: this.getPlanTier?.() ?? null,
          })
        } catch (parsedErr) {
          if (
            parsedErr instanceof AgyQuotaError &&
            (parsedErr.code === "auth_required" || parsedErr.code === "timeout")
          ) {
            throw parsedErr
          }
        }
      }
      if (isAuthErrorText(combinedDiagnostics)) {
        throw new AgyQuotaError(
          "auth_required",
          'Antigravity authentication required. Run "agy" in your terminal to sign in, then retry.',
        )
      }
      if (isTimeoutErrorText(combinedDiagnostics)) {
        throw new AgyQuotaError(
          "timeout",
          `Antigravity quota check timed out after ${this.printTimeoutSeconds}s. Retry with /agy-usage refresh.`,
        )
      }
      const detail = (result.stderr.trim() || result.errorMessage?.trim() || "").slice(0, 300)
      if (result.exitCode === null) {
        const codeTag = result.errorCode ? ` (${result.errorCode})` : ""
        throw new AgyQuotaError(
          "command_failed",
          `Failed to run "${binary} ${args.join(" ")}"${codeTag}${detail ? `: ${detail}` : "."}`,
        )
      }
      throw new AgyQuotaError(
        "command_failed",
        `Antigravity CLI exited with code ${result.exitCode} while checking /usage${detail ? `: ${detail}` : "."}`,
      )
    }

    if (!result.stdout.trim()) {
      if (isAuthErrorText(combinedDiagnostics)) {
        throw new AgyQuotaError(
          "auth_required",
          'Antigravity authentication required. Run "agy" in your terminal to sign in, then retry.',
        )
      }
      if (isTimeoutErrorText(combinedDiagnostics)) {
        throw new AgyQuotaError(
          "timeout",
          `Antigravity quota check timed out after ${this.printTimeoutSeconds}s. Retry with /agy-usage refresh.`,
        )
      }
    }

    return parseAgyUsageOutput(result.stdout, {
      fetchedAt: this.now(),
      planTier: this.getPlanTier?.() ?? null,
    })
  }
}

export function renderQuotaBar(remainingFraction: number, width: number = 10): string {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(remainingFraction) ? remainingFraction : 0))
  const filled = Math.round(clamped * width)
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled))
}

function formatCompactGroupName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return "Pool"
  if (/^gemini\s+models?$/i.test(trimmed)) return "Gemini"
  if (/^claude\s*(?:and|&|\/)\s*gpt(?:\s+models?)?$/i.test(trimmed)) return "Claude/GPT"
  const stripped = trimmed.replace(/\s+models?$/i, "").trim()
  return stripped || trimmed
}

function quotaGroupInfo(group: AgyQuotaGroup): string {
  const description = group.description?.replace(/\s+/g, " ").trim()
  return description && description !== group.name ? `${group.name}: ${description}` : group.name
}

/**
 * Formats a concise, single-line summary of an `AgyQuotaSnapshot` carrying all
 * key quota percentages and reset countdowns. Used for synthetic notice
 * `description` headers so OpenCode TUI (which renders only `description`) and
 * OpenChamber (which shows `description` as the collapsed notice title) display
 * the actual quota values immediately.
 */
export function formatQuotaSummary(
  snapshot: AgyQuotaSnapshot,
  options?: {
    readonly now?: number
  },
): string {
  const now = options?.now ?? Date.now()
  const prefix = snapshot.planTier
    ? `Antigravity Quota (${snapshot.planTier})`
    : "Antigravity Quota"

  const groupParts: string[] = []
  for (const group of snapshot.groups) {
    if (group.buckets.length === 0) {
      groupParts.push(quotaGroupInfo(group))
      continue
    }
    const bucketParts = group.buckets.map((bucket) => {
      const win = formatWindowLabel(bucket.window, { compact: true })
      const balance = formatQuotaBalance(bucket)
      const lowMark = bucket.remainingPercent !== null && bucket.remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT ? " ⚠️" : ""
      const reset = formatResetCountdown(bucket.resetAt, now, { compact: true })
      return `${win} ${balance}${lowMark}${reset ? ` (${reset})` : ""}`
    })
    groupParts.push(`${formatCompactGroupName(group.name)} ${bucketParts.join(", ")}`)
  }

  if (groupParts.length === 0) {
    return `${prefix}: No quota buckets returned`
  }

  return `${prefix}: ${groupParts.join(" · ")}`.replace(/\s+/g, " ").trim()
}

export function formatQuotaMarkdown(
  snapshot: AgyQuotaSnapshot,
  options?: {
    readonly cached?: boolean
    readonly now?: number
  },
): string {
  const now = options?.now ?? Date.now()
  const header = snapshot.planTier
    ? `### Antigravity Quota (${snapshot.planTier})`
    : "### Antigravity Quota"

  const rows: string[] = []
  const notes: string[] = []
  for (const group of snapshot.groups) {
    if (group.buckets.length === 0) {
      notes.push(`- ${quotaGroupInfo(group).replace(/[\\`*_[\]<>]/g, "\\$&")}`)
      continue
    }
    for (const bucket of group.buckets) {
      const win = formatWindowLabel(bucket.window)
      const balance = formatQuotaBalance(bucket)
      const lowMark = bucket.remainingPercent !== null && bucket.remainingPercent <= LOW_QUOTA_THRESHOLD_PERCENT ? " ⚠️" : ""
      const bar = bucket.remainingFraction === null ? "—" : `\`${renderQuotaBar(bucket.remainingFraction, 10)}\``
      const countdown = formatResetCountdown(bucket.resetAt, now) ?? "—"
      rows.push(`| ${group.name} | ${win} | ${balance}${lowMark} | ${bar} | ${countdown} |`)
    }
  }

  const ageSec = Math.max(0, Math.floor((now - snapshot.fetchedAt) / 1000))
  const freshness =
    options?.cached && ageSec >= 1
      ? `Cached ${ageSec}s ago`
      : "Updated just now"

  const sections = [header]
  if (rows.length) {
    sections.push([
      "| Pool | Window | Remaining | Bar | Resets |",
      "| :--- | :--- | ---: | :--- | :--- |",
      ...rows,
    ].join("\n"))
  }
  if (notes.length) sections.push(notes.join("\n"))
  if (!snapshot.groups.length) sections.push("_No quota buckets returned by Antigravity CLI._")
  sections.push(`_${freshness} · \`/agy-usage refresh\` to force refresh._`)
  return sections.join("\n\n")
}
