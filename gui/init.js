// Antigravity ACP GUI plugin for OpenCode Desktop (Psychoscript / Rune, contract 1.22).
// Restores the composer "ACP" pill and its popover for the server part (`src/index.ts`),
// talking to its registered `antigravity-acp` RPC. No build step: `gui/` is loaded directly.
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
} = require("./format.js")

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()

  /** @type {Map<string, any>} */
  const sessions = new Map()
  let usage = { snapshot: null, loading: false, error: null }
  let usageInFlight = null
  let usageRequestSeq = 0
  let actionError = null
  const saving = { mode: null, codeMode: false, mcpMode: null, mcp: null, reloading: false }
  let tickUntil = 0
  let ticking = false
  let lastMenuRenderAt = 0
  let lastMenuFetchAt = 0
  let lastSessionId = ""
  let lastDirectory = ""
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
  // Ticker: cooldown countdown + reset countdowns while the popover is open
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
          const target = Math.max(tickUntil, lastMenuRenderAt + 2500)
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
  // Usage / quota (lazy: only when the popover opens or Refresh is pressed)
  // -------------------------------------------------------------------------

  /** @param {boolean} [force] */
  function fetchUsage(force) {
    if (disposed) return
    if (usageInFlight && !force) return
    const seq = ++usageRequestSeq
    usage.loading = true
    if (force) usage.error = null
    changed.Fire()
    const p = (async () => {
      try {
        const res = await rpc("getUsage", { force: Boolean(force) }, lastDirectory)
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
      fetchUsage(false)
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
    if (!sessionID || disposed) return
    const e = entryOf(sessionID)
    if (directory) e.directory = directory
    actionError = null
    usage.error = null
    task.spawn(async () => {
      try {
        await mutate(sessionID, () => rpc("resetSession", { sessionID }, e.directory))
        if (!disposed) Toast.Success("Antigravity ACP 会话已重置")
      } catch (err) {
        actionError = fmtErr(err)
        changed.Fire()
      }
    })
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
  // Pill
  // -------------------------------------------------------------------------

  /**
   * @param {any} st
   * @returns {{ text: string, dot: SemanticToken, tone?: Tone }}
   */
  function statusOf(st) {
    if (!st) return { text: "待机", dot: "text-weaker", tone: undefined }
    const cooldown = Boolean(st.cooldownUntil && st.cooldownUntil > Date.now())
    if (st.busy) return { text: "运行中", dot: "accent", tone: "accent" }
    if (st.starting) return { text: "启动中…", dot: "accent", tone: "accent" }
    if (cooldown) {
      const secs = Math.ceil((st.cooldownUntil - Date.now()) / 1000)
      return { text: `冷却中 · ${secs}s`, dot: "status-warning", tone: "warning" }
    }
    if (st.lastError) return { text: "错误", dot: "status-danger", tone: "danger" }
    if (st.connected) return { text: "已连接", dot: "status-success", tone: "success" }
    return { text: "待机", dot: "text-weaker", tone: undefined }
  }

  /** @param {any} st */
  function bridgeBadgeText(st) {
    if (!st) return "代码模式"
    if (st.codeModeEnabled) {
      return st.relayedToolCount > 0 ? `代码模式 (${st.relayedToolCount})` : "代码模式"
    }
    return st.relayedToolCount > 0 ? `纯 ACP (+${st.relayedToolCount})` : "纯 ACP"
  }

  function modelIsAntigravity() {
    try {
      const model = Composer.Model()
      return Boolean(model && model.providerId === PROVIDER_ID)
    } catch {
      return false
    }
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
  // Popover
  // -------------------------------------------------------------------------

  /**
   * @param {any} text
   * @param {UiNode | undefined} [right]
   */
  function sectionHead(text, right) {
    return ui.row({ w: "full", align: "center", justify: "between", gap: 6 }, [
      typeof text === "string" ? ui.text(text, { size: 12, weight: "semibold", color: "text-weak" }) : text,
      right || null,
    ])
  }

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

    /** @type {{ tone: "warning" | "danger", text: string } | null} */
    let alertInfo = null
    if (actionError) alertInfo = { tone: "danger", text: actionError }
    else if (cooldownSecs > 0) {
      alertInfo = {
        tone: "warning",
        text: `熔断器已暂停请求 ${cooldownSecs}s${st && st.lastError ? `，上游 API 错误：${st.lastError}` : "，稍后自动恢复。"}`,
      }
    } else if (st && st.lastError) alertInfo = { tone: "danger", text: st.lastError }

    const children = []

    // ---- status row --------------------------------------------------------
    children.push(
      ui.row({ key: "status", w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.row({ align: "center", gap: 6 }, [
          ui.box({ w: 8, h: 8, radius: 4, fill: status.dot }),
          ui.text(status.text, { size: 13, weight: "medium" }),
        ]),
        ui.row({ align: "center", gap: 4 }, [
          st && st.sandboxEnabled ? ui.badge({ key: "sandbox", text: "沙箱", variant: "subtle" }) : null,
          ui.badge({
            key: "bridge",
            text: bridgeBadgeText(st),
            variant: codeModeEnabled ? "neutral" : "warning",
          }),
        ]),
      ]),
    )

    // ---- alert ---------------------------------------------------------------
    if (alertInfo) {
      children.push(
        ui.box(
          {
            key: "alert",
            w: "full",
            pad: 8,
            radius: 6,
            fill: alertInfo.tone === "danger" ? "status-danger-bg" : "status-warning-bg",
          },
          [
            ui.text(alertInfo.text, {
              size: 12,
              wrap: true,
              color: alertInfo.tone === "danger" ? "status-danger-strong" : "status-warning",
            }),
          ],
        ),
      )
    }

    // ---- context window --------------------------------------------------------
    const cu = st && st.contextUsage && st.contextUsage.used > 0 ? st.contextUsage : null
    if (cu) {
      const pct = contextPercent(cu)
      const cTone = contextTone(cu)
      const pctColor =
        cTone === "critical" ? "status-danger" : cTone === "low" ? "status-warning" : "text-weak"
      const barTone = cTone === "critical" ? "danger" : cTone === "low" ? "warning" : "success"
      children.push(
        ui.col({ key: "context", w: "full", gap: 6 }, [
          sectionHead(
            ui.row({ align: "center", gap: 6 }, [
              ui.text("上下文窗口", { size: 12, weight: "semibold", color: "text-weak" }),
              st && st.busy ? ui.badge({ text: "实时", variant: "accent" }) : null,
            ]),
            ui.text(formatContextSummary(cu) || "", { size: 12, color: pctColor, tabular: true }),
          ),
          pct !== null
            ? ui.progressBar({
                value: Math.min(100, Math.max(0, pct)),
                max: 100,
                tone: barTone,
                height: 6,
                label: "Antigravity 上下文窗口占用",
              })
            : null,
          ui.text(contextDetail(cu), { size: 11, color: "text-weaker", wrap: true }),
        ]),
      )
    }

    // ---- approval mode -----------------------------------------------------------
    children.push(
      ui.col({ key: "mode", w: "full", gap: 6 }, [
        sectionHead("审批模式"),
        ui.row(
          { w: "full", gap: 4, wrap: true },
          MODE_OPTIONS.map((opt) =>
            ui.button({
              key: opt.id,
              text: opt.label,
              size: "small",
              variant: activeMode === opt.id ? "primary" : "neutral",
              pressed: activeMode === opt.id,
              loading: saving.mode === opt.id,
              disabled: saving.mode !== null,
              onPress: () => selectMode(sessionID, opt.id),
            }),
          ),
        ),
        ui.text(activeModeMeta.detail, { size: 11, color: "text-weaker", wrap: true }),
      ]),
    )

    // ---- ACP mode -----------------------------------------------------------------
    children.push(
      ui.col({ key: "bridge", w: "full", gap: 6 }, [
        sectionHead("ACP 模式", ui.badge({ text: bridgeBadgeText(st), variant: codeModeEnabled ? "neutral" : "warning" })),
        ui.row({ w: "full", gap: 4 }, [
          ui.button({
            key: "pure",
            text: "纯 ACP",
            size: "small",
            grow: 1,
            variant: !codeModeEnabled ? "primary" : "neutral",
            pressed: !codeModeEnabled,
            loading: saving.codeMode && codeModeEnabled,
            disabled: saving.codeMode,
            onPress: () => selectCodeMode(sessionID, false),
          }),
          ui.button({
            key: "code",
            text: "+ 代码模式",
            size: "small",
            grow: 1,
            variant: codeModeEnabled ? "primary" : "neutral",
            pressed: codeModeEnabled,
            loading: saving.codeMode && !codeModeEnabled,
            disabled: saving.codeMode,
            onPress: () => selectCodeMode(sessionID, true),
          }),
        ]),
        ui.text(
          codeModeEnabled
            ? "代码模式（默认）：仅挂载单个 'oc' 代码模式 MCP 服务（切换会以纯文本衔接对话并重连）。"
            : "纯 ACP（可选关闭）：mcpServers 为空，零桥接 MCP，100% 原生 agy acp（切换会以纯文本衔接对话并重连）。",
          { size: 11, color: "text-weaker", wrap: true },
        ),
      ]),
    )

    // ---- direct MCP passthrough -----------------------------------------------------
    if (availableMcps.length > 0 || mcpMode !== "manual") {
      const mcpChildren = [
        sectionHead(
          "直连 MCP 透传",
          ui.badge({
            text:
              (mcpMode === "off" ? "已关闭" : directMcpCount > 0 ? `已直连 ${directMcpCount} 个` : "无") +
              (agyMcpCount > 0 ? ` · agy 中 ${agyMcpCount} 个` : ""),
            variant: "neutral",
          }),
        ),
        ui.row(
          { w: "full", gap: 4 },
          MCP_MODE_OPTIONS.map((opt) =>
            ui.button({
              key: opt.id,
              text: opt.label,
              size: "small",
              grow: 1,
              variant: mcpMode === opt.id ? "primary" : "neutral",
              pressed: mcpMode === opt.id,
              loading: saving.mcpMode === opt.id,
              disabled: saving.mcpMode !== null || saving.mcp !== null,
              onPress: () => selectMcpMode(sessionID, opt.id),
            }),
          ),
        ),
      ]
      if (availableMcps.length > 0) {
        mcpChildren.push(
          ui.col(
            { w: "full", gap: 2 },
            availableMcps.map((srv) => {
              const isSaving = saving.mcp === srv.name
              const canToggle = !srv.disabled && mcpMode === "manual" && saving.mcp === null && saving.mcpMode === null
              const typeLabel = srv.type === "remote" ? "远程" : "本地"
              const tags = []
              if (srv.authRequired) {
                tags.push(ui.badge({ key: "auth", text: "需登录认证", variant: "warning" }))
              }
              if (srv.duplicateOf) {
                tags.push(
                  ui.badge({
                    key: "dup",
                    text: srv.duplicateOf.disabledInAgy ? "agy 中已禁用" : "agy 中已启用",
                    variant: srv.duplicateOf.disabledInAgy ? "subtle" : "accent",
                  }),
                )
              }
              if (srv.skippedByDedup) {
                tags.push(ui.badge({ key: "skipped", text: "已跳过", variant: "subtle" }))
              }
              tags.push(
                ui.text(
                  isSaving
                    ? "…"
                    : srv.disabled
                      ? "已禁用"
                      : srv.enabled && !srv.skippedByDedup
                        ? `${typeLabel} · 已开启`
                        : typeLabel,
                  { size: 11, color: srv.enabled && !srv.skippedByDedup ? "status-success" : "text-weaker" },
                ),
              )
              return ui.row(
                {
                  key: srv.name,
                  w: "full",
                  align: "center",
                  justify: "between",
                  gap: 6,
                  pad: 6,
                  radius: 6,
                  fill: "surface-2",
                  hover: canToggle ? "surface-hover" : undefined,
                  disabled: !canToggle,
                  onPress: () => toggleMcp(sessionID, srv.name, !srv.enabled),
                },
                [ui.text(srv.name, { size: 12, grow: 1, truncate: true }), ui.row({ align: "center", gap: 4 }, tags)],
              )
            }),
          ),
        )
      }
      mcpChildren.push(ui.text(activeMcpMeta.detail, { size: 11, color: "text-weaker", wrap: true }))
      children.push(ui.col({ key: "mcp", w: "full", gap: 6 }, mcpChildren))
    }

    // ---- quota -----------------------------------------------------------------------
    const planTier = (usage.snapshot && usage.snapshot.planTier) || (st && st.planTier) || null
    const quotaBody = []
    if (usage.loading && !usage.snapshot && !usage.error) {
      quotaBody.push(
        ui.row({ key: "loading", align: "center", gap: 6 }, [
          ui.loader({ size: 14 }),
          ui.text("正在查询 Antigravity 配额…", { size: 12, color: "text-weak" }),
        ]),
      )
    } else if (usage.error) {
      quotaBody.push(
        ui.text(usage.error, { key: "error", size: 12, wrap: true, color: "status-danger" }),
      )
    }
    if (usage.snapshot && usage.snapshot.groups) {
      if (usage.snapshot.groups.length === 0) {
        quotaBody.push(ui.text("未返回配额数据。", { size: 12, color: "text-weaker" }))
      }
      for (const group of usage.snapshot.groups) {
        const groupName = formatQuotaGroupName(group.name)
        const groupChildren = [
          ui.text(groupName, { size: 11, weight: "medium", color: "text-weak" }),
        ]
        if ((!group.buckets || group.buckets.length === 0) && group.description && group.description !== group.name) {
          groupChildren.push(ui.text(group.description, { size: 11, color: "text-weaker", wrap: true }))
        }
        for (const bucket of group.buckets || []) {
          const winLabel = formatWindowLabel(bucket.window)
          const percent = bucket.remainingPercent
          const bTone = percent === null || percent === undefined ? "ok" : quotaTone(percent)
          const balanceText = formatQuotaBalance(bucket)
          const resetText = formatResetCountdown(bucket.resetAt, now)
          groupChildren.push(
            ui.col({ key: bucket.id, w: "full", gap: 3 }, [
              ui.row({ w: "full", align: "center", justify: "between", gap: 6 }, [
                ui.text(winLabel, { size: 12, color: "text-base" }),
                ui.row({ align: "center", gap: 4 }, [
                  ui.text(balanceText, {
                    size: 12,
                    tabular: true,
                    color:
                      bTone === "critical"
                        ? "status-danger"
                        : bTone === "low"
                          ? "status-warning"
                          : "text-weak",
                  }),
                  resetText ? ui.text(resetText, { size: 11, color: "text-weaker" }) : null,
                ]),
              ]),
              percent !== null && percent !== undefined
                ? ui.progressBar({
                    value: Math.min(100, Math.max(0, percent)),
                    max: 100,
                    tone: bTone === "critical" ? "danger" : bTone === "low" ? "warning" : "success",
                    height: 6,
                    label: `${groupName} ${winLabel}剩余`,
                  })
                : null,
            ]),
          )
        }
        quotaBody.push(ui.col({ key: group.name, w: "full", gap: 6 }, groupChildren))
      }
    }
    if (quotaBody.length === 0) {
      quotaBody.push(
        ui.row({ key: "checking", align: "center", gap: 6 }, [
          ui.loader({ size: 14 }),
          ui.text("正在查询 Antigravity 配额…", { size: 12, color: "text-weak" }),
        ]),
      )
    }
    children.push(
      ui.col({ key: "quota", w: "full", gap: 6 }, [
        sectionHead(
          ui.row({ align: "center", gap: 6 }, [
            ui.text("配额", { size: 12, weight: "semibold", color: "text-weak" }),
            planTier ? ui.badge({ text: planTier, variant: "subtle" }) : null,
          ]),
          ui.button({
            text: "刷新",
            icon: "refresh",
            size: "small",
            variant: "ghost",
            loading: usage.loading,
            onPress: () => fetchUsage(true),
          }),
        ),
        ui.col(
          { w: "full", pad: 10, radius: 8, fill: "surface-1", border: "border-weak", gap: 8 },
          quotaBody,
        ),
      ]),
    )

    // ---- footer actions ------------------------------------------------------------------
    children.push(
      ui.row({ key: "actions", w: "full", align: "center", gap: 6 }, [
        ui.button({
          text: `模型 (${st && typeof st.modelCount === "number" ? st.modelCount : "…"})`,
          icon: "refresh",
          size: "small",
          variant: "neutral",
          loading: saving.reloading,
          onPress: () => reloadModels(),
        }),
        ui.spacer(),
        ui.button({
          text: "重置会话",
          icon: "power",
          size: "small",
          variant: "ghost",
          disabled: !sessionID,
          onPress: () => resetSession(sessionID, directory),
        }),
      ]),
    )

    return ui.col({ w: "full", gap: 10 }, children)
  }

  // -------------------------------------------------------------------------
  // Commands (restore Desktop-only /agy-reset and /agy-reload)
  // -------------------------------------------------------------------------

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
    return { sessionID: sid || lastSessionId, directory: dir || lastDirectory }
  }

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
