import { Rpc } from "@opencode/plugin/rpc"

export type AcpMode = "turbo" | "auto" | "accept-edits" | "default" | "plan"
export type AcpMcpPassthroughMode = "off" | "manual" | "dedup" | "all"

export interface AcpMcpDuplicateInfo {
  readonly agyName: string
  readonly matchBy: "name" | "url" | "command"
  readonly source: "global" | "workspace" | "plugin"
  readonly disabledInAgy?: boolean
}

export interface AcpMcpServerSummary {
  readonly name: string
  readonly type: "local" | "remote"
  readonly disabled: boolean
  readonly enabled: boolean
  readonly duplicateOf?: AcpMcpDuplicateInfo
  readonly skippedByDedup?: boolean
  readonly authRequired?: boolean
}

export interface AgyQuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string
  readonly windowSeconds: number | null
  readonly remainingFraction: number | null
  readonly remainingPercent: number | null
  readonly usedPercent: number | null
  readonly remainingAmount?: number
  readonly disabled?: boolean
  readonly resetAt: string | null
}

export interface AgyQuotaGroup {
  readonly name: string
  readonly description: string | null
  readonly buckets: readonly AgyQuotaBucket[]
}

export interface AgyQuotaSnapshot {
  readonly fetchedAt: number
  readonly planTier: string | null
  readonly groups: readonly AgyQuotaGroup[]
}

export interface AgyUsageRpcResult {
  readonly ok: boolean
  readonly snapshot: AgyQuotaSnapshot | null
  readonly error: string | null
  readonly cached: boolean
}

export interface AcpContextUsage {
  readonly used: number
  readonly size: number | null
  /** Native model generation, shared by all tools from the same response. */
  readonly generationIndex?: number
  readonly inputTokens?: number
  readonly cachedReadTokens?: number
  readonly outputTokens?: number
  readonly source: "usage_update" | "gen_metadata"
  readonly updatedAt: number
}

export interface AcpSessionState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
  readonly sandboxEnabled: boolean
  readonly extraDirs: readonly string[]
  readonly mcpPassthroughMode: AcpMcpPassthroughMode
  readonly agyMcpCount: number
  readonly passthroughMcpServers: readonly string[]
  readonly availableMcpServers: readonly AcpMcpServerSummary[]
  readonly planTier: string | null
  readonly contextUsage: AcpContextUsage | null
}

const sessionIdSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const modeEnum = ["turbo", "auto", "accept-edits", "default", "plan"] as const
const mcpPassthroughModeEnum = ["off", "manual", "dedup", "all"] as const

const mcpDuplicateInfoSchema = {
  type: "object",
  properties: {
    agyName: { type: "string" },
    matchBy: { type: "string", enum: ["name", "url", "command"] },
    source: { type: "string", enum: ["global", "workspace", "plugin"] },
    disabledInAgy: { type: "boolean" },
  },
  required: ["agyName", "matchBy", "source"],
  additionalProperties: false,
} as const

const mcpServerSummarySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    type: { type: "string", enum: ["local", "remote"] },
    disabled: { type: "boolean" },
    enabled: { type: "boolean" },
    duplicateOf: mcpDuplicateInfoSchema,
    skippedByDedup: { type: "boolean" },
    authRequired: { type: "boolean" },
  },
  required: ["name", "type", "disabled", "enabled"],
  additionalProperties: false,
} as const

const nullableStringSchema = {
  anyOf: [{ type: "string" }, { type: "null" }],
} as const

const nullableNumberSchema = {
  anyOf: [{ type: "number" }, { type: "null" }],
} as const

const quotaBucketSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    window: { type: "string" },
    windowSeconds: nullableNumberSchema,
    remainingFraction: nullableNumberSchema,
    remainingPercent: nullableNumberSchema,
    usedPercent: nullableNumberSchema,
    remainingAmount: { type: "number" },
    disabled: { type: "boolean" },
    resetAt: nullableStringSchema,
  },
  required: [
    "id",
    "name",
    "window",
    "windowSeconds",
    "remainingFraction",
    "remainingPercent",
    "usedPercent",
    "resetAt",
  ],
  additionalProperties: false,
} as const

const quotaGroupSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: nullableStringSchema,
    buckets: { type: "array", items: quotaBucketSchema },
  },
  required: ["name", "description", "buckets"],
  additionalProperties: false,
} as const

const quotaSnapshotSchema = {
  type: "object",
  properties: {
    fetchedAt: { type: "number" },
    planTier: nullableStringSchema,
    groups: { type: "array", items: quotaGroupSchema },
  },
  required: ["fetchedAt", "planTier", "groups"],
  additionalProperties: false,
} as const

const usageResultSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    snapshot: { anyOf: [quotaSnapshotSchema, { type: "null" }] },
    error: nullableStringSchema,
    cached: { type: "boolean" },
  },
  required: ["ok", "snapshot", "error", "cached"],
  additionalProperties: false,
} as const

const contextUsageSchema = {
  type: "object",
  properties: {
    used: { type: "number" },
    size: nullableNumberSchema,
    generationIndex: { type: "number" },
    inputTokens: { type: "number" },
    cachedReadTokens: { type: "number" },
    outputTokens: { type: "number" },
    source: { type: "string", enum: ["usage_update", "gen_metadata"] },
    updatedAt: { type: "number" },
  },
  required: ["used", "size", "source", "updatedAt"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    mode: { type: "string", enum: modeEnum },
    codeModeEnabled: { type: "boolean" },
    starting: { type: "boolean" },
    acpSessionId: nullableStringSchema,
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    modelCount: { type: "number" },
    relayedToolCount: { type: "number" },
    lastError: nullableStringSchema,
    cooldownUntil: nullableNumberSchema,
    sandboxEnabled: { type: "boolean" },
    extraDirs: { type: "array", items: { type: "string" } },
    mcpPassthroughMode: { type: "string", enum: mcpPassthroughModeEnum },
    agyMcpCount: { type: "number" },
    passthroughMcpServers: { type: "array", items: { type: "string" } },
    availableMcpServers: { type: "array", items: mcpServerSummarySchema },
    planTier: nullableStringSchema,
    contextUsage: { anyOf: [contextUsageSchema, { type: "null" }] },
  },
  required: [
    "sessionID",
    "mode",
    "codeModeEnabled",
    "starting",
    "acpSessionId",
    "connected",
    "busy",
    "modelCount",
    "relayedToolCount",
    "lastError",
    "cooldownUntil",
    "sandboxEnabled",
    "extraDirs",
    "mcpPassthroughMode",
    "agyMcpCount",
    "passthroughMcpServers",
    "availableMcpServers",
    "planTier",
    "contextUsage",
  ],
  additionalProperties: false,
} as const

export const AcpRpc = Rpc.define({
  id: "antigravity-acp",
  methods: {
    getState: {
      input: sessionIdSchema,
      output: stateSchema,
    },
    setMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: modeEnum },
        },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    setCodeMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          codeModeEnabled: { type: "boolean" },
        },
        required: ["sessionID", "codeModeEnabled"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    setPassthroughMcp: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          serverName: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["sessionID", "serverName", "enabled"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    setMcpPassthroughMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: mcpPassthroughModeEnum },
        },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    resetSession: {
      input: sessionIdSchema,
      output: stateSchema,
    },
    warmSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: stateSchema,
    },
    reloadModels: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          modelCount: { type: "number" },
        },
        required: ["modelCount"],
        additionalProperties: false,
      },
    },
    getUsage: {
      input: {
        type: "object",
        properties: {
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: usageResultSchema,
    },
  },
  events: {
    stateChanged: {
      schema: stateSchema,
    },
  },
})
