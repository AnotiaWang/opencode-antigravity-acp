import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const TOOL_NAME_PATTERN = /^[\w.-]{1,100}$/
const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_TRACKED_CHILDREN = 16
const DEFAULT_DEBOUNCE_MS = 300
const DEFAULT_FALLBACK_POLL_MS = 5_000
const MAX_PARENT_EMPTY_POLLS = 6
const SUBAGENT_CREATED_MARKER = "Created the following subagent:"

export interface AgyTranscriptPathOptions {
  readonly brainDir?: string
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
}

export interface AgySubagentProgressEvent {
  readonly childId: string
  readonly role: string
  readonly stepIndex: number
  readonly tools: readonly string[]
  readonly done: boolean
}

interface TranscriptCursor {
  byteOffset: number
  carry: string
}

interface TranscriptToolCall {
  readonly name?: unknown
  readonly args?: Record<string, unknown>
}

interface TranscriptEntry {
  readonly step_index?: unknown
  readonly source?: unknown
  readonly type?: unknown
  readonly status?: unknown
  readonly content?: unknown
  readonly tool_calls?: readonly TranscriptToolCall[]
}

interface ChildWatchState {
  readonly id: string
  readonly role: string
  readonly filePath: string
  readonly cursor: TranscriptCursor
  readonly stepTools: Map<number, string>
  watcher?: FSWatcher
  lastReportedStep: number
  done: boolean
}

export function resolveAgyBrainDir(options?: AgyTranscriptPathOptions): string {
  if (options?.brainDir) return path.resolve(options.brainDir)
  const env = options?.env ?? process.env
  const home = options?.homeDir || env.HOME || env.USERPROFILE || os.homedir()
  return path.join(home, ".gemini", "antigravity-cli", "brain")
}

export function resolveAgyTranscriptPath(
  sessionId: string,
  options?: AgyTranscriptPathOptions,
): string | undefined {
  const trimmed = sessionId.trim()
  if (!trimmed) return undefined
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return undefined
  }
  return path.join(
    resolveAgyBrainDir(options),
    trimmed,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  )
}

export function getAgyTranscriptEndOffset(
  sessionId: string,
  options?: AgyTranscriptPathOptions,
): number {
  const filePath = resolveAgyTranscriptPath(sessionId, options)
  if (!filePath) return 0
  try {
    return statSync(filePath).size
  } catch {
    return 0
  }
}

export function sanitizeSubagentRole(raw: unknown): string {
  if (typeof raw !== "string") return ""
  let text = raw.trim()
  // agy transcript.jsonl stores PLANNER_RESPONSE tool_calls[].args values as JSON-encoded strings.
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed === "string") text = parsed
    } catch {
      // Keep raw string if not valid JSON.
    }
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 100)
}

/**
 * Extracts a launched subagent UUID from `agy`'s `invoke_subagent` result block.
 * Only validates the UUID; never trusts or follows `logAbsoluteUri` from text.
 */
export function extractLaunchedSubagentId(content: unknown, parentId: string): string | undefined {
  if (typeof content !== "string") return undefined
  const markerIdx = content.indexOf(SUBAGENT_CREATED_MARKER)
  if (markerIdx === -1) return undefined
  const afterMarker = content.slice(markerIdx + SUBAGENT_CREATED_MARKER.length)
  const jsonStart = afterMarker.indexOf("{")
  if (jsonStart === -1) return undefined
  // Extract the first balanced JSON object after the marker.
  let depth = 0
  let inString = false
  let escaped = false
  let jsonEnd = -1
  for (let i = jsonStart; i < afterMarker.length; i++) {
    const ch = afterMarker[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === "{") {
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0) {
        jsonEnd = i + 1
        break
      }
    }
  }
  if (jsonEnd === -1) return undefined
  try {
    const parsed = JSON.parse(afterMarker.slice(jsonStart, jsonEnd)) as {
      readonly conversationId?: unknown
    }
    if (typeof parsed?.conversationId !== "string") return undefined
    const id = parsed.conversationId.trim()
    if (!UUID_PATTERN.test(id) || id === parentId) return undefined
    return id
  } catch {
    return undefined
  }
}

