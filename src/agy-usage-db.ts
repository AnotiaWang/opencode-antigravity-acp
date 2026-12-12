import { existsSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import type { AcpPromptResult } from "./acp-client.js"

/**
 * Minimal read-only SQLite abstraction supporting both `bun:sqlite` (Bun /
 * OpenCode CLI runtime) and `node:sqlite` (`DatabaseSync`, Node >= 22.5)
 * without requiring static `bun:sqlite` type definitions in `tsconfig.json`.
 */
interface ReadonlySqliteStatement {
  get(...params: readonly unknown[]): unknown
  all(...params: readonly unknown[]): unknown[]
}

interface ReadonlySqliteDatabase {
  prepare(sql: string): ReadonlySqliteStatement
  close(): void
}

type SqliteDriver = (target: string) => ReadonlySqliteDatabase

let cachedDriver: SqliteDriver | null | undefined

function loadSqliteDriver(): SqliteDriver | null {
  if (cachedDriver !== undefined) return cachedDriver
  const req = createRequire(import.meta.url)

  // Prefer bun:sqlite when running under Bun (including OpenCode CLI).
  try {
    const bunSqlite = req("bun:sqlite") as {
      Database?: new (
        filename: string,
        options?: { readonly?: boolean; readwrite?: boolean; create?: boolean },
      ) => {
        query(sql: string): ReadonlySqliteStatement
        close(): void
      }
    }
    if (typeof bunSqlite?.Database === "function") {
      const BunDatabase = bunSqlite.Database
      cachedDriver = (target: string) => {
        const db = new BunDatabase(target, { readonly: true })
        return {
          prepare: (sql: string) => db.query(sql),
          close: () => db.close(),
        }
      }
      return cachedDriver
    }
  } catch {}

  // Fallback for Node >= 22.5 (node:sqlite).
  try {
    const nodeSqlite = req("node:sqlite") as {
      DatabaseSync?: new (
        filename: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): ReadonlySqliteStatement
        close(): void
      }
    }
    if (typeof nodeSqlite?.DatabaseSync === "function") {
      const NodeDatabase = nodeSqlite.DatabaseSync
      cachedDriver = (target: string) => {
        const db = new NodeDatabase(target, { readOnly: true })
        return {
          prepare: (sql: string) => db.prepare(sql),
          close: () => db.close(),
        }
      }
      return cachedDriver
    }
  } catch {}

  cachedDriver = null
  return null
}

/**
 * Converts an absolute filesystem path into a SQLite `file:` URI path
 * suitable for `?mode=ro&immutable=1` across POSIX and Windows.
 */
