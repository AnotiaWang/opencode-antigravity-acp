import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const DEFAULT_LEASE_DIR = path.join(os.tmpdir(), "opencode-antigravity-acp-leases")
export const DEFAULT_STALE_CORRUPT_MS = 5000
const MAX_ACQUIRE_RETRIES = 2

export interface AcpSessionLeaseRecord {
  readonly pid: number
  readonly instanceId: string
  readonly sessionID: string
  readonly acpSessionId: string
  readonly acquiredAt: number
}

export type AcpSessionLeaseAcquireResult =
  | { readonly acquired: true }
  | {
      readonly acquired: false
      readonly ownerPid: number
      readonly ownerSessionID?: string
    }

export interface AcpSessionLeaseOptions {
  readonly leaseDir?: string
  readonly pid?: number
  readonly instanceId?: string
  readonly isPidAlive?: (pid: number) => boolean
  readonly staleCorruptMs?: number
}

interface ParsedLeaseOwner {
  readonly pid: number
  readonly instanceId: string
  readonly sessionID?: string
}

/**
 * Checks whether a process PID is currently alive using signal 0.
 * `ESRCH` means the process does not exist; success or `EPERM` means it is alive.
 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    return false
  }
}

export function sanitizeLeaseFileName(acpSessionId: string): string {
  const safe = acpSessionId.replace(/[^a-zA-Z0-9_-]/g, "_")
  return `${safe || "_"}.lock`
}

function parseLeaseRecord(raw: string): ParsedLeaseOwner | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0) return null
    if (typeof rec.instanceId !== "string" || rec.instanceId.length === 0) return null
    return {
      pid: rec.pid,
      instanceId: rec.instanceId,
      ...(typeof rec.sessionID === "string" && rec.sessionID.length > 0
        ? { sessionID: rec.sessionID }
        : {}),
    }
  } catch {
    return null
  }
}

/**
 * Cross-process advisory lease manager keyed by `acpSessionId`.
 *
 * Uses atomic `O_CREAT | O_EXCL` (`"wx"`) lock files in a shared directory to
 * prevent two concurrent `opencode serve` daemons from co-driving the same
 * Antigravity ACP session and corrupting its Cortex trajectory.
 *
 * Fails open on unexpected filesystem errors (e.g. read-only tmpdir) so
 * single-daemon usage is never bricked.
 */
export class AcpSessionLeaseManager {
  readonly leaseDir: string
  readonly pid: number
  readonly instanceId: string
  private readonly isPidAlive: (pid: number) => boolean
  private readonly staleCorruptMs: number
  private readonly heldLeases = new Set<string>()

  constructor(options?: AcpSessionLeaseOptions) {
    this.leaseDir = options?.leaseDir ?? DEFAULT_LEASE_DIR
    this.pid = options?.pid ?? process.pid
    this.instanceId = options?.instanceId ?? crypto.randomUUID()
    this.isPidAlive = options?.isPidAlive ?? defaultIsPidAlive
    this.staleCorruptMs = options?.staleCorruptMs ?? DEFAULT_STALE_CORRUPT_MS
  }

  lockPathFor(acpSessionId: string): string {
    return path.join(this.leaseDir, sanitizeLeaseFileName(acpSessionId))
  }

  hasLease(acpSessionId: string): boolean {
    return this.heldLeases.has(acpSessionId)
  }

  get heldCount(): number {
    return this.heldLeases.size
  }

