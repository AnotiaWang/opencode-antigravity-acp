import { Rpc } from "@opencode/plugin/rpc"

export type AcpMode = "turbo" | "auto" | "accept-edits" | "default" | "plan"

export interface AcpMcpServerSummary {
  readonly name: string
  readonly type: "local" | "remote"
  readonly disabled: boolean
  readonly enabled: boolean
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
  readonly passthroughMcpServers: readonly string[]
  readonly availableMcpServers: readonly AcpMcpServerSummary[]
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

const mcpServerSummarySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    type: { type: "string", enum: ["local", "remote"] },
    disabled: { type: "boolean" },
    enabled: { type: "boolean" },
  },
  required: ["name", "type", "disabled", "enabled"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    mode: { type: "string", enum: modeEnum },
    codeModeEnabled: { type: "boolean" },
    starting: { type: "boolean" },
    acpSessionId: { anyOf: [{ type: "string" }, { type: "null" }] },
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    modelCount: { type: "number" },
    relayedToolCount: { type: "number" },
    lastError: { anyOf: [{ type: "string" }, { type: "null" }] },
    cooldownUntil: { anyOf: [{ type: "number" }, { type: "null" }] },
    sandboxEnabled: { type: "boolean" },
    extraDirs: { type: "array", items: { type: "string" } },
    passthroughMcpServers: { type: "array", items: { type: "string" } },
    availableMcpServers: { type: "array", items: mcpServerSummarySchema },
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
    "passthroughMcpServers",
    "availableMcpServers",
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
  },
  events: {},
})