function toSqliteImmutableUri(dbPath: string): string {
  const resolved = path.resolve(dbPath)
  const normalized = resolved.replace(/\\/g, "/")
  const leadingSlash = normalized.startsWith("/") ? normalized : `/${normalized}`
  const encoded = leadingSlash
    .split("/")
    .map((segment, index) => (index === 1 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join("/")
  return `file:${encoded}?mode=ro&immutable=1`
}

function hasNonEmptyWalFile(dbPath: string): boolean {
  const walPath = `${dbPath}-wal`
  try {
    return existsSync(walPath) && statSync(walPath).size > 0
  } catch {
    return false
  }
}

/**
 * Opens an `agy` conversation SQLite DB strictly read-only.
 *
 * - First attempts normal read-only open (reads committed rows still in the
 *   live WAL).
 * - If SQLite refuses read-only open on a cleanly closed WAL database that no
 *   longer has a `-shm` file (`SQLITE_CANTOPEN` or `SQLITE_READONLY`), falls
 *   back to `?mode=ro&immutable=1` ONLY when there is no non-empty `-wal` file
 *   (so we never ignore uncheckpointed WAL data or create files in `agy`'s directory).
 */
function openAgyDbReadonly(dbPath: string): ReadonlySqliteDatabase | undefined {
  const open = loadSqliteDriver()
  if (!open) return undefined

  let db: ReadonlySqliteDatabase | undefined
  try {
    db = open(dbPath)
    // Force SQLite to actually open/validate the WAL/header (bun:sqlite defers
    // SQLITE_CANTOPEN on closed WAL DBs until first statement preparation).
    db.prepare("SELECT 1").get()
    return db
  } catch (err) {
    try {
      db?.close()
    } catch {}
    db = undefined
    const message = err instanceof Error ? err.message : ""
    if (
      message !== "unable to open database file" &&
      message !== "attempt to write a readonly database"
    ) {
      return undefined
    }
  }

  if (hasNonEmptyWalFile(dbPath)) {
    return undefined
  }

  try {
    db = open(toSqliteImmutableUri(dbPath))
    db.prepare("SELECT 1").get()
    return db
  } catch {
    try {
      db?.close()
    } catch {}
    return undefined
  }
}

interface ProtobufField {
  readonly fieldNumber: number
  readonly wireType: number
  readonly value: number | Uint8Array
}

function parseProtobufFields(buf: Uint8Array): ProtobufField[] | null {
  let i = 0
  const out: ProtobufField[] = []
  while (i < buf.length) {
    let tag = 0
    let shift = 0
    while (i < buf.length) {
      const b = buf[i++]
      tag += (b & 0x7f) * 2 ** shift
      if ((b & 0x80) === 0) break
      shift += 7
      if (shift > 49) return null
    }
    if (!Number.isSafeInteger(tag) || tag <= 0) return null
    const fieldNumber = Math.floor(tag / 8)
    const wireType = tag & 7
    if (fieldNumber <= 0) return null

    if (wireType === 0) {
      let val = 0
      let vShift = 0
      while (i < buf.length) {
        const b = buf[i++]
        val += (b & 0x7f) * 2 ** vShift
        if ((b & 0x80) === 0) break
        vShift += 7
        if (vShift > 49) return null
      }
      if (!Number.isSafeInteger(val) || val < 0) return null
      out.push({ fieldNumber, wireType, value: val })
    } else if (wireType === 2) {
      let len = 0
      let lShift = 0
      while (i < buf.length) {
        const b = buf[i++]
        len += (b & 0x7f) * 2 ** lShift
        if ((b & 0x80) === 0) break
        lShift += 7
        if (lShift > 35) return null
      }
      if (!Number.isSafeInteger(len) || len < 0 || i + len > buf.length) return null
      out.push({ fieldNumber, wireType, value: buf.subarray(i, i + len) })
      i += len
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return null
      out.push({ fieldNumber, wireType, value: buf.subarray(i, i + 8) })
      i += 8
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return null
      out.push({ fieldNumber, wireType, value: buf.subarray(i, i + 4) })
      i += 4
    } else {
      return null
    }
  }
  return out
}

export interface DecodedGenMetadataUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedReadTokens: number
  readonly thoughtTokens: number
}

/**
 * Decodes per-step token usage from an `agy` `gen_metadata.data` protobuf blob.
 *
 * Verified against `agy` 1.5.21 (`~/.gemini/antigravity-cli/conversations/*.db`):
 *   root.f1 (GenerationMetadata) -> f4 (ChatModelUsage):
 *     - f2: inputTokens (uncached prompt tokens)
 *     - f3: outputTokens (total output tokens, inclusive of thoughtTokens)
 *     - f5: cachedReadTokens
 *     - f9: thoughtTokens (reasoning tokens)
 *     - f10: textOutputTokens (non-thought output tokens; f3 === f9 + f10)
 */
export function decodeAgyGenMetadataUsage(raw: unknown): DecodedGenMetadataUsage | undefined {
  let bytes: Uint8Array | undefined
  if (raw instanceof Uint8Array) {
    bytes = raw
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw)
  }
  if (!bytes || bytes.length === 0) return undefined

  const top = parseProtobufFields(bytes)
  if (!top) return undefined
  const f1 = top.find((f) => f.fieldNumber === 1 && f.wireType === 2)?.value
  if (!(f1 instanceof Uint8Array)) return undefined

  const meta = parseProtobufFields(f1)
  if (!meta) return undefined
  const f4 = meta.find((f) => f.fieldNumber === 4 && f.wireType === 2)?.value
  if (!(f4 instanceof Uint8Array)) return undefined

  const usageFields = parseProtobufFields(f4)
  if (!usageFields) return undefined

  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let cachedReadTokens: number | undefined
  let thoughtTokens: number | undefined
  let textOutputTokens: number | undefined

  for (const field of usageFields) {
    if (field.wireType !== 0 || typeof field.value !== "number") continue
    if (field.fieldNumber === 2) inputTokens = field.value
    else if (field.fieldNumber === 3) outputTokens = field.value
    else if (field.fieldNumber === 5) cachedReadTokens = field.value
    else if (field.fieldNumber === 9) thoughtTokens = field.value
    else if (field.fieldNumber === 10) textOutputTokens = field.value
  }

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    thoughtTokens === undefined &&
    textOutputTokens === undefined
  ) {
    return undefined
  }

  const resolvedThought = thoughtTokens ?? 0
  const resolvedOutput =
    outputTokens !== undefined
      ? outputTokens
      : textOutputTokens !== undefined
        ? textOutputTokens + resolvedThought
        : resolvedThought

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: resolvedOutput,
    cachedReadTokens: cachedReadTokens ?? 0,
    thoughtTokens: resolvedThought,
  }
}