export function readNewTranscriptEntries(
  filePath: string,
  cursor: TranscriptCursor,
): TranscriptEntry[] {
  let size: number
  try {
    size = statSync(filePath).size
  } catch {
    return []
  }
  if (size < cursor.byteOffset) {
    cursor.byteOffset = 0
    cursor.carry = ""
  }
  if (size === cursor.byteOffset) return []

  const toRead = Math.min(size - cursor.byteOffset, MAX_READ_BYTES)
  let chunk: string
  let fd: number | undefined
  try {
    fd = openSync(filePath, "r")
    const buf = Buffer.allocUnsafe(toRead)
    const bytesRead = readSync(fd, buf, 0, toRead, cursor.byteOffset)
    if (bytesRead <= 0) return []
    cursor.byteOffset += bytesRead
    chunk = buf.subarray(0, bytesRead).toString("utf8")
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }

  const combined = cursor.carry + chunk
  const lines = combined.split("\n")
  cursor.carry = lines.pop() ?? ""

  const entries: TranscriptEntry[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as TranscriptEntry)
      }
    } catch {
      // Ignore malformed lines; transcripts are optional progress telemetry.
    }
  }
  return entries
}

export function formatSubagentProgressLine(event: AgySubagentProgressEvent): string {
  if (event.done) {
    return `\nSubagent — ${event.role}: step ${event.stepIndex} (done).\n`
  }
  const toolSuffix = event.tools.length > 0 ? ` (${event.tools.join(", ")})` : ""
  return `\nSubagent — ${event.role}: step ${event.stepIndex}${toolSuffix}.\n`
}

export interface AgySubagentWatcherOptions extends AgyTranscriptPathOptions {
  readonly initialParentOffset?: number
  readonly debounceMs?: number
  readonly fallbackPollMs?: number
  readonly canEmit?: () => boolean
  readonly onProgress: (event: AgySubagentProgressEvent) => void
}

/**
 * Watches `agy`'s documented plain-text `transcript.jsonl` files for native
 * `invoke_subagent` launches and streams incremental child progress using
 * `fs.watch` with a gentle fallback timer.
 *
 * Security invariants:
 * - Only trusts `GENERIC` launch rows whose `step_index` matches a preceding
 *   `PLANNER_RESPONSE` `invoke_subagent` tool call (`plannerStep + 1 + index`).
 * - Strictly validates child UUIDs and constructs child transcript paths under
 *   `brainDir`; never follows `logAbsoluteUri` or prompt/tool paths.
 */
export class AgySubagentProgressWatcher {
  private readonly parentId: string
  private readonly parentFilePath: string | undefined
  private readonly pathOptions: AgyTranscriptPathOptions
  private readonly debounceMs: number
  private readonly fallbackPollMs: number
  private readonly canEmit: () => boolean
  private readonly onProgress: (event: AgySubagentProgressEvent) => void

  private readonly parentCursor: TranscriptCursor
  private readonly pendingInvokeSteps = new Map<number, string>()
  private readonly roleHints: string[] = []
  private readonly children = new Map<string, ChildWatchState>()

  private expectedLaunches = 0
  private emptyParentPolls = 0
  private active = false
  private disposed = false

  private parentWatcher?: FSWatcher
  private debounceTimer?: ReturnType<typeof setTimeout>
  private fallbackTimer?: ReturnType<typeof setInterval>

  constructor(parentSessionId: string, options: AgySubagentWatcherOptions) {
    this.parentId = parentSessionId
    this.pathOptions = {
      brainDir: options.brainDir,
      homeDir: options.homeDir,
      env: options.env,
    }
    this.parentFilePath = resolveAgyTranscriptPath(parentSessionId, this.pathOptions)
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.fallbackPollMs = options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS
    this.canEmit = options.canEmit ?? (() => true)
    this.onProgress = options.onProgress
    this.parentCursor = {
      byteOffset: Math.max(0, options.initialParentOffset ?? 0),
      carry: "",
    }
  }

