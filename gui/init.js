// Antigravity ACP GUI plugin for OpenCode Desktop (Psychoscript / Rune, contract 1.22).
// Styled and structured to match OpenCode Desktop 2.6.7's native chrome & surface division:
//   - Compact composer pill + quick-controls popover (never overflows viewport; native segmented
//     tracks, switches, hairline dividers, context progress ring, and quiet quota summary)
//   - Dedicated Antigravity Usage modal dialog (matching OpenCode's built-in Usage dialog)
//   - Command Palette actions (/agy-reset, /agy-reload, and Antigravity Quota dialog)
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const {
  PROVIDER_ID,
  RPC_ID,
  ERROR_BACKOFF_MS,
  MODE_LABELS,
  MODE_OPTIONS,
  MCP_MODE_OPTIONS,
  fmtErr,
  contextPercent,
  contextTone,
  formatContextSegment,
  formatContextSummary,
  contextDetail,
  formatWindowLabel,
  formatQuotaBalance,
  formatResetCountdown,
  formatQuotaGroupName,
  quotaTone,
  formatUpdatedAgo,
} = require("./format.js")

// ---------------------------------------------------------------------------
// Frozen OpenCode 2.6.7 native chrome typography & layout constants
// (Matches OpenCode Desktop's built-in details, usage, goal, and context plugins)
// ---------------------------------------------------------------------------

const LINE = Object.freeze({ size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 })
const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 })
const SUB = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.02 })
const SUB_MED = Object.freeze({ size: 12, weight: "medium", lineHeight: 16, tracking: -0.02 })
const MICRO = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, tracking: 0.01 })
const TAG_TEXT = Object.freeze({ size: 11, weight: "medium", lineHeight: 12, tracking: 0.02, noWrap: true })

const HAIRLINE = Object.freeze({ w: "full", h: 0.5, fill: "border-base" })
const HAIRLINE_WEAK = Object.freeze({ w: "full", h: 0.5, fill: "border-weak" })
const DOT_BOX = Object.freeze({ w: 3, h: 3, center: true, shrink: false })
const INLINE_DOT = Object.freeze({ w: 1.5, h: 1.5, radius: 0.75, fill: "icon-weak" })
const STATUS_DOT = Object.freeze({ w: 6, h: 6, radius: 3, shrink: false })
const STATUS_RING = Object.freeze({ w: 6, h: 6, radius: 3, borderWidth: 1, shrink: false })
const ICON_SM = Object.freeze({ size: 14, color: "icon-weak", shrink: false })
const ICON_MD = Object.freeze({ size: 15, color: "icon-weak", shrink: false })

const SEGMENT_TRACK = Object.freeze({
  role: "group",
  w: "full",
  pad: 2,
  gap: 2,
  radius: 7,
  fill: "surface-2",
})

const MCP_ROW_STYLE = Object.freeze({
  w: "full",
  minH: 28,
  px: 6,
  py: 3,
  gap: 8,
  align: "center",
  radius: 5,
  hoverTransition: "instant",
})

const FOOTER_ACTION = Object.freeze({
  role: "button",
  h: 26,
  px: 8,
  gap: 6,
  align: "center",
  radius: 5,
  hover: "surface-hover",
  press: "surface-press",
  hoverTransition: "instant",
})

// Proportional flex weights so 4-character Chinese labels ("接受编辑") never truncate in 320pt popovers.
const MODE_WEIGHTS = Object.freeze({
  turbo: 1.08,
  auto: 0.88,
  "accept-edits": 1.48,
  default: 0.88,
  plan: 0.88,
})

// ---------------------------------------------------------------------------
// Shared OpenCode-native UI primitives
// ---------------------------------------------------------------------------

/** @param {SemanticToken} color @param {boolean} [hollow] @param {string} [help] */
function statusDot(color, hollow, help) {
  if (hollow) {
    return ui.box(STATUS_RING, { border: color, help })
  }
  return ui.box(STATUS_DOT, { fill: color, help })
}

/** @param {string} text @param {"neutral" | "accent" | "warning" | "danger"} [tone] @param {string} [key] */
function flatTag(text, tone, key) {
  const fill =
    tone === "warning"
      ? "status-warning-bg"
      : tone === "danger"
        ? "status-danger-bg"
        : tone === "accent"
          ? "accent-subtle"
          : "surface-3"
  const color =
    tone === "warning"
      ? "status-warning"
      : tone === "danger"
        ? "status-danger-strong"
        : tone === "accent"
          ? "text-interactive"
          : "text-muted"
  return ui.row({ key, h: 16, px: 5, radius: 3, align: "center", shrink: false, fill }, [
    ui.text(text, TAG_TEXT, { color }),
  ])
}

/** @param {number} percent @param {"ok" | "low" | "critical"} tone @param {number} [height] */
function meterTrack(percent, tone, height) {
  const h = height || 6
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const frac = clamped / 100
  const fill =
    tone === "critical"
      ? "status-danger-strong"
      : tone === "low"
        ? "status-warning"
        : "surface-inverse"
  const children = []
  if (frac > 0) children.push(ui.box({ h, grow: frac, fill }))
  if (frac < 1) children.push(ui.spacer({ grow: 1 - frac }))
  return ui.row(
    {
      w: "full",
      h,
      radius: Math.min(3, h / 2),
      fill: "surface-3",
      clip: true,
    },
    children,
  )
}

/**
 * Quiet OpenCode-native recessed segmented control (`surface-2` track + elevated `bg-base` thumb).
 * @param {string} key
 * @param {readonly { id: string, label: string, detail?: string }[]} options
 * @param {string} activeId
 * @param {string | null} savingId
 * @param {boolean} disabled
 * @param {(id: string) => void} onSelect
 * @param {Record<string, number>} [weights]
 */
function segmentedTrack(key, options, activeId, savingId, disabled, onSelect, weights) {
  return ui.row(
    SEGMENT_TRACK,
    { key },
    options.map((opt) => {
      const active = activeId === opt.id
      const isSaving = savingId === opt.id
      const isDisabled = disabled || isSaving
      const grow = (weights && weights[opt.id]) || 1
      return ui.row(
        {
          key: `${key}-${opt.id}`,
          role: "button",
          label: opt.label,
          help: opt.detail,
          helpSide: "top",
          h: 24,
          px: 4,
          grow,
          shrink: true,
          minW: 0,
          center: true,
          gap: 4,
          radius: 5,
          fill: active ? "bg-base" : undefined,
          border: active ? "border-weak" : undefined,
          borderWidth: active ? 0.5 : undefined,
          shadow: active ? "raised" : undefined,
          hover: active || isDisabled ? undefined : "surface-hover",
          press: active || isDisabled ? undefined : "surface-press",
          hoverTransition: "instant",
          opacity: disabled && !active && !isSaving ? 0.55 : undefined,
          disabled: isDisabled,
          onPress: isDisabled ? undefined : () => onSelect(opt.id),
        },
        [
          isSaving ? ui.loader({ size: 11 }) : null,
          ui.text(opt.label, active ? SUB_MED : SUB, {
            color: active ? "text-chrome" : "text-muted",
            noWrap: true,
            truncate: true,
          }),
        ],
      )
    }),
  )
}

