import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  decodeAgyGenMetadataUsage,
  readAgyUsageBaselineMaxIdx,
  readAgyUsageDelta,
} from "../src/agy-usage-db.js"
import { buildLocalCompactionSummary } from "../src/history-sanitizer.js"
import {
  SessionBridgeManager,
  buildUsage,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  bytes.push(v & 0x7f)
  return bytes
}

function encodeVarintField(fieldNumber: number, value: number): number[] {
  return [...encodeVarint(fieldNumber * 8), ...encodeVarint(value)]
}

function encodeBytesField(fieldNumber: number, payload: readonly number[]): number[] {
  return [...encodeVarint(fieldNumber * 8 + 2), ...encodeVarint(payload.length), ...payload]
}

/**
 * Encodes a synthetic `agy` `gen_metadata.data` protobuf blob matching
 * `root.f1 (GenerationMetadata) -> f4 (ChatModelUsage)`.
 */
function encodeGenMetadataBlob(usage: {
  readonly modelId?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly thoughtTokens?: number
  readonly textOutputTokens?: number
}): Uint8Array {
  const f4Payload: number[] = []
  if (usage.modelId !== undefined) f4Payload.push(...encodeVarintField(1, usage.modelId))
  if (usage.inputTokens !== undefined) f4Payload.push(...encodeVarintField(2, usage.inputTokens))
  if (usage.outputTokens !== undefined) f4Payload.push(...encodeVarintField(3, usage.outputTokens))
  if (usage.cachedReadTokens !== undefined) {
    f4Payload.push(...encodeVarintField(5, usage.cachedReadTokens))
  }
  if (usage.thoughtTokens !== undefined) f4Payload.push(...encodeVarintField(9, usage.thoughtTokens))
  if (usage.textOutputTokens !== undefined) {
    f4Payload.push(...encodeVarintField(10, usage.textOutputTokens))
  }
  const f1Payload = encodeBytesField(4, f4Payload)
  return new Uint8Array(encodeBytesField(1, f1Payload))
}