export function resolveAgyConversationsDir(options?: {
  readonly conversationsDir?: string
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
}): string {
  if (options?.conversationsDir) return path.resolve(options.conversationsDir)
  const env = options?.env ?? process.env
  const home = options?.homeDir || env.HOME || env.USERPROFILE || os.homedir()
  return path.join(home, ".gemini", "antigravity-cli", "conversations")
}

function resolveConversationDbPath(
  acpSessionId: string,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): string | undefined {
  const trimmed = acpSessionId.trim()
  if (!trimmed) return undefined
  // Reject path traversal or separators; agy session IDs are UUID-like basenames.
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return undefined
  }
  const dir = resolveAgyConversationsDir(options)
  return path.join(dir, `${trimmed}.db`)
}

/**
 * Captures the current `MAX(idx)` in `gen_metadata` before a turn starts.
 *
 * - Returns `-1` when the conversation DB does not exist yet (brand-new session
 *   before its first persisted step) or when `gen_metadata` is absent or empty.
 * - Returns the numeric `MAX(idx)` when the existing DB is read cleanly.
 * - Returns `undefined` when an existing DB cannot be opened/queried so the
 *   caller will NOT risk double-counting earlier turns on interrupt.
 */
export function readAgyUsageBaselineMaxIdx(
  acpSessionId: string,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): number | undefined {
  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!dbPath) return undefined
  if (!existsSync(dbPath)) return -1

  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined
  try {
    const row = db.prepare("SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata").get() as
      | { maxIdx?: unknown }
      | undefined
    const maxIdx = row?.maxIdx
    if (typeof maxIdx === "number" && Number.isInteger(maxIdx) && maxIdx >= -1) {
      return maxIdx
    }
    return undefined
  } catch (err) {
    if (err instanceof Error && err.message === "no such table: gen_metadata") return -1
    return undefined
  } finally {
    try {
      db.close()
    } catch {}
  }
}

export interface AgyUsageDeltaWithCursor {
  /**
   * Step usage using context-window semantics (matching OpenCode's ClaudeAISDK):
   * - `inputTokens` / `cachedReadTokens`: latest internal LLM call in the slice
   * - `outputTokens` / `thoughtTokens`: cumulative sum across all calls in the slice
   */
  readonly usage: NonNullable<AcpPromptResult["usage"]>
  /**
   * Raw additive sum across all decoded rows in this slice (used only for
   * subtracting emitted intermediate steps from a cumulative ACP `session/prompt`
   * response if SQLite is unavailable at turn end).
   */
  readonly sumUsage?: NonNullable<AcpPromptResult["usage"]>
  readonly maxIdx: number
}