  tryAcquire(acpSessionId: string, sessionID: string): AcpSessionLeaseAcquireResult {
    if (!acpSessionId) return { acquired: true }

    try {
      fs.mkdirSync(this.leaseDir, { recursive: true, mode: 0o700 })
    } catch {
      // Fail-open on unexpected filesystem errors (e.g. read-only tmpdir).
      return { acquired: true }
    }

    const lockPath = this.lockPathFor(acpSessionId)
    const record: AcpSessionLeaseRecord = {
      pid: this.pid,
      instanceId: this.instanceId,
      sessionID,
      acpSessionId,
      acquiredAt: Date.now(),
    }
    const payload = JSON.stringify(record)

    for (let attempt = 0; attempt <= MAX_ACQUIRE_RETRIES; attempt++) {
      let fd: number | undefined
      try {
        fd = fs.openSync(lockPath, "wx", 0o600)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== "EEXIST") {
          // Unexpected filesystem error — fail-open.
          return { acquired: true }
        }
      }

      if (fd !== undefined) {
        try {
          fs.writeFileSync(fd, payload, "utf8")
        } catch {
          try {
            fs.closeSync(fd)
          } catch {}
          try {
            fs.unlinkSync(lockPath)
          } catch {}
          return { acquired: true }
        }
        try {
          fs.closeSync(fd)
        } catch {}
        this.heldLeases.add(acpSessionId)
        return { acquired: true }
      }

      // EEXIST: inspect existing lock file.
      let raw: string | undefined
      try {
        raw = fs.readFileSync(lockPath, "utf8")
      } catch (readErr) {
        const readCode = (readErr as NodeJS.ErrnoException)?.code
        if (readCode === "ENOENT") continue
        const staleOutcome = this.tryRemoveStaleCorrupt(lockPath)
        if (staleOutcome === "error") {
          return { acquired: true }
        }
        if (staleOutcome === "fresh") return { acquired: false, ownerPid: 0 }
        continue
      }

      const existing = parseLeaseRecord(raw)
      if (!existing) {
        const staleOutcome = this.tryRemoveStaleCorrupt(lockPath, raw)
        if (staleOutcome === "error") {
          return { acquired: true }
        }
        // Corrupt or partially written file within staleCorruptMs: treat as contended.
        if (staleOutcome === "fresh") return { acquired: false, ownerPid: 0 }
        continue
      }

      if (existing.pid === this.pid && existing.instanceId === this.instanceId) {
        try {
          fs.writeFileSync(lockPath, payload, { mode: 0o600 })
        } catch {
          // Keep owned even if refresh write fails.
        }
        this.heldLeases.add(acpSessionId)
        return { acquired: true }
      }

      if (!this.isPidAlive(existing.pid)) {
        try {
          // Recheck for a replacement since we read the dead owner's record.
          // The recheck and unlink are not atomic; a replacement can still race them.
          if (fs.readFileSync(lockPath, "utf8") !== raw) continue
          fs.unlinkSync(lockPath)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== "ENOENT") {
            return { acquired: true }
          }
        }
        continue
      }

      return {
        acquired: false,
        ownerPid: existing.pid,
        ...(existing.sessionID ? { ownerSessionID: existing.sessionID } : {}),
      }
    }

    this.heldLeases.delete(acpSessionId)
    return { acquired: false, ownerPid: 0 }
  }

  release(acpSessionId: string): void {
    if (!acpSessionId) return
    this.heldLeases.delete(acpSessionId)
    const lockPath = this.lockPathFor(acpSessionId)
    try {
      const raw = fs.readFileSync(lockPath, "utf8")
      const existing = parseLeaseRecord(raw)
      if (!existing) return
      if (existing.pid !== this.pid || existing.instanceId !== this.instanceId) return
      fs.unlinkSync(lockPath)
    } catch {
      // Ignore ENOENT or unexpected fs errors on cleanup.
    }
  }

  releaseAll(): void {
    if (this.heldLeases.size === 0) return
    const ids = [...this.heldLeases]
    this.heldLeases.clear()
    for (const id of ids) {
      this.release(id)
    }
  }

  private tryRemoveStaleCorrupt(
    lockPath: string,
    originalRaw?: string,
  ): "removed" | "missing" | "fresh" | "changed" | "error" {
    let stat: fs.Stats
    try {
      stat = fs.statSync(lockPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      return code === "ENOENT" ? "missing" : "error"
    }

    if (Date.now() - stat.mtimeMs <= this.staleCorruptMs) {
      return "fresh"
    }

    try {
      const currentRaw = fs.readFileSync(lockPath, "utf8")
      if ((originalRaw !== undefined && currentRaw !== originalRaw) || parseLeaseRecord(currentRaw)) {
        return "changed"
      }
      const currentStat = fs.statSync(lockPath)
      if (currentStat.dev !== stat.dev || currentStat.ino !== stat.ino || currentStat.mtimeMs !== stat.mtimeMs) {
        return "changed"
      }
      // As with dead-PID cleanup, the final recheck and unlink are not atomic.
      fs.unlinkSync(lockPath)
      return "removed"
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      return code === "ENOENT" ? "missing" : "error"
    }
  }
}