function createFakeCtx() {
  const store = new Map<string, string>()
  return {
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: string) =>
        Effect.sync(() => {
          store.set(k, v)
        }),
      remove: (k: string) =>
        Effect.sync(() => {
          store.delete(k)
        }),
    },
    session: {
      update: () => Effect.void,
      get: () => Effect.succeed({}),
      instructions: {
        entry: {
          list: () => Effect.succeed({ entries: [] }),
        },
      },
    },
    mcp: {
      list: () => Effect.succeed({}),
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetSharedCatalogForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("buildUsage() non-inclusive vs inclusive semantics", () => {
  test("preserves uncached input and full cacheRead for real agy acp non-inclusive responses (cacheRead < input)", () => {
    // Captured live from `agy acp` 1.5.21 on a 2-step turn:
    // totalTokens (27053) === inputTokens (15921) + cachedReadTokens (11014) + outputTokens (118)
    const u = buildUsage({
      inputTokens: 15_921,
      outputTokens: 118,
      cachedReadTokens: 11_014,
      cachedWriteTokens: 0,
      thoughtTokens: 58,
      totalTokens: 27_053,
    })
    expect(u.inputTokens.noCache).toBe(15_921)
    expect(u.inputTokens.cacheRead).toBe(11_014)
    expect(u.inputTokens.cacheWrite).toBe(0)
    expect(u.inputTokens.total).toBe(26_935)
    expect(u.outputTokens.total).toBe(118)
    expect(u.outputTokens.reasoning).toBe(58)
    expect(u.outputTokens.text).toBe(60)
  })

  test("preserves uncached input and tens of millions of cacheRead when cacheRead >> inputTokens", () => {
    // Real multi-step session totals (846c4369-2a08-46a3-ad90-ba35a1a37dac)
    const u = buildUsage({
      inputTokens: 1_007_706,
      outputTokens: 112_199,
      cachedReadTokens: 31_951_779,
      cachedWriteTokens: 0,
      thoughtTokens: 66_711,
      totalTokens: 33_071_684,
    })
    expect(u.inputTokens.noCache).toBe(1_007_706)
    expect(u.inputTokens.cacheRead).toBe(31_951_779)
    expect(u.inputTokens.cacheWrite).toBe(0)
    expect(u.inputTokens.total).toBe(32_959_485)
    expect(u.outputTokens.total).toBe(112_199)
    expect(u.outputTokens.reasoning).toBe(66_711)
    expect(u.outputTokens.text).toBe(45_488)
  })

  test("defaults to additive semantics when totalTokens is omitted, including snake_case and cacheWrite", () => {
    const u = buildUsage({
      input_tokens: 5_000,
      output_tokens: 400,
      cached_read_tokens: 40_000,
      cached_write_tokens: 1_200,
      thought_tokens: 150,
    })
    expect(u.inputTokens.noCache).toBe(5_000)
    expect(u.inputTokens.cacheRead).toBe(40_000)
    expect(u.inputTokens.cacheWrite).toBe(1_200)
    expect(u.inputTokens.total).toBe(46_200)
    expect(u.outputTokens.total).toBe(400)
    expect(u.outputTokens.reasoning).toBe(150)
    expect(u.outputTokens.text).toBe(250)
  })

  test("remains backwards-compatible with inclusive ACP servers where totalTokens === inputTokens + outputTokens", () => {
    const u = buildUsage({
      inputTokens: 1_000,
      outputTokens: 200,
      cachedReadTokens: 300,
      cachedWriteTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1_200,
    })
    expect(u.inputTokens.total).toBe(1_000)
    expect(u.inputTokens.cacheRead).toBe(300)
    expect(u.inputTokens.cacheWrite).toBe(100)
    expect(u.inputTokens.noCache).toBe(600)
    expect(u.outputTokens.total).toBe(200)
    expect(u.outputTokens.reasoning).toBe(50)
    expect(u.outputTokens.text).toBe(150)
  })

  test("derives total input from totalTokens - outputTokens when inputTokens is omitted", () => {
    const u = buildUsage({
      outputTokens: 250,
      cachedReadTokens: 800,
      totalTokens: 1_250,
    })
    expect(u.inputTokens.total).toBe(1_000)
    expect(u.inputTokens.cacheRead).toBe(800)
    expect(u.inputTokens.noCache).toBe(200)
  })

  test("returns all-undefined fields for missing, empty, or malformed usage payloads", () => {
    for (const bad of [undefined, {}, { inputTokens: -5, outputTokens: Number.NaN }]) {
      const u = buildUsage(bad as any)
      expect(u.inputTokens.total).toBeUndefined()
      expect(u.inputTokens.noCache).toBeUndefined()
      expect(u.inputTokens.cacheRead).toBeUndefined()
      expect(u.outputTokens.total).toBeUndefined()
    }
  })
})

describe("agy-usage-db SQLite + protobuf reader", () => {
  test("decodes gen_metadata protobuf blobs accurately and rejects malformed payloads", () => {
    const blob = encodeGenMetadataBlob({
      modelId: 1532,
      inputTokens: 9_191,
      outputTokens: 192,
      cachedReadTokens: 22_894,
      thoughtTokens: 56,
      textOutputTokens: 136,
    })
    expect(decodeAgyGenMetadataUsage(blob)).toEqual({
      inputTokens: 9_191,
      outputTokens: 192,
      cachedReadTokens: 22_894,
      thoughtTokens: 56,
    })
    expect(decodeAgyGenMetadataUsage(new Uint8Array())).toBeUndefined()
    expect(decodeAgyGenMetadataUsage(new Uint8Array([0xff, 0xff, 0xff]))).toBeUndefined()
    expect(decodeAgyGenMetadataUsage(null)).toBeUndefined()
  })

  test("reads live WAL delta across turns and closed-WAL immutable fallback", () => {
    const dir = makeTempDir("agy-usage-db-")
    const sid = "11111111-2222-3333-4444-555555555555"
    const dbPath = join(dir, `${sid}.db`)

    // Before DB exists: baseline is -1 (brand-new session)
    expect(readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir })).toBe(-1)
    expect(readAgyUsageDelta(sid, -1, { conversationsDir: dir })).toBeUndefined()

    const writer = new Database(dbPath)
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);")
    const insert = writer.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")

    // Turn 1 writes idx=0 and idx=1 while writer stays open (live WAL!)
    insert.run(
      0,
      encodeGenMetadataBlob({
        modelId: 1532,
        inputTokens: 20_000,
        outputTokens: 300,
        thoughtTokens: 200,
        textOutputTokens: 100,
      }),
    )
    insert.run(
      1,
      encodeGenMetadataBlob({
        modelId: 1532,
        inputTokens: 4_000,
        outputTokens: 150,
        cachedReadTokens: 20_000,
        thoughtTokens: 50,
        textOutputTokens: 100,
      }),
    )

    // Turn 1 delta from baseline -1
    expect(readAgyUsageDelta(sid, -1, { conversationsDir: dir })).toEqual({
      inputTokens: 24_000,
      outputTokens: 450,
      cachedReadTokens: 20_000,
      cachedWriteTokens: 0,
      thoughtTokens: 250,
      totalTokens: 44_450,
    })

    // Turn 2 captures baseline (= 1), writes idx=2
    const baseline2 = readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir })
    expect(baseline2).toBe(1)

    insert.run(
      2,
      encodeGenMetadataBlob({
        modelId: 1532,
        inputTokens: 1_500,
        outputTokens: 90,
        cachedReadTokens: 24_000,
        thoughtTokens: 40,
        textOutputTokens: 50,
      }),
    )

    // Turn 2 delta only counts idx=2 (never double-counts idx=0..1)
    expect(readAgyUsageDelta(sid, baseline2, { conversationsDir: dir })).toEqual({
      inputTokens: 1_500,
      outputTokens: 90,
      cachedReadTokens: 24_000,
      cachedWriteTokens: 0,
      thoughtTokens: 40,
      totalTokens: 25_590,
    })

    // Checkpoint and close writer, removing -wal and -shm so readonly open hits SQLITE_CANTOPEN
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    writer.close()
    for (const suffix of ["-wal", "-shm"]) {
      try {
        unlinkSync(dbPath + suffix)
      } catch {}
    }

    // Closed WAL without -shm still reads via immutable=1 fallback
    expect(readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir })).toBe(2)
    expect(readAgyUsageDelta(sid, 1, { conversationsDir: dir })).toEqual({
      inputTokens: 1_500,
      outputTokens: 90,
      cachedReadTokens: 24_000,
      cachedWriteTokens: 0,
      thoughtTokens: 40,
      totalTokens: 25_590,
    })
  })

  test("returns undefined cleanly on corrupted DB, missing table, invalid session ID, or undefined baseline", () => {
    const dir = makeTempDir("agy-usage-db-bad-")
    const badSid = "corrupt-session"
    writeFileSync(join(dir, `${badSid}.db`), "not a valid sqlite file")

    expect(readAgyUsageBaselineMaxIdx(badSid, { conversationsDir: dir })).toBeUndefined()
    expect(readAgyUsageDelta(badSid, -1, { conversationsDir: dir })).toBeUndefined()
    expect(readAgyUsageDelta(badSid, undefined, { conversationsDir: dir })).toBeUndefined()
    expect(readAgyUsageBaselineMaxIdx("../escape", { conversationsDir: dir })).toBeUndefined()
    expect(readAgyUsageDelta("../escape", -1, { conversationsDir: dir })).toBeUndefined()
  })
})