/**
 * Reads token usage from `gen_metadata` rows written after `baselineMaxIdx`
 * (`WHERE idx > baselineMaxIdx`) and returns the highest decoded `idx` so
 * callers can advance an incremental cursor across intermediate tool-call
 * steps without double-counting.
 *
 * Follows OpenCode's `ClaudeAISDK` multi-step semantics:
 * - `inputTokens` and `cachedReadTokens` reflect the **latest** internal LLM
 *   call in the slice (actual context-window occupancy, preventing multi-step
 *   native tool loops from inflating context >100% and triggering false
 *   auto-compaction).
 * - `outputTokens` and `thoughtTokens` are **summed** across all calls in the
 *   slice so generated output accounting remains complete.
 *
 * Returns `undefined` on any read/decode failure or when no new steps with
 * usage data were recorded (caller records 0 usage).
 */
export function readAgyUsageDeltaWithCursor(
  acpSessionId: string,
  baselineMaxIdx: number | undefined,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): AgyUsageDeltaWithCursor | undefined {
  if (
    typeof baselineMaxIdx !== "number" ||
    !Number.isInteger(baselineMaxIdx) ||
    baselineMaxIdx < -1
  ) {
    return undefined
  }

  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!dbPath || !existsSync(dbPath)) return undefined

  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined

  try {
    const rows = db
      .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
      .all(baselineMaxIdx) as Array<{ idx?: unknown; data?: unknown }>
    if (!Array.isArray(rows) || rows.length === 0) return undefined

    let latestInputTokens = 0
    let latestCachedReadTokens = 0
    let sumInputTokens = 0
    let sumCachedReadTokens = 0
    let outputTokens = 0
    let thoughtTokens = 0
    let decodedRows = 0
    let maxIdx = baselineMaxIdx

    for (const row of rows) {
      const parsed = decodeAgyGenMetadataUsage(row?.data)
      if (!parsed) continue
      decodedRows++
      if (typeof row?.idx === "number" && Number.isInteger(row.idx) && row.idx > maxIdx) {
        maxIdx = row.idx
      }
      if (decodedRows === 1 || parsed.inputTokens + parsed.cachedReadTokens > 0) {
        latestInputTokens = parsed.inputTokens
        latestCachedReadTokens = parsed.cachedReadTokens
      }
      sumInputTokens += parsed.inputTokens
      sumCachedReadTokens += parsed.cachedReadTokens
      outputTokens += parsed.outputTokens
      thoughtTokens += parsed.thoughtTokens
    }

    if (decodedRows === 0) return undefined
    const totalTokens = latestInputTokens + latestCachedReadTokens + outputTokens
    const sumTotalTokens = sumInputTokens + sumCachedReadTokens + outputTokens
    if (totalTokens === 0 && sumTotalTokens === 0 && thoughtTokens === 0) return undefined

    return {
      usage: {
        inputTokens: latestInputTokens,
        outputTokens,
        cachedReadTokens: latestCachedReadTokens,
        cachedWriteTokens: 0,
        thoughtTokens,
        totalTokens,
      },
      sumUsage: {
        inputTokens: sumInputTokens,
        outputTokens,
        cachedReadTokens: sumCachedReadTokens,
        cachedWriteTokens: 0,
        thoughtTokens,
        totalTokens: sumTotalTokens,
      },
      maxIdx,
    }
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {}
  }
}

/**
 * Reads the single latest `gen_metadata` row for live context-window telemetry
 * when the matching tool step has not committed yet.
 */
export function readAgyLatestContextUsage(
  acpSessionId: string,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): { readonly idx: number; readonly usage: DecodedGenMetadataUsage } | undefined {
  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!dbPath || !existsSync(dbPath)) return undefined

  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined

  try {
    const row = db
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
      .get() as { idx?: unknown; data?: unknown } | undefined
    if (!row || typeof row.idx !== "number" || !Number.isInteger(row.idx)) return undefined
    const parsed = decodeAgyGenMetadataUsage(row.data)
    if (!parsed) return undefined
    if (parsed.inputTokens + parsed.cachedReadTokens <= 0) return undefined
    return { idx: row.idx, usage: parsed }
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {}
  }
}