/**
 * `Spend`: tabular balance + subtle dot + reset countdown (mirrors OpenCode's Usage dialog).
 * @param {string} balanceText
 * @param {string | null} resetText
 * @param {"ok" | "low" | "critical" | "muted"} tone
 * @param {boolean} [large]
 */
function quotaReadout(balanceText, resetText, tone, large) {
  const balanceColor =
    tone === "critical"
      ? "status-danger-strong"
      : tone === "low"
        ? "status-warning"
        : tone === "muted"
          ? "text-faint"
          : "text-chrome"
  const numStyle = large ? LINE_MED : SUB_MED
  const subStyle = large ? LINE : MICRO
  const children = [
    ui.text(balanceText, numStyle, {
      tabular: true,
      noWrap: true,
      color: balanceColor,
    }),
  ]
  if (resetText) {
    children.push(ui.box(DOT_BOX, [ui.box(INLINE_DOT)]))
    children.push(
      ui.text(resetText, subStyle, {
        color: large ? "text-muted" : "text-faint",
        truncate: true,
        shrink: true,
        minW: 0,
      }),
    )
  }
  return ui.row({ align: "center", gap: 5, shrink: true, minW: 0 }, children)
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const Popover = ctx.GetService("Popover")
  const Dialog = ctx.GetService("Dialog")
  const changed = ctx.CreateSignal()

  /** @type {Map<string, any>} */
  const sessions = new Map()
  let usage = { snapshot: null, loading: false, error: null }
  let usageInFlight = null
  let usageRequestSeq = 0
  let actionError = null
  const saving = { mode: null, codeMode: false, mcpMode: null, mcp: null, reloading: false, resetting: false }
  /** @type {boolean | null} null = follow mcpMode (expanded unless "off") */
  let mcpExpanded = null
  let tickUntil = 0
  let ticking = false
  let lastMenuRenderAt = 0
  let lastDialogRenderAt = 0
  let lastMenuFetchAt = 0
  let lastSessionId = ""
  let lastDirectory = ""
  let dialogSessionId = ""
  let dialogDirectory = ""
  let disposed = false

  ctx.Disposing.Connect(() => {
    disposed = true
  })

  /** @param {string} sessionID */
  function entryOf(sessionID) {
    let e = sessions.get(sessionID)
    if (!e) {
      e = {
        sessionID,
        directory: "",
        state: null,
        loaded: false,
        loading: false,
        failedAt: 0,
        warming: false,
        warmFailedAt: 0,
        gen: 0,
        appliedGen: 0,
        mutating: 0,
        pollScheduled: false,
        cooldownHandled: 0,
      }
      sessions.set(sessionID, e)
    }
    return e
  }

  /** @param {string} sessionID */
  function nextGen(sessionID) {
    const e = entryOf(sessionID)
    e.gen += 1
    return e.gen
  }

  /**
   * Call a method on the antigravity-acp RPC. The server wraps results as `{ output }`.
   * @param {string} method
   * @param {Record<string, any>} input
   * @param {string | undefined} directory
   */
  async function rpc(method, input, directory) {
    const res = await Server.RpcAsync(RPC_ID, method, input || {}, directory ? { directory } : undefined)
    const body = res && res.json
    if (!res || !res.ok) {
      let msg = (res && (res.error || res.text)) || "RPC request failed"
      if (body && typeof body === "object" && typeof body.message === "string" && body.message) msg = body.message
      throw new Error(String(msg))
    }
    if (body && typeof body === "object" && "_tag" in body && body._tag === "RpcError") {
      throw new Error(String(body.message || "RPC error"))
    }
    return body && typeof body === "object" && "output" in body ? body.output : body
  }

  // -------------------------------------------------------------------------
  // State: fetch, warm, push events
  // -------------------------------------------------------------------------

  /** @param {string} sessionID @param {any} next @param {number} gen */
  function applyState(sessionID, next, gen) {
    if (disposed || !next || typeof next !== "object" || typeof next.sessionID !== "string") return
    const e = entryOf(sessionID)
    if (gen < e.appliedGen) return
    e.appliedGen = gen
    e.state = next
    e.loaded = true
    e.failedAt = 0
    if (next.starting) scheduleStartingPoll(sessionID)
    if (next.cooldownUntil && next.cooldownUntil > Date.now()) ensureTicker(next.cooldownUntil)
    changed.Fire()
  }

  /** @param {any} next */
  function applyPush(next) {
    if (disposed || !next || typeof next !== "object" || typeof next.sessionID !== "string") return
    const sessionID = next.sessionID
    if (!sessionID) return
    const e = entryOf(sessionID)
    if (e.mutating > 0 && e.state) {
      e.state = {
        ...e.state,
        starting: next.starting,
        connected: next.connected,
        busy: next.busy,
        lastError: next.lastError,
        cooldownUntil: next.cooldownUntil,
        contextUsage: next.contextUsage,
        modelCount: next.modelCount,
        relayedToolCount: next.relayedToolCount,
        planTier: next.planTier,
      }
    } else {
      e.state = next
      e.loaded = true
      e.failedAt = 0
      e.gen += 1
      e.appliedGen = e.gen
    }
    if (next.starting) scheduleStartingPoll(sessionID)
    if (next.cooldownUntil && next.cooldownUntil > Date.now()) ensureTicker(next.cooldownUntil)
    changed.Fire()
  }

  /** @param {string} sessionID @param {string | undefined} directory @param {boolean} [force] */
  function fetchState(sessionID, directory, force) {
    if (!sessionID || disposed) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    if (!force) {
      if (e.loaded || e.loading) return
      if (e.failedAt && Date.now() - e.failedAt < ERROR_BACKOFF_MS) return
    }
    e.loading = true
    const gen = nextGen(sessionID)
    task.spawn(async () => {
      try {
        const next = await rpc("getState", { sessionID }, e.directory)
        e.loading = false
        applyState(sessionID, next, gen)
      } catch {
        e.loading = false
        if (!disposed) e.failedAt = Date.now()
      }
    })
  }

  /** @param {string} sessionID */
  function maybeWarm(sessionID) {
    if (!sessionID || disposed) return
    const e = entryOf(sessionID)
    if (e.warming || !e.loaded || !e.state) return
    const st = e.state
    const now = Date.now()
    if (st.connected || st.starting || (st.cooldownUntil && st.cooldownUntil > now)) return
    if (e.warmFailedAt && now - e.warmFailedAt < ERROR_BACKOFF_MS) return
    e.warming = true
    const gen = nextGen(sessionID)
    task.spawn(async () => {
      try {
        const next = await rpc("warmSession", { sessionID }, e.directory)
        e.warming = false
        if (!next || (!next.starting && !next.connected)) e.warmFailedAt = Date.now()
        applyState(sessionID, next, gen)
      } catch {
        e.warming = false
        e.warmFailedAt = Date.now()
      }
    })
  }

  /** @param {string} sessionID */
  function scheduleStartingPoll(sessionID) {
    const e = entryOf(sessionID)
    if (disposed || e.pollScheduled) return
    e.pollScheduled = true
    task.spawn(async () => {
      e.pollScheduled = false
      await task.wait(1.5)
      if (disposed) return
      const cur = e.state
      if (cur && cur.starting) fetchState(sessionID, e.directory, true)
    })
  }

  /** @param {string} sessionID @param {string} directory */
  function ensureReady(sessionID, directory) {
    if (!sessionID || disposed) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    if (!e.loaded && !e.loading && !(e.failedAt && Date.now() - e.failedAt < ERROR_BACKOFF_MS)) {
      fetchState(sessionID, e.directory, false)
    }
    maybeWarm(sessionID)
  }

  // -------------------------------------------------------------------------
  // Ticker: cooldown countdown + reset countdowns while popover or dialog is open
  // -------------------------------------------------------------------------

  /** @param {number} untilMs */
  function ensureTicker(untilMs) {
    if (untilMs > tickUntil) tickUntil = untilMs
    if (ticking || disposed) return
    ticking = true
    task.spawn(async () => {
      try {
        while (!disposed && !task.signal.aborted) {
          const now = Date.now()
          const surfaceAlive = Math.max(lastMenuRenderAt, lastDialogRenderAt) + 2500
          const target = Math.max(tickUntil, surfaceAlive)
          if (now >= target) break
          await task.wait(1)
          if (disposed) break
          for (const [sid, e] of sessions) {
            const until = e.state && e.state.cooldownUntil
            if (until && until <= Date.now() && e.cooldownHandled !== until) {
              e.cooldownHandled = until
              fetchState(sid, e.directory, true)
            }
          }
          changed.Fire()
        }
      } finally {
        ticking = false
      }
    })
  }

  // -------------------------------------------------------------------------
  // Usage / quota (lazy: only when the popover/dialog opens or Refresh is pressed)
  // -------------------------------------------------------------------------

  /** @param {boolean} [force] @param {string} [directory] */
  function fetchUsage(force, directory) {
    if (disposed) return
    if (usageInFlight && !force) return
    const seq = ++usageRequestSeq
    usage.loading = true
    if (force) usage.error = null
    changed.Fire()
    const targetDir = directory || dialogDirectory || lastDirectory
    const p = (async () => {
      try {
        const res = await rpc("getUsage", { force: Boolean(force) }, targetDir)
        if (disposed || seq !== usageRequestSeq) return
        if (res && res.ok && res.snapshot) {
          usage.snapshot = res.snapshot
          usage.error = null
        } else {
          usage.error = (res && res.error) || "加载 Antigravity 配额失败。"
        }
      } catch (err) {
        if (!disposed && seq === usageRequestSeq) usage.error = fmtErr(err)
      } finally {
        if (usageInFlight === p) usageInFlight = null
        if (!disposed && seq === usageRequestSeq) {
          usage.loading = false
          changed.Fire()
        }
      }
    })()
    usageInFlight = p
  }

  /** @param {string} sessionID @param {string} directory */
  function refreshOnOpen(sessionID, directory) {
    const now = Date.now()
    if (now - lastMenuFetchAt < 500) return
    lastMenuFetchAt = now
    task.defer(() => {
      if (disposed) return
      if (sessionID) fetchState(sessionID, directory, true)
      fetchUsage(false, directory)
    })
  }

  // -------------------------------------------------------------------------
  // Mutations
  // -------------------------------------------------------------------------

  /**
   * @param {string} sessionID
   * @param {(gen: number) => Promise<any>} action
   */
  async function mutate(sessionID, action) {
    const e = entryOf(sessionID)
    e.mutating += 1
    const gen = nextGen(sessionID)
    try {
      const next = await action(gen)
      applyState(sessionID, next, gen)
      return next
    } finally {
      e.mutating -= 1
    }
  }

  /** @param {string} sessionID @param {string} mode */
  function selectMode(sessionID, mode) {
    const e = entryOf(sessionID)
    if (!sessionID || saving.mode !== null || (e.state?.mode ?? "auto") === mode) return
    actionError = null
    saving.mode = mode
    changed.Fire()
    task.spawn(async () => {
      try {
        await mutate(sessionID, () => rpc("setMode", { sessionID, mode }, e.directory))
      } catch (err) {
        actionError = fmtErr(err)
      } finally {
        saving.mode = null
        changed.Fire()
      }
    })
  }

  /** @param {string} sessionID @param {boolean} nextCodeMode */
  function selectCodeMode(sessionID, nextCodeMode) {
    const e = entryOf(sessionID)
    const current = e.state?.codeModeEnabled ?? true
    if (!sessionID || saving.codeMode || current === nextCodeMode) return
    actionError = null
    saving.codeMode = true
    changed.Fire()
    task.spawn(async () => {
      try {
        await mutate(sessionID, () =>
          rpc("setCodeMode", { sessionID, codeModeEnabled: nextCodeMode }, e.directory),
        )
        if (!disposed) {
          Toast.Success(
            "ACP 模式已更新",
            nextCodeMode
              ? "已挂载代码模式的 'oc' MCP 服务（切换会以纯文本衔接对话并重连）。"
              : "纯 ACP — 100% 原生 agy acp，零桥接 MCP（切换会以纯文本衔接对话并重连）。",
          )
        }
      } catch (err) {
        actionError = fmtErr(err)
      } finally {
        saving.codeMode = false
        changed.Fire()
      }
    })
  }

  /** @param {string} sessionID @param {string} mode */
  function selectMcpMode(sessionID, mode) {
    const e = entryOf(sessionID)
    const current = e.state?.mcpPassthroughMode ?? "manual"
    if (!sessionID || saving.mcpMode !== null || current === mode) return
    actionError = null
    saving.mcpMode = mode
    if (mode === "off") mcpExpanded = false
    else if (mcpExpanded === false) mcpExpanded = true
    changed.Fire()
    task.spawn(async () => {
      try {
        await mutate(sessionID, () =>
          rpc("setMcpPassthroughMode", { sessionID, mode }, e.directory),
        )
      } catch (err) {
        actionError = fmtErr(err)
      } finally {
        saving.mcpMode = null
        changed.Fire()
      }
    })
  }

  /** @param {string} sessionID @param {string} serverName @param {boolean} enabled */
  function toggleMcp(sessionID, serverName, enabled) {
    const e = entryOf(sessionID)
    if (!sessionID || saving.mcp !== null) return
    actionError = null
    saving.mcp = serverName
    changed.Fire()
    task.spawn(async () => {
      try {
        await mutate(sessionID, () =>
          rpc("setPassthroughMcp", { sessionID, serverName, enabled }, e.directory),
        )
      } catch (err) {
        actionError = fmtErr(err)
      } finally {
        saving.mcp = null
        changed.Fire()
      }
    })
  }

  function reloadModels() {
    if (saving.reloading || disposed) return
    actionError = null
    usageRequestSeq += 1
    usage.loading = false
    usage.error = null
    saving.reloading = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const res = await rpc("reloadModels", {}, lastDirectory)
        const count = res && typeof res.modelCount === "number" ? res.modelCount : null
        for (const sid of Array.from(sessions.keys())) fetchState(sid, entryOf(sid).directory, true)
        if (!disposed) {
          Toast.Success("Antigravity 模型已刷新", count !== null ? `${count} 个模型可用` : undefined)
        }
      } catch (err) {
        actionError = fmtErr(err)
        if (!disposed) Toast.Error("Antigravity 模型重载失败", fmtErr(err))
      } finally {
        saving.reloading = false
        changed.Fire()
      }
    })
  }

  /** @param {string} sessionID @param {string} [directory] */
  function resetSession(sessionID, directory) {
    if (!sessionID || saving.resetting || disposed) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    actionError = null
    usage.error = null
    saving.resetting = true
    changed.Fire()
    task.spawn(async () => {
      try {
        await mutate(sessionID, () => rpc("resetSession", { sessionID }, e.directory))
        if (!disposed) Toast.Success("Antigravity ACP 会话已重置")
      } catch (err) {
        actionError = fmtErr(err)
      } finally {
        saving.resetting = false
        changed.Fire()
      }
    })
  }

  function activeTarget() {
    let sid = ""
    let dir = ""
    try {
      const routed = Sessions.Routed()
      if (routed) {
        sid = routed.id || ""
        dir = routed.directory || ""
      }
    } catch {}
    if (!dir) {
      try {
        dir = Composer.Directory() || ""
      } catch {}
    }
    return { sessionID: sid || lastSessionId, directory: dir || lastDirectory }
  }

  /** @param {string} [sessionID] @param {string} [directory] */
  function openUsageDialog(sessionID, directory) {
    const target = sessionID ? { sessionID, directory: directory || "" } : activeTarget()
    dialogSessionId = target.sessionID || ""
    dialogDirectory = target.directory || lastDirectory || ""
    try {
      Popover.Close()
    } catch {}
    if (dialogSessionId) fetchState(dialogSessionId, dialogDirectory, false)
    fetchUsage(false, dialogDirectory)
    ensureTicker(0)
    Dialog.Open("usage")
  }

  // -------------------------------------------------------------------------
  // Push events from the server plugin (`rpc.antigravity-acp.stateChanged`)
  // -------------------------------------------------------------------------

  try {
    Server.OnEvent("rpc.antigravity-acp.").Connect((event) => {
      if (!event || event.type !== "rpc.antigravity-acp.stateChanged") return
      applyPush(event.data)
    })
  } catch {
    // Hosts without RPC event push fall back to the popover-open refresh.
  }

  // -------------------------------------------------------------------------
  // Composer Pill
  // -------------------------------------------------------------------------

  /**
   * @param {any} st
   * @returns {{ text: string, dot: SemanticToken, hollow?: boolean, tone?: Tone }}
   */
  function statusOf(st) {
    if (!st) return { text: "待机", dot: "icon-weaker", hollow: true, tone: undefined }
    const cooldown = Boolean(st.cooldownUntil && st.cooldownUntil > Date.now())
    if (st.busy) return { text: "运行中", dot: "accent", tone: "accent" }
    if (st.starting) return { text: "启动中…", dot: "accent", tone: "accent" }
    if (cooldown) {
      const secs = Math.ceil((st.cooldownUntil - Date.now()) / 1000)
      return { text: `冷却中 · ${secs}s`, dot: "status-warning", tone: "warning" }
    }
    if (st.lastError) return { text: "错误", dot: "status-danger", tone: "danger" }
    if (st.connected) return { text: "已连接", dot: "status-success", tone: "success" }
    return { text: "待机", dot: "icon-weaker", hollow: true, tone: undefined }
  }

  /** @param {any} st */
  function codeModeTagText(st) {
    if (!st) return "oc"
    if (st.codeModeEnabled) {
      return st.relayedToolCount > 0 ? `oc · ${st.relayedToolCount}` : "oc"
    }
    return st.relayedToolCount > 0 ? `纯 ACP +${st.relayedToolCount}` : "纯 ACP"
  }

  ctx.AddComposerPill({
    id: "controls",
    order: -10,
    show(props) {
      changed.Version()
      const model = Composer.Model()
      if (!model || model.providerId !== PROVIDER_ID) return undefined
      const sessionID = props.sessionId || ""
      const directory = props.directory || ""
      if (sessionID) lastSessionId = sessionID
      if (directory) lastDirectory = directory
      ensureReady(sessionID, directory)

      const e = sessionID ? entryOf(sessionID) : null
      const st = e && e.state
      const activeMode = (st && st.mode) || "auto"
      const modeLabel = MODE_LABELS[activeMode] || activeMode
      const cooldownActive = Boolean(st && st.cooldownUntil && st.cooldownUntil > Date.now())
      const ctxSegment = formatContextSegment(st && st.contextUsage)
      const ctxTone = contextTone(st && st.contextUsage)
      const healthyTone = ctxTone === "critical" ? "danger" : ctxTone === "low" ? "warning" : "success"

      let label = `ACP · ${modeLabel}`
      /** @type {Tone | undefined} */
      let tone
      if (st && st.busy) {
        label = ctxSegment ? `ACP · ${modeLabel} · 运行中 · ${ctxSegment}` : `ACP · ${modeLabel} · 运行中`
        tone = healthyTone
      } else if (st && st.starting) {
        label = `ACP · ${modeLabel} · 启动中…`
      } else if (cooldownActive) {
        label = "ACP · 冷却中"
        tone = "warning"
      } else if (st && st.lastError) {
        label = `ACP · ${modeLabel} · 错误`
        tone = "danger"
      } else if (st && st.connected) {
        label = ctxSegment ? `ACP · ${modeLabel} · ${ctxSegment}` : `ACP · ${modeLabel} · 已连接`
        tone = healthyTone
      }

      return { icon: "brain", label, title: "Antigravity ACP", tone }
    },
    renderMenu(view, props) {
      lastMenuRenderAt = Date.now()
      const sessionID = props.sessionId || ""
      const directory = props.directory || ""
      if (sessionID) lastSessionId = sessionID
      if (directory) lastDirectory = directory
      refreshOnOpen(sessionID, directory)
      ensureTicker(0)
      return view.Memo("menu", `${sessionID}:${changed.Version()}`, () => buildMenu(sessionID, directory))
    },
  })

  // -------------------------------------------------------------------------
  // Quick-Controls Popover (Compact OpenCode 2.6.7 Chrome)
  // -------------------------------------------------------------------------

  /**
   * @param {string} sessionID
   * @param {string} directory
   */
  function buildMenu(sessionID, directory) {
    const e = sessionID ? entryOf(sessionID) : null
    const st = e && e.state
    const now = Date.now()
    const activeMode = (st && st.mode) || "auto"
    const codeModeEnabled = st ? st.codeModeEnabled !== false : true
    const activeModeMeta = MODE_OPTIONS.find((m) => m.id === activeMode) || MODE_OPTIONS[1]
    const mcpMode = (st && st.mcpPassthroughMode) || "manual"
    const activeMcpMeta = MCP_MODE_OPTIONS.find((m) => m.id === mcpMode) || MCP_MODE_OPTIONS[1]
    const availableMcps = (st && st.availableMcpServers) || []
    const agyMcpCount = (st && st.agyMcpCount) || 0
    const directMcpCount = (st && st.passthroughMcpServers && st.passthroughMcpServers.length) || 0
    const status = statusOf(st)
    const cooldownMs = st && st.cooldownUntil ? st.cooldownUntil - now : 0
    const cooldownSecs = cooldownMs > 0 ? Math.ceil(cooldownMs / 1000) : 0
    const cu = st && st.contextUsage && st.contextUsage.used > 0 ? st.contextUsage : null

    /** @type {{ tone: "warning" | "danger", text: string } | null} */
    let alertInfo = null
    if (actionError) alertInfo = { tone: "danger", text: actionError }
    else if (cooldownSecs > 0) {
      alertInfo = {
        tone: "warning",
        text: `熔断器已暂停请求 ${cooldownSecs}s${st && st.lastError ? `：${st.lastError}` : "，稍后自动恢复。"}`,
      }
    } else if (st && st.lastError) alertInfo = { tone: "danger", text: st.lastError }

    const children = []

    // ---- 1. Header: Status + Context Progress Ring -------------------------
    const headerRight = []
    if (cu) {
      const pct = contextPercent(cu)
      const cTone = contextTone(cu)
      const ringColor =
        cTone === "critical" ? "status-danger" : cTone === "low" ? "status-warning" : "icon-base"
      const pctColor =
        cTone === "critical" ? "status-danger-strong" : cTone === "low" ? "status-warning" : "text-muted"
      headerRight.push(
        ui.row(
          {
            key: "ctx-pill",
            align: "center",
            gap: 5,
            help: contextDetail(cu),
            helpSide: "top",
          },
          [
            pct !== null
              ? ui.progressCircle({
                  appearance: "indicator",
                  size: 14,
                  strokeWidth: 2,
                  percentage: Math.min(100, Math.max(0, pct)),
                  overlay: "surface-press",
                  progress: ringColor,
                })
              : null,
            ui.text(formatContextSummary(cu) || "", SUB, {
              color: pctColor,
              tabular: true,
              noWrap: true,
            }),
          ],
        ),
      )
    }

    const headerCol = [
      ui.row({ key: "status-row", w: "full", minH: 24, px: 6, align: "center", justify: "between", gap: 8 }, [
        ui.row({ align: "center", gap: 6, shrink: true, minW: 0 }, [
          statusDot(status.dot, status.hollow),
          ui.text(status.text, LINE_MED, { color: "text-chrome", noWrap: true }),
          st && st.sandboxEnabled ? flatTag("沙箱", "neutral", "sandbox") : null,
        ]),
        ui.row({ align: "center", gap: 6, shrink: false }, headerRight),
      ]),
    ]

    if (cu && cu.source === "gen_metadata") {
      headerCol.push(
        ui.text(contextDetail(cu), MICRO, {
          key: "ctx-detail",
          px: 6,
          color: "text-faint",
          truncate: true,
        }),
      )
    }

    children.push(ui.col({ key: "header", w: "full", gap: 2 }, headerCol))

    // ---- Alert Callout (if any) --------------------------------------------
    if (alertInfo) {
      children.push(
        ui.box(
          {
            key: "alert",
            w: "full",
            px: 8,
            py: 6,
            radius: 6,
            fill: alertInfo.tone === "danger" ? "status-danger-bg" : "status-warning-bg",
          },
          [
            ui.text(alertInfo.text, SUB, {
              wrap: true,
              color: alertInfo.tone === "danger" ? "status-danger-strong" : "status-warning",
            }),
          ],
        ),
      )
    }

    children.push(ui.box(HAIRLINE, { key: "div-top", my: 2 }))

    // ---- 2. Approval Mode (Quiet Native Segmented Control) -----------------
    children.push(
      ui.col({ key: "mode", w: "full", gap: 5 }, [
        ui.row({ w: "full", px: 6, align: "center", justify: "between", gap: 6 }, [
          ui.row({ align: "center", gap: 5 }, [
            ui.icon("shield", ICON_SM),
            ui.text("审批模式", SUB_MED, { color: "text-muted" }),
          ]),
          ui.text(activeModeMeta.label, MICRO, { color: "text-faint" }),
        ]),
        segmentedTrack(
          "mode-seg",
          MODE_OPTIONS,
          activeMode,
          saving.mode,
          saving.mode !== null,
          (id) => selectMode(sessionID, id),
          MODE_WEIGHTS,
        ),
        ui.text(activeModeMeta.detail, MICRO, { px: 6, color: "text-faint", wrap: true }),
      ]),
    )

    // ---- 3. Code Mode (Native OpenCode Switch Row) -------------------------
    const codeModeToggleDisabled = saving.codeMode || !sessionID
    children.push(
      ui.row(
        {
          key: "code-mode",
          w: "full",
          minH: 36,
          px: 6,
          py: 4,
          gap: 8,
          align: "center",
          justify: "between",
          radius: 6,
          hover: codeModeToggleDisabled ? undefined : "surface-hover",
          press: codeModeToggleDisabled ? undefined : "surface-press",
          hoverTransition: "instant",
          help: codeModeEnabled
            ? "代码模式（默认）：仅挂载单个 'oc' 代码模式 MCP 服务（切换会以纯文本衔接对话并重连）。"
            : "纯 ACP（可选关闭）：mcpServers 为空，零桥接 MCP，100% 原生 agy acp（切换会以纯文本衔接对话并重连）。",
          helpSide: "top",
          onPress: codeModeToggleDisabled ? undefined : () => selectCodeMode(sessionID, !codeModeEnabled),
        },
        [
          ui.row({ align: "center", gap: 8, grow: 1, shrink: true, minW: 0 }, [
            ui.icon("code", ICON_MD),
            ui.col({ gap: 1, grow: 1, shrink: true, minW: 0 }, [
              ui.row({ align: "center", gap: 6 }, [
                ui.text("代码模式", LINE, { color: "text-chrome", noWrap: true }),
                flatTag(codeModeTagText(st), codeModeEnabled ? "neutral" : "warning", "bridge-tag"),
              ]),
              ui.text(
                codeModeEnabled ? "挂载 'oc' 代码模式 MCP · 切换重连" : "纯原生 agy acp · 零桥接 MCP",
                MICRO,
                { color: "text-faint", truncate: true },
              ),
            ]),
          ]),
          saving.codeMode
            ? ui.loader({ size: 14 })
            : ui.box({ m: -4, shrink: false }, [
                ui.switch({
                  key: "code-mode-switch",
                  label: "代码模式",
                  checked: codeModeEnabled,
                  disabled: codeModeToggleDisabled,
                  onChange: (ev) => selectCodeMode(sessionID, ev.checked === true),
                }),
              ]),
        ],
      ),
    )

    // ---- 4. Direct MCP Passthrough (Segmented Mode + Details-Style Switch List)
    if (availableMcps.length > 0 || mcpMode !== "manual") {
      const isExpanded = mcpExpanded !== null ? mcpExpanded : mcpMode !== "off"
      const mcpSummaryText =
        (mcpMode === "off" ? "已关闭" : directMcpCount > 0 ? `已直连 ${directMcpCount} 个` : "未直连") +
        (agyMcpCount > 0 ? ` · agy ${agyMcpCount}` : "")

      const mcpChildren = [
        ui.row(
          {
            key: "mcp-head",
            role: availableMcps.length > 0 ? "button" : undefined,
            w: "full",
            minH: 24,
            px: 6,
            align: "center",
            justify: "between",
            gap: 6,
            radius: 5,
            hover: availableMcps.length > 0 ? "surface-hover" : undefined,
            hoverTransition: "instant",
            onPress:
              availableMcps.length > 0
                ? () => {
                    mcpExpanded = !isExpanded
                    changed.Fire()
                  }
                : undefined,
          },
          [
            ui.row({ align: "center", gap: 5 }, [
              ui.icon("mcp", ICON_SM),
              ui.text("直连 MCP", SUB_MED, { color: "text-muted" }),
            ]),
            ui.row({ align: "center", gap: 4 }, [
              ui.text(mcpSummaryText, MICRO, { color: "text-faint", noWrap: true }),
              availableMcps.length > 0
                ? ui.icon(isExpanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" })
                : null,
            ]),
          ],
        ),
        segmentedTrack(
          "mcp-seg",
          MCP_MODE_OPTIONS,
          mcpMode,
          saving.mcpMode,
          saving.mcpMode !== null || saving.mcp !== null,
          (id) => selectMcpMode(sessionID, id),
        ),
      ]

      if (availableMcps.length > 0 && isExpanded) {
        mcpChildren.push(
          ui.col(
            { key: "mcp-list", w: "full", gap: 1, maxH: 116, scrollY: true },
            availableMcps.map((srv) => {
              const isSaving = saving.mcp === srv.name
              const isActive = Boolean(srv.enabled && !srv.skippedByDedup && !srv.disabled)
              const canToggle = !srv.disabled && mcpMode === "manual" && saving.mcp === null && saving.mcpMode === null
              const typeLabel = srv.type === "remote" ? "远程" : "本地"

              const dotColor = srv.authRequired
                ? "status-warning"
                : isActive
                  ? "status-success"
                  : "icon-weaker"
              const dotHollow = !srv.authRequired && !isActive

              const trailing = []
              if (srv.authRequired) {
                trailing.push(flatTag("需认证", "warning", "auth"))
              }
              if (srv.duplicateOf) {
                trailing.push(
                  flatTag(
                    srv.duplicateOf.disabledInAgy ? "agy 已禁用" : "agy 已启用",
                    srv.duplicateOf.disabledInAgy ? "neutral" : "accent",
                    "dup",
                  ),
                )
              }
              if (srv.skippedByDedup) {
                trailing.push(flatTag("已跳过", "neutral", "skip"))
              }
              trailing.push(ui.text(typeLabel, MICRO, { color: "text-faint", noWrap: true }))

              if (isSaving) {
                trailing.push(ui.loader({ size: 12 }))
              } else if (mcpMode === "manual" && !srv.disabled) {
                trailing.push(
                  ui.box({ m: -4, shrink: false }, [
                    ui.switch({
                      key: `mcp-sw-${srv.name}`,
                      label: srv.name,
                      checked: Boolean(srv.enabled),
                      disabled: !canToggle,
                      onChange: (ev) => toggleMcp(sessionID, srv.name, ev.checked === true),
                    }),
                  ]),
                )
              } else if (srv.disabled) {
                trailing.push(ui.text("已禁用", MICRO, { color: "text-faint", noWrap: true }))
              }

              return ui.row(
                MCP_ROW_STYLE,
                {
                  key: srv.name,
                  hover: canToggle ? "surface-hover" : undefined,
                  press: canToggle ? "surface-press" : undefined,
                  opacity: srv.disabled ? 0.55 : undefined,
                  onPress: canToggle ? () => toggleMcp(sessionID, srv.name, !srv.enabled) : undefined,
                },
                [
                  ui.row({ align: "center", gap: 8, grow: 1, shrink: true, minW: 0 }, [
                    statusDot(dotColor, dotHollow),
                    ui.text(srv.name, LINE, {
                      color: isActive ? "text-chrome" : "text-muted",
                      truncate: true,
                      grow: 1,
                      shrink: true,
                      minW: 0,
                      dir: "auto",
                    }),
                  ]),
                  ui.row({ align: "center", gap: 6, shrink: false }, trailing),
                ],
              )
            }),
          ),
        )
      }

      mcpChildren.push(ui.text(activeMcpMeta.detail, MICRO, { px: 6, color: "text-faint", wrap: true }))
      children.push(ui.col({ key: "mcp", w: "full", gap: 5 }, mcpChildren))
    }

    children.push(ui.box(HAIRLINE, { key: "div-quota", my: 2 }))

    // ---- 5. Compact Quota Summary + Link to Full Native Usage Dialog -------
    const planTier = (usage.snapshot && usage.snapshot.planTier) || (st && st.planTier) || null
    const quotaRows = buildCompactQuotaRows(now)

    children.push(
      ui.col({ key: "quota", w: "full", gap: 6 }, [
        ui.row({ w: "full", px: 6, align: "center", justify: "between", gap: 6 }, [
          ui.row({ align: "center", gap: 6, shrink: true, minW: 0 }, [
            ui.text("配额", SUB_MED, { color: "text-muted", noWrap: true }),
            planTier ? flatTag(planTier, "neutral", "plan-tier") : null,
          ]),
          ui.row({ align: "center", gap: 2, shrink: false }, [
            usage.loading
              ? ui.box({ w: 22, h: 22, center: true }, [ui.loader({ size: 12 })])
              : ui.iconButton({
                  key: "quota-refresh",
                  icon: "refresh",
                  label: "刷新配额",
                  help: "刷新 Antigravity 配额",
                  helpSide: "top",
                  size: "small",
                  variant: "ghost",
                  onPress: () => fetchUsage(true, directory),
                }),
            ui.row(
              {
                key: "quota-dialog-open",
                role: "button",
                label: "查看配额详情",
                h: 22,
                px: 6,
                gap: 2,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                press: "surface-press",
                hoverTransition: "instant",
                onPress: () => openUsageDialog(sessionID, directory),
              },
              [
                ui.text("详情", MICRO, { color: "text-muted", noWrap: true }),
                ui.icon("chevron-right", { size: 12, color: "icon-weak" }),
              ],
            ),
          ]),
        ]),
        ui.frame(
          {
            key: "quota-card",
            w: "full",
            px: 10,
            py: 8,
            gap: 8,
            radius: 8,
            fill: "bg-base",
            border: "border-base",
            borderWidth: 0.5,
          },
          quotaRows,
        ),
      ]),
    )

    children.push(ui.box(HAIRLINE, { key: "div-foot", my: 2 }))

    // ---- 6. Quiet Footer Actions (Fixed Native Icons) ----------------------
    const modelCountText = st && typeof st.modelCount === "number" ? String(st.modelCount) : "…"
    children.push(
      ui.row({ key: "actions", w: "full", align: "center", justify: "between", gap: 4 }, [
        ui.row(
          FOOTER_ACTION,
          {
            key: "reload-models",
            label: "重载模型",
            disabled: saving.reloading,
            opacity: saving.reloading ? 0.6 : undefined,
            onPress: saving.reloading ? undefined : () => reloadModels(),
          },
          [
            saving.reloading ? ui.loader({ size: 12 }) : ui.icon("refresh", ICON_SM),
            ui.text(`模型 (${modelCountText})`, SUB, { color: "text-chrome", noWrap: true }),
          ],
        ),
        ui.row(
          FOOTER_ACTION,
          {
            key: "reset-session",
            label: "重置会话",
            disabled: !sessionID || saving.resetting,
            opacity: !sessionID || saving.resetting ? 0.5 : undefined,
            onPress: !sessionID || saving.resetting ? undefined : () => resetSession(sessionID, directory),
          },
          [
            saving.resetting ? ui.loader({ size: 12 }) : ui.icon("reset", ICON_SM),
            ui.text("重置会话", SUB, { color: "text-muted", noWrap: true }),
          ],
        ),
      ]),
    )

    return ui.col({ w: "full", px: 4, py: 4, gap: 6, maxH: 560, scrollY: true }, children)
  }

  /** @param {number} now */
  function buildCompactQuotaRows(now) {
    const out = []
    if (usage.loading && !usage.snapshot && !usage.error) {
      out.push(
        ui.row({ key: "q-loading", align: "center", gap: 6, py: 2 }, [
          ui.loader({ size: 13 }),
          ui.text("正在查询 Antigravity 配额…", SUB, { color: "text-muted" }),
        ]),
      )
      return out
    }
    if (usage.error && !usage.snapshot) {
      out.push(ui.text(usage.error, SUB, { key: "q-error", wrap: true, color: "status-danger-strong" }))
      return out
    }
    if (usage.snapshot && usage.snapshot.groups) {
      if (usage.snapshot.groups.length === 0) {
        out.push(ui.text("未返回配额数据。", SUB, { key: "q-empty", color: "text-faint" }))
        return out
      }
      if (usage.error) {
        out.push(ui.text(usage.error, MICRO, { key: "q-warn", wrap: true, color: "status-danger-strong" }))
      }
      for (let gi = 0; gi < usage.snapshot.groups.length; gi++) {
        const group = usage.snapshot.groups[gi]
        if (gi > 0) out.push(ui.box(HAIRLINE_WEAK, { key: `q-div-${gi}` }))
        const groupName = formatQuotaGroupName(group.name)
        const groupChildren = [ui.text(groupName, MICRO, { weight: "medium", color: "text-muted" })]
        if ((!group.buckets || group.buckets.length === 0) && group.description && group.description !== group.name) {
          groupChildren.push(ui.text(group.description, MICRO, { color: "text-faint", wrap: true }))
        }
        for (const bucket of group.buckets || []) {
          const winLabel = formatWindowLabel(bucket.window)
          const percent = bucket.remainingPercent
          const isDisabled = Boolean(bucket.disabled)
          const bTone = isDisabled
            ? "muted"
            : percent === null || percent === undefined
              ? "ok"
              : quotaTone(percent)
          const balanceText = formatQuotaBalance(bucket)
          const resetText = formatResetCountdown(bucket.resetAt, now)
          groupChildren.push(
            ui.col({ key: bucket.id, w: "full", gap: 4 }, [
              ui.row({ w: "full", align: "center", justify: "between", gap: 6 }, [
                ui.text(winLabel, SUB, { color: isDisabled ? "text-muted" : "text-chrome", noWrap: true }),
                quotaReadout(balanceText, resetText, bTone, false),
              ]),
              percent !== null && percent !== undefined && !isDisabled
                ? meterTrack(percent, bTone === "muted" ? "ok" : bTone, 5)
                : null,
            ]),
          )
        }
        out.push(ui.col({ key: group.name, w: "full", gap: 6 }, groupChildren))
      }
      return out
    }
    out.push(
      ui.row({ key: "q-checking", align: "center", gap: 6, py: 2 }, [
        ui.loader({ size: 13 }),
        ui.text("正在查询 Antigravity 配额…", SUB, { color: "text-muted" }),
      ]),
    )
    return out
  }

  // -------------------------------------------------------------------------
  // Native Antigravity Usage Dialog (Matches OpenCode 2.6.7's Built-in Usage Dialog)
  // -------------------------------------------------------------------------

  /** @param {number} now */
  function buildUsageDialog(now) {
    const e = dialogSessionId ? entryOf(dialogSessionId) : null
    const st = e && e.state
    const planTier = (usage.snapshot && usage.snapshot.planTier) || (st && st.planTier) || null
    const cu = st && st.contextUsage && st.contextUsage.used > 0 ? st.contextUsage : null
    const sections = []

    // Current session context window panel (if active)
    if (cu) {
      const pct = contextPercent(cu)
      const cTone = contextTone(cu)
      sections.push(
        ui.col({ key: "dlg-ctx", w: "full", gap: 10 }, [
          ui.row({ w: "full", px: 16, align: "center", gap: 8 }, [
            ui.text("当前会话上下文", LINE, { color: "text-muted" }),
            st && st.busy ? flatTag("实时", "accent", "dlg-live") : null,
          ]),
          ui.col({ w: "full", px: 12 }, [
            ui.frame(
              {
                w: "full",
                py: 14,
                px: 16,
                gap: 10,
                radius: 8,
                fill: "bg-base",
                border: "border-base",
                borderWidth: 0.5,
              },
              [
                ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                  ui.text("上下文占用", LINE_MED, { color: "text-chrome" }),
                  ui.text(formatContextSummary(cu) || "", LINE_MED, {
                    tabular: true,
                    color:
                      cTone === "critical"
                        ? "status-danger-strong"
                        : cTone === "low"
                          ? "status-warning"
                          : "text-chrome",
                  }),
                ]),
                pct !== null ? meterTrack(pct, cTone, 8) : null,
                ui.text(contextDetail(cu), SUB, { color: "text-muted", wrap: true }),
              ],
            ),
          ]),
        ]),
      )
    }

    // Account quota panels (OpenCode Usage dialog layout: muted label + 0.5 bordered bg-base frame)
    if (usage.loading && !usage.snapshot && !usage.error) {
      sections.push(
        ui.row({ key: "dlg-loading", w: "full", minH: 120, px: 16, pb: 16, center: true }, [
          ui.col({ gap: 10, align: "center" }, [
            ui.loader({}),
            ui.text("正在查询 Antigravity 配额…", LINE, { color: "text-muted" }),
          ]),
        ]),
      )
    } else if (usage.error && !usage.snapshot) {
      sections.push(
        ui.row({ key: "dlg-error", w: "full", minH: 120, px: 16, pb: 16, center: true }, [
          ui.col({ gap: 12, align: "center" }, [
            ui.text(usage.error, LINE, { color: "text-muted", wrap: true }),
            ui.button({
              key: "dlg-retry",
              text: "重试",
              variant: "neutral",
              size: "normal",
              onPress: () => fetchUsage(true, dialogDirectory),
            }),
          ]),
        ]),
      )
    } else if (usage.snapshot && usage.snapshot.groups) {
      if (usage.error) {
        sections.push(
          ui.col({ key: "dlg-warn", w: "full", px: 12 }, [
            ui.box({ w: "full", px: 12, py: 8, radius: 6, fill: "status-danger-bg" }, [
              ui.text(usage.error, SUB, { color: "status-danger-strong", wrap: true }),
            ]),
          ]),
        )
      }
      if (usage.snapshot.groups.length === 0) {
        sections.push(
          ui.col({ key: "dlg-empty", w: "full", px: 12 }, [
            ui.frame(
              { w: "full", py: 16, px: 16, radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5 },
              [ui.text("未返回 Antigravity 配额数据。", LINE, { color: "text-muted" })],
            ),
          ]),
        )
      }
      for (const group of usage.snapshot.groups) {
        const groupName = formatQuotaGroupName(group.name)
        const panelRows = []
        const buckets = group.buckets || []
        if (buckets.length === 0) {
          panelRows.push(
            ui.col({ w: "full", px: 16 }, [
              ui.text(group.description || "暂无配额窗口数据。", LINE, { color: "text-muted", wrap: true }),
            ]),
          )
        }
        for (let i = 0; i < buckets.length; i++) {
          const bucket = buckets[i]
          if (i > 0) panelRows.push(ui.box(HAIRLINE, { key: `dlg-div-${bucket.id}` }))
          const winLabel = formatWindowLabel(bucket.window)
          const percent = bucket.remainingPercent
          const isDisabled = Boolean(bucket.disabled)
          const bTone = isDisabled
            ? "muted"
            : percent === null || percent === undefined
              ? "ok"
              : quotaTone(percent)
          const balanceText = formatQuotaBalance(bucket)
          const resetText = formatResetCountdown(bucket.resetAt, now)
          panelRows.push(
            ui.col({ key: bucket.id, w: "full", px: 16, gap: 10 }, [
              ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                ui.text(winLabel, LINE_MED, { color: isDisabled ? "text-muted" : "text-chrome", noWrap: true }),
                quotaReadout(balanceText, resetText, bTone, true),
              ]),
              percent !== null && percent !== undefined && !isDisabled
                ? meterTrack(percent, bTone === "muted" ? "ok" : bTone, 8)
                : null,
            ]),
          )
        }
        sections.push(
          ui.col({ key: `dlg-group-${group.name}`, w: "full", gap: 10 }, [
            ui.row({ w: "full", px: 16, align: "center", gap: 8 }, [
              ui.text(groupName, LINE, { color: "text-muted" }),
            ]),
            ui.col({ w: "full", px: 12 }, [
              ui.frame(
                {
                  w: "full",
                  py: 16,
                  gap: 16,
                  radius: 8,
                  fill: "bg-base",
                  border: "border-base",
                  borderWidth: 0.5,
                },
                panelRows,
              ),
            ]),
          ]),
        )
      }
    }

    const updatedText =
      usage.snapshot && usage.snapshot.fetchedAt
        ? formatUpdatedAgo(usage.snapshot.fetchedAt, now) || ""
        : usage.loading
          ? "正在同步…"
          : ""

    return ui.col({ w: "full" }, [
      ui.dialogHeader({
        title: "Antigravity 配额",
        badge: planTier || undefined,
        closeLabel: "关闭",
        wrapTitle: false,
      }),
      ui.col({ key: "dlg-body", w: "full", gap: 16 }, sections),
      ui.row({ key: "dlg-footer", w: "full", pad: 16, gap: 8, align: "center", justify: "between" }, [
        ui.text(updatedText, SUB, { color: "text-faint", truncate: true, grow: 1, shrink: true, minW: 0 }),
        ui.button({
          key: "dlg-refresh",
          text: "刷新配额",
          icon: "refresh",
          size: "small",
          variant: "neutral",
          loading: usage.loading,
          onPress: () => fetchUsage(true, dialogDirectory),
        }),
      ]),
    ])
  }

  ctx.AddDialog({
    id: "usage",
    title: "Antigravity 配额",
    size: "normal",
    layer: "standard",
    radius: 12,
    hideScrollbar: true,
    render: (view) => {
      lastDialogRenderAt = Date.now()
      ensureTicker(0)
      return view.Memo("usage-dialog", `${dialogSessionId}:${changed.Version()}`, () =>
        buildUsageDialog(Date.now()),
      )
    },
  })

  // -------------------------------------------------------------------------
  // Commands (Desktop Command Palette & slash commands)
  // -------------------------------------------------------------------------

  ctx.AddCommand({
    id: "usage",
    title: "Antigravity ACP：查看配额",
    description: "打开 Antigravity 订阅配额与当前会话上下文详情弹窗",
    keywords: "antigravity acp usage quota 额度 配额",
    section: "model",
    run: () => openUsageDialog(),
  })

  ctx.AddCommand({
    id: "reset",
    title: "Antigravity ACP：重置会话",
    description: "销毁并重置当前会话的 Antigravity ACP 连接",
    section: "session",
    slash: { name: "agy-reset" },
    run: () => {
      const t = activeTarget()
      if (!t.sessionID) {
        Toast.Error("Antigravity ACP", "没有可重置的活动会话。")
        return
      }
      resetSession(t.sessionID, t.directory)
    },
  })

  ctx.AddCommand({
    id: "reload",
    title: "Antigravity ACP：重载模型",
    description: "强制重新发现实时模型与推理档位，并重载 provider",
    section: "model",
    slash: { name: "agy-reload" },
    run: () => reloadModels(),
  })
})