  /** Number of currently open OS `FSWatcher` handles (for diagnostics & leak tests). */
  get activeWatcherCount(): number {
    let count = this.parentWatcher ? 1 : 0
    for (const child of this.children.values()) {
      if (child.watcher) count++
    }
    return count
  }

  /** Whether any debounce or fallback timer is currently armed. */
  get hasActiveTimers(): boolean {
    return this.debounceTimer !== undefined || this.fallbackTimer !== undefined
  }

  noteLaunch(roleHint?: string): void {
    if (this.disposed) return
    this.expectedLaunches++
    const sanitized = sanitizeSubagentRole(roleHint)
    if (sanitized) this.roleHints.push(sanitized)
    this.emptyParentPolls = 0
    if (this.active) {
      this.ensureActiveHandles()
      this.scanNow()
    }
  }

  resume(): void {
    if (this.disposed || this.active) return
    if (this.expectedLaunches === 0 && this.children.size === 0) return
    this.active = true
    this.ensureActiveHandles()
    this.scanNow()
  }

  /**
   * Closes all FSWatchers and clears timers while keeping cursor offsets and
   * discovered children intact for multi-step turns that re-attach a controller.
   */
  pause(): void {
    this.active = false
    this.clearHandles()
  }

  dispose(): void {
    this.disposed = true
    this.active = false
    this.clearHandles()
    this.pendingInvokeSteps.clear()
    this.roleHints.length = 0
    this.children.clear()
  }