export interface AgyToolStep {
  readonly background: boolean
  readonly generation?: { readonly idx: number; readonly usage: DecodedGenMetadataUsage }
}

function bytesField(fields: ProtobufField[] | null, number: number): Uint8Array | undefined {
  const value = fields?.find((f) => f.fieldNumber === number && f.wireType === 2)?.value
  return value instanceof Uint8Array ? value : undefined
}

/**
 * agy 1.5.28: tool step metadata.f4 identifies the ACP call; f20.f3
 * references the generating model call (shared by parallel tools). A
 * run_command gets task_details.f1 only when it has actually gone async.
 * Never infer either association from elapsed time or the command text.
 */
export function readAgyToolStep(
  acpSessionId: string,
  callId: string,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): AgyToolStep | undefined {
  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!callId || !dbPath || !existsSync(dbPath)) return undefined
  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined
  try {
    // Keep the lookup bounded even on long trajectories. instr is only a
    // prefilter: a quoted call ID in another tool's arguments is not a match.
    const rows = db.prepare(`
      SELECT idx, metadata, task_details FROM steps
      WHERE idx > (SELECT MAX(idx) FROM steps) - 128
        AND step_type = 132 AND instr(metadata, CAST(? AS BLOB)) > 0
      ORDER BY idx DESC LIMIT 8
    `).all(callId) as { idx: number; metadata: Uint8Array; task_details?: Uint8Array }[]
    const text = new TextDecoder()
    for (const row of rows) {
      const fields = parseProtobufFields(row.metadata)
      const call = bytesField(fields, 4)
      if (!call) continue
      const tool = parseProtobufFields(call)
      if (text.decode(bytesField(tool, 1)) !== callId) continue
      const background = text.decode(bytesField(tool, 2)) === "run_command" &&
        !!row.task_details &&
        text.decode(bytesField(parseProtobufFields(row.task_details), 1)) === `${acpSessionId}/task-${row.idx}`
      const ref = bytesField(fields, 20)
      const origin = ref && parseProtobufFields(ref)
      if (!origin || origin.find((f) => f.fieldNumber === 2)?.value !== row.idx) return { background }
      // Protobuf omits the default generation index (zero).
      const idx = origin.find((f) => f.fieldNumber === 3)?.value ?? 0
      if (typeof idx !== "number") return { background }
      try {
        const gen = db.prepare("SELECT data FROM gen_metadata WHERE idx = ?").get(idx) as { data?: unknown } | undefined
        const usage = decodeAgyGenMetadataUsage(gen?.data)
        if (usage) return { background, generation: { idx, usage } }
      } catch {
        // The command's task ID is still authoritative without gen_metadata.
      }
      return { background }
    }
  } catch {
    // Optional telemetry: older schemas or uncommitted steps are not evidence.
  } finally {
    try { db.close() } catch {}
  }
  return undefined
}

/**
 * Reads token usage from `gen_metadata` rows written after `baselineMaxIdx`
 * (`WHERE idx > baselineMaxIdx`) using latest-step input/cacheRead and
 * cumulative output/thought semantics.
 *
 * Returns `undefined` on any read/decode failure or when no new steps with
 * usage data were recorded (caller records 0 usage).
 */
export function readAgyUsageDelta(
  acpSessionId: string,
  baselineMaxIdx: number | undefined,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): AcpPromptResult["usage"] | undefined {
  return readAgyUsageDeltaWithCursor(acpSessionId, baselineMaxIdx, options)?.usage
}

const AGY_CHECKPOINT_STEP_TYPE = 23
const SUMMARY_TAG_RE = /<summary>([\s\S]*?)<\/summary>/i

function extractSummaryTag(raw: string): string | undefined {
  const match = SUMMARY_TAG_RE.exec(raw)
  const inner = (match ? match[1] : raw).trim()
  return inner.length > 0 ? inner : undefined
}