describe("SessionBridgeManager interrupted-turn SQLite fallback & normal turn fast-path", () => {
  test("steered turn recovers exact usage from agy SQLite gen_metadata delta instead of lastContextUsed", async () => {
    const dir = makeTempDir("agy-steer-usage-")
    const acpSid = "22222222-3333-4444-5555-666666666666"
    const dbPath = join(dir, `${acpSid}.db`)
    const db = new Database(dbPath)
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);")
    const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
    // Prior turn row (idx=0) — must NOT be counted in this steered turn
    insert.run(
      0,
      encodeGenMetadataBlob({
        inputTokens: 50_000,
        outputTokens: 500,
        cachedReadTokens: 100_000,
        thoughtTokens: 300,
      }),
    )

    let resolvePrompt!: (v: any) => void
    let onUpdateRef: any
    let deltaCalls = 0
    const bridge = new SessionBridgeManager(createFakeCtx(), "/tmp/acp-usage-steer", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: (sid) => readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir }),
      readUsageDbDelta: (sid, baseline) => {
        deltaCalls++
        return readAgyUsageDelta(sid, baseline, { conversationsDir: dir })
      },
      createProc: (opts) => {
        onUpdateRef = opts.onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: acpSid }),
          resumeSession: async () => ({ sessionId: acpSid }),
          setModel: async () => ({}),
          setMode: async () => ({}),
          closeSession: async () => ({}),
          notifyCancel: () => {},
          cancel: async () => {
            resolvePrompt({ stopReason: "cancelled" })
            return true
          },
          prompt: () =>
            new Promise((resolve) => {
              resolvePrompt = resolve
              // Emit a misleading usage_update + write 2 real steps into gen_metadata
              onUpdateRef?.(acpSid, { sessionUpdate: "usage_update", used: 350_000 })
              insert.run(
                1,
                encodeGenMetadataBlob({
                  inputTokens: 3_200,
                  outputTokens: 420,
                  cachedReadTokens: 150_000,
                  thoughtTokens: 220,
                }),
              )
              insert.run(
                2,
                encodeGenMetadataBlob({
                  inputTokens: 1_800,
                  outputTokens: 180,
                  cachedReadTokens: 153_200,
                  thoughtTokens: 80,
                }),
              )
            }),
          dispose: async () => {},
        } as any
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "work on task" }] }],
        headers: { "x-opencode-session-id": "ses-steer-usage" },
      } as any)

      const partsPromise = readAllParts(res.stream)
      await new Promise((r) => setTimeout(r, 10))
      await bridge.handleSteer("ses-steer-usage")
      const parts = await partsPromise
      const finish = parts.find((p) => p.type === "finish")

      expect(finish?.finishReason?.raw).toBe("steered")
      expect(deltaCalls).toBe(1)
      expect(finish?.usage.inputTokens.noCache).toBe(5_000)
      expect(finish?.usage.inputTokens.cacheRead).toBe(303_200)
      expect(finish?.usage.inputTokens.total).toBe(308_200)
      expect(finish?.usage.outputTokens.total).toBe(600)
      expect(finish?.usage.outputTokens.reasoning).toBe(300)
      expect(finish?.usage.outputTokens.text).toBe(300)
    } finally {
      await bridge.disposeAll()
      db.close()
    }
  })

  test("plugin_unloaded (disposeAll mid-turn) recovers DB delta and falls back to 0 when DB read fails", async () => {
    const dir = makeTempDir("agy-dispose-usage-")
    const acpSid = "33333333-4444-5555-6666-777777777777"
    const dbPath = join(dir, `${acpSid}.db`)
    const db = new Database(dbPath)
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);")
    const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")

    const bridge = new SessionBridgeManager(createFakeCtx(), "/tmp/acp-usage-dispose", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: (sid) => readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir }),
      readUsageDbDelta: (sid, baseline) => readAgyUsageDelta(sid, baseline, { conversationsDir: dir }),
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: acpSid }),
          resumeSession: async () => ({ sessionId: acpSid }),
          setModel: async () => ({}),
          setMode: async () => ({}),
          closeSession: async () => ({}),
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: () =>
            new Promise(() => {
              insert.run(
                0,
                encodeGenMetadataBlob({
                  inputTokens: 12_000,
                  outputTokens: 260,
                  cachedReadTokens: 88_000,
                  thoughtTokens: 110,
                }),
              )
            }),
          dispose: async () => {},
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "long run" }] }],
        headers: { "x-opencode-session-id": "ses-dispose-usage" },
      } as any)
      const partsPromise = readAllParts(res.stream)
      await new Promise((r) => setTimeout(r, 10))
      await bridge.disposeAll()
      const parts = await partsPromise
      const finish = parts.find((p) => p.type === "finish")

      expect(finish?.finishReason?.raw).toBe("plugin_unloaded")
      expect(finish?.usage.inputTokens.noCache).toBe(12_000)
      expect(finish?.usage.inputTokens.cacheRead).toBe(88_000)
      expect(finish?.usage.inputTokens.total).toBe(100_000)
      expect(finish?.usage.outputTokens.total).toBe(260)
      expect(finish?.usage.outputTokens.reasoning).toBe(110)
      expect(finish?.usage.outputTokens.text).toBe(150)
    } finally {
      db.close()
    }

    // Failure case: DB reader throws -> records 0 (undefined) cleanly without throwing
    const bridgeFail = new SessionBridgeManager(createFakeCtx(), "/tmp/acp-usage-fail", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: () => 0,
      readUsageDbDelta: () => {
        throw new Error("sqlite locked")
      },
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: "missing-db" }),
          resumeSession: async () => ({ sessionId: "missing-db" }),
          setModel: async () => ({}),
          setMode: async () => ({}),
          closeSession: async () => ({}),
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: () => new Promise(() => {}),
          dispose: async () => {},
        }) as any,
    })

    const lmFail = bridgeFail.createLanguageModel("gemini-4-neon")
    const resFail = await lmFail.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "long run" }] }],
      headers: { "x-opencode-session-id": "ses-dispose-fail" },
    } as any)
    const partsFailPromise = readAllParts(resFail.stream)
    await new Promise((r) => setTimeout(r, 10))
    await bridgeFail.disposeAll()
    const partsFail = await partsFailPromise
    const finishFail = partsFail.find((p) => p.type === "finish")
    expect(finishFail?.finishReason?.raw).toBe("plugin_unloaded")
    expect(finishFail?.usage.inputTokens.total).toBeUndefined()
    expect(finishFail?.usage.outputTokens.total).toBeUndefined()
  })

  test("normal end_turn with ACP usage uses protocol usage directly without querying SQLite delta", async () => {
    let deltaCalls = 0
    const bridge = new SessionBridgeManager(createFakeCtx(), "/tmp/acp-usage-normal", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: () => 5,
      readUsageDbDelta: () => {
        deltaCalls++
        return undefined
      },
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: "acp-normal-1" }),
          resumeSession: async () => ({ sessionId: "acp-normal-1" }),
          setModel: async () => ({}),
          setMode: async () => ({}),
          closeSession: async () => ({}),
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async () => ({
            stopReason: "end_turn",
            usage: {
              inputTokens: 15_921,
              outputTokens: 118,
              cachedReadTokens: 11_014,
              cachedWriteTokens: 0,
              thoughtTokens: 58,
              totalTokens: 27_053,
            },
          }),
          dispose: async () => {},
        }) as any,
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "ses-normal-usage" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(deltaCalls).toBe(0)
      expect(finish?.usage.inputTokens.noCache).toBe(15_921)
      expect(finish?.usage.inputTokens.cacheRead).toBe(11_014)
      expect(finish?.usage.inputTokens.total).toBe(26_935)
      expect(finish?.usage.outputTokens.text).toBe(60)
      expect(finish?.usage.outputTokens.reasoning).toBe(58)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("404 auto-continue merges two additive agy responses without losing uncached input", async () => {
    let callIdx = 0
    let onUpdateRef: any
    const bridge = new SessionBridgeManager(createFakeCtx(), "/tmp/acp-usage-404", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: () => -1,
      readUsageDbDelta: () => undefined,
      createProc: (opts) => {
        onUpdateRef = opts.onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: "acp-404-add" }),
          resumeSession: async () => ({ sessionId: "acp-404-add" }),
          setModel: async () => ({}),
          setMode: async () => ({}),
          closeSession: async () => ({}),
          notifyCancel: () => {},
          cancel: async () => true,
          prompt: async (sid: string) => {
            callIdx++
            if (callIdx === 1) {
              onUpdateRef?.(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "NOT_FOUND (code 404): Requested entity was not found." },
              })
              return {
                stopReason: "end_turn",
                usage: {
                  inputTokens: 10_000,
                  outputTokens: 100,
                  cachedReadTokens: 80_000,
                  thoughtTokens: 40,
                  totalTokens: 90_100,
                },
              }
            }
            onUpdateRef?.(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            })
            return {
              stopReason: "end_turn",
              usage: {
                inputTokens: 5_000,
                outputTokens: 200,
                cachedReadTokens: 95_000,
                thoughtTokens: 60,
                totalTokens: 100_200,
              },
            }
          },
          dispose: async () => {},
        } as any
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        headers: { "x-opencode-session-id": "ses-404-additive" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish?.usage.inputTokens.noCache).toBe(15_000)
      expect(finish?.usage.inputTokens.cacheRead).toBe(175_000)
      expect(finish?.usage.inputTokens.total).toBe(190_000)
      expect(finish?.usage.outputTokens.total).toBe(300)
      expect(finish?.usage.outputTokens.reasoning).toBe(100)
      expect(finish?.usage.outputTokens.text).toBe(200)
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("buildLocalCompactionSummary() repeated-compaction preservation", () => {
  test("chains prior compaction parts without wiping earlier turns or duplicating headers", () => {
    const first = buildLocalCompactionSummary([
      { role: "user", content: [{ type: "text", text: "Goal: fix billing usage bug in session-bridge.ts" }] },
      { role: "assistant", content: [{ type: "text", text: "Root cause: buildUsage() clamped cacheRead against inputTokens." }] },
    ])

    // Simulate a second auto-compaction where OpenCode passes the first summary
    // as a `{ type: "compaction", text }` part followed by new turns.
    const second = buildLocalCompactionSummary([
      { role: "user", content: [{ type: "compaction", text: first }] },
      { role: "user", content: [{ type: "text", text: "Also add SQLite gen_metadata fallback for steered turns." }] },
      { role: "assistant", content: [{ type: "text", text: "Implemented agy-usage-db.ts with WAL support." }] },
    ])

    expect(second).toContain("Goal: fix billing usage bug in session-bridge.ts")
    expect(second).toContain("Root cause: buildUsage() clamped cacheRead against inputTokens.")
    expect(second).toContain("Also add SQLite gen_metadata fallback for steered turns.")
    expect(second).toContain("Implemented agy-usage-db.ts with WAL support.")
    // Header appears exactly once (no nested boilerplate duplication)
    const headerMatches = second.match(/Local checkpoint of recent turns:/g) ?? []
    expect(headerMatches).toHaveLength(1)
  })

  test("retains richer context up to 24,000 chars default budget", () => {
    const longDetail = "DETAIL_BLOCK_" + "x".repeat(3_500)
    const summary = buildLocalCompactionSummary([
      { role: "user", content: [{ type: "text", text: `Turn 1 ${longDetail}` }] },
      { role: "assistant", content: [{ type: "text", text: `Reply 1 ${longDetail}` }] },
      { role: "user", content: [{ type: "text", text: `Turn 2 ${longDetail}` }] },
      { role: "assistant", content: [{ type: "text", text: `Reply 2 ${longDetail}` }] },
    ])
    expect(summary.length).toBeGreaterThan(10_000)
    expect(summary).toContain("Turn 1 DETAIL_BLOCK_")
    expect(summary).toContain("Reply 2 DETAIL_BLOCK_")
  })
})