  private clearHandles(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer)
      this.fallbackTimer = undefined
    }
    if (this.parentWatcher) {
      try {
        this.parentWatcher.close()
      } catch {}
      this.parentWatcher = undefined
    }
    for (const child of this.children.values()) {
      if (child.watcher) {
        try {
          child.watcher.close()
        } catch {}
        child.watcher = undefined
      }
    }
  }

  private hasPendingWork(): boolean {
    const needsMoreLaunches =
      this.children.size < this.expectedLaunches && this.emptyParentPolls < MAX_PARENT_EMPTY_POLLS
    if (needsMoreLaunches) return true
    for (const child of this.children.values()) {
      if (!child.done) return true
    }
    return false
  }

  private scheduleScan(): void {
    if (!this.active || this.disposed) return
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this.scanNow()
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private ensureActiveHandles(): void {
    if (!this.active || this.disposed) return
    if (!this.hasPendingWork()) {
      this.clearHandles()
      return
    }
    const needParent =
      this.children.size < this.expectedLaunches && this.emptyParentPolls < MAX_PARENT_EMPTY_POLLS
    if (needParent) {
      if (!this.parentWatcher && this.parentFilePath && existsSync(this.parentFilePath)) {
        this.parentWatcher = this.tryWatchFile(this.parentFilePath)
      }
    } else if (this.parentWatcher) {
      try {
        this.parentWatcher.close()
      } catch {}
      this.parentWatcher = undefined
    }
    for (const child of this.children.values()) {
      if (!child.done && !child.watcher && existsSync(child.filePath)) {
        child.watcher = this.tryWatchFile(child.filePath)
      }
    }
    if (!this.fallbackTimer) {
      this.fallbackTimer = setInterval(() => this.scanNow(true), this.fallbackPollMs)
      this.fallbackTimer.unref?.()
    }
  }

  private tryWatchFile(filePath: string): FSWatcher | undefined {
    try {
      const watcher = watch(filePath, { persistent: false }, (eventType) => {
        if (eventType === "rename") {
          this.releaseWatcher(watcher)
        }
        this.scheduleScan()
      })
      watcher.on("error", () => {
        this.releaseWatcher(watcher)
      })
      return watcher
    } catch {
      return undefined
    }
  }

  private releaseWatcher(watcher: FSWatcher): void {
    try {
      watcher.close()
    } catch {}
    if (this.parentWatcher === watcher) this.parentWatcher = undefined
    for (const child of this.children.values()) {
      if (child.watcher === watcher) child.watcher = undefined
    }
  }

  scanNow(fromFallbackPoll = false): void {
    if (!this.active || this.disposed) return
    this.scanParent(fromFallbackPoll)
    if (this.canEmit()) {
      this.scanChildren()
    }
    this.ensureActiveHandles()
  }

  private scanParent(fromFallbackPoll: boolean): void {
    if (!this.parentFilePath || this.children.size >= this.expectedLaunches) return
    const beforeCount = this.children.size
    const entries = readNewTranscriptEntries(this.parentFilePath, this.parentCursor)
    for (const entry of entries) {
      const stepIdx = entry.step_index
      if (typeof stepIdx !== "number" || !Number.isSafeInteger(stepIdx) || stepIdx < 0) continue

      if (entry.type === "PLANNER_RESPONSE" && Array.isArray(entry.tool_calls)) {
        for (let i = 0; i < entry.tool_calls.length; i++) {
          const tc = entry.tool_calls[i]
          if (tc?.name !== "invoke_subagent") continue
          const role = sanitizeSubagentRole(tc.args?.Role ?? tc.args?.role)
          this.pendingInvokeSteps.set(stepIdx + 1 + i, role)
        }
        continue
      }

      if (
        entry.type === "GENERIC" &&
        entry.source === "MODEL" &&
        this.pendingInvokeSteps.has(stepIdx)
      ) {
        const plannerRole = this.pendingInvokeSteps.get(stepIdx) ?? ""
        this.pendingInvokeSteps.delete(stepIdx)
        const childId = extractLaunchedSubagentId(entry.content, this.parentId)
        if (!childId || this.children.has(childId) || this.children.size >= MAX_TRACKED_CHILDREN) continue
        const childFilePath = resolveAgyTranscriptPath(childId, this.pathOptions)
        if (!childFilePath) continue
        const fallbackRole = this.roleHints.shift() ?? ""
        const role = plannerRole || fallbackRole || childId.slice(0, 8)
        this.children.set(childId, {
          id: childId,
          role,
          filePath: childFilePath,
          cursor: { byteOffset: 0, carry: "" },
          stepTools: new Map(),
          lastReportedStep: -1,
          done: false,
        })
      }
    }

    if (this.children.size > beforeCount) {
      this.emptyParentPolls = 0
    } else if (fromFallbackPoll && this.children.size < this.expectedLaunches) {
      this.emptyParentPolls++
    }
  }

  private scanChildren(): void {
    for (const child of this.children.values()) {
      if (child.done) continue
      const entries = readNewTranscriptEntries(child.filePath, child.cursor)
      if (entries.length === 0) continue

      let latest: AgySubagentProgressEvent | undefined

      for (const entry of entries) {
        const stepIdx = entry.step_index
        if (typeof stepIdx !== "number" || !Number.isSafeInteger(stepIdx) || stepIdx < 0) continue

        if (entry.type === "PLANNER_RESPONSE") {
          const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
          if (toolCalls.length > 0) {
            const tools: string[] = []
            for (let i = 0; i < toolCalls.length; i++) {
              const name = toolCalls[i]?.name
              if (typeof name === "string" && TOOL_NAME_PATTERN.test(name)) {
                child.stepTools.set(stepIdx + 1 + i, name)
                if (!tools.includes(name) && tools.length < 3) {
                  tools.push(name)
                }
              }
            }
            latest = {
              childId: child.id,
              role: child.role,
              stepIndex: stepIdx,
              tools,
              done: false,
            }
          } else if (typeof entry.content === "string" && entry.content.trim().length > 0) {
            child.done = true
            latest = {
              childId: child.id,
              role: child.role,
              stepIndex: stepIdx,
              tools: [],
              done: true,
            }
            break
          }
          continue
        }

        if (entry.type === "GENERIC") {
          const tool = child.stepTools.get(stepIdx)
          latest = {
            childId: child.id,
            role: child.role,
            stepIndex: stepIdx,
            tools: tool ? [tool] : [],
            done: false,
          }
        }
      }

      if (latest && latest.stepIndex > child.lastReportedStep) {
        child.lastReportedStep = latest.stepIndex
        this.onProgress(latest)
      }

      if (child.done && child.watcher) {
        try {
          child.watcher.close()
        } catch {}
        child.watcher = undefined
      }
    }
  }
}