function findSummaryInProtobuf(buf: Uint8Array, depth: number): string | undefined {
  if (depth > 4) return undefined
  const fields = parseProtobufFields(buf)
  if (!fields) return undefined

  for (const field of fields) {
    if (field.wireType !== 2 || !(field.value instanceof Uint8Array)) continue
    if (field.value.length >= 19) {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(field.value)
      if (SUMMARY_TAG_RE.test(text)) {
        const extracted = extractSummaryTag(text)
        if (extracted) return extracted
      }
    }
  }

  if (depth < 4) {
    for (const field of fields) {
      if (field.wireType !== 2 || !(field.value instanceof Uint8Array)) continue
      const nested = findSummaryInProtobuf(field.value, depth + 1)
      if (nested) return nested
    }
  }
  return undefined
}

/**
 * Decodes the native checkpoint summary produced by `agy`'s built-in `/compact`
 * command from a `steps.step_payload` protobuf blob (`step_type = 23`).
 *
 * Verified against `agy` 1.5.23 (`~/.gemini/antigravity-cli/conversations/*.db`):
 *   root.f30 -> f5: UTF-8 string containing `<summary>...</summary>`.
 * Falls back to a bounded protobuf walk if field numbers shift across versions.
 */
export function decodeAgyCheckpointSummary(raw: unknown): string | undefined {
  let bytes: Uint8Array | undefined
  if (raw instanceof Uint8Array) {
    bytes = raw
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw)
  }
  if (!bytes || bytes.length === 0) return undefined

  // Fast path: root.f30.f5
  const top = parseProtobufFields(bytes)
  if (top) {
    const f30 = top.find((f) => f.fieldNumber === 30 && f.wireType === 2)?.value
    if (f30 instanceof Uint8Array) {
      const inner = parseProtobufFields(f30)
      const f5 = inner?.find((f) => f.fieldNumber === 5 && f.wireType === 2)?.value
      if (f5 instanceof Uint8Array && f5.length > 0) {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(f5)
        const extracted = extractSummaryTag(text)
        if (extracted) return extracted
      }
    }
  }

  return findSummaryInProtobuf(bytes, 0)
}

/**
 * Returns the current `MAX(idx)` of native checkpoint steps (`step_type = 23`)
 * in `agy`'s conversation SQLite DB (`-1` when none exist yet, `undefined` when
 * the DB cannot be read).
 */
export function readAgyCheckpointStepBaseline(
  acpSessionId: string,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): number | undefined {
  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!dbPath || !existsSync(dbPath)) return undefined

  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined

  try {
    const row = db
      .prepare("SELECT MAX(idx) AS maxIdx FROM steps WHERE step_type = ?")
      .get(AGY_CHECKPOINT_STEP_TYPE) as { maxIdx?: unknown } | undefined
    if (!row || row.maxIdx === null || row.maxIdx === undefined) return -1
    return typeof row.maxIdx === "number" && Number.isInteger(row.maxIdx) && row.maxIdx >= 0
      ? row.maxIdx
      : -1
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {}
  }
}

/**
 * Reads the latest native `/compact` checkpoint summary written to `agy`'s
 * `steps` table after `baselineStepIdx` (`WHERE step_type = 23 AND idx > ?`).
 */
export function readAgyLatestCheckpointSummary(
  acpSessionId: string,
  baselineStepIdx?: number,
  options?: { readonly conversationsDir?: string; readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
): string | undefined {
  const dbPath = resolveConversationDbPath(acpSessionId, options)
  if (!dbPath || !existsSync(dbPath)) return undefined

  const db = openAgyDbReadonly(dbPath)
  if (!db) return undefined

  try {
    const minIdx =
      typeof baselineStepIdx === "number" && Number.isInteger(baselineStepIdx) && baselineStepIdx >= -1
        ? baselineStepIdx
        : -1
    const row = db
      .prepare(
        "SELECT step_payload FROM steps WHERE step_type = ? AND idx > ? ORDER BY idx DESC LIMIT 1",
      )
      .get(AGY_CHECKPOINT_STEP_TYPE, minIdx) as { step_payload?: unknown } | undefined
    if (!row) return undefined
    return decodeAgyCheckpointSummary(row.step_payload)
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {}
  }
}
