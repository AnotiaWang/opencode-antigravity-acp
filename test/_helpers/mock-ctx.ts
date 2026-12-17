import { Effect, Queue, Stream } from "effect"

export interface MockNotice {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly metadata?: Record<string, unknown>
  readonly resume?: boolean
}

export interface MockCommand {
  readonly name: string
  readonly description?: string
  readonly execute: (input: any) => any
}

export interface MockEventSubscriber {
  readonly types: readonly string[]
  readonly emit: (evt: any) => void
}

export interface MockCtxOptions {
  readonly directory?: string
  readonly initialStorage?: Record<string, any>
  readonly options?: Record<string, unknown>
  readonly worktrees?: readonly string[]
  readonly enableEvents?: boolean
  readonly failSessionGet?: boolean
  readonly sessionInfos?: ReadonlyMap<
    string,
    { readonly location?: { readonly directory: string }; readonly parentID?: string; readonly [k: string]: unknown }
  >
  readonly sessionGet?: (input: any) => Effect.Effect<any, any>
  readonly sessionContext?: (input: any) => Effect.Effect<any, any>
  readonly sessionForm?: any
  readonly includeInstructionsApi?: boolean
  readonly liveEntries?: () =>
    | Array<{ key: string; value: unknown }>
    | Promise<Array<{ key: string; value: unknown }>>
  readonly permissionAssert?: (input: any) => Effect.Effect<void, unknown>
  readonly providerTransform?: (cb: (editor: any) => void) => Effect.Effect<any, any>
  readonly providerReload?: () => Effect.Effect<void, any>
  readonly logger?: Record<string, (...args: any[]) => any>
  readonly eventSubscribe?: (filter: { readonly types: readonly string[] }) => any
}

export interface MockCtxHandle {
  readonly ctx: any
  readonly store: Map<string, any>
  readonly storage: Map<string, any>
  readonly hooks: Map<string, Array<(input: any) => Effect.Effect<void>>>
  readonly commands: Map<string, MockCommand>
  readonly notices: MockNotice[]
  readonly titleUpdates: string[]
  readonly eventSubscribers: MockEventSubscriber[]
  readonly rpcEmitted: Array<{ readonly name: string; readonly data: any }>
  readonly emitEvent: (evt: any) => void
  readonly getRpcHandlers: () => Record<string, (input: any) => any>
  readonly getProviderReloadCount: () => number
  readonly setMcps: (entries: Array<[string, any]>) => void
}

export function createMockCtx(opts: MockCtxOptions = {}): MockCtxHandle {
  const directory = opts.directory ?? "/tmp/acp-test-dir"
  const store = new Map<string, any>(Object.entries(opts.initialStorage ?? {}))
  const hooks = new Map<string, Array<(input: any) => Effect.Effect<void>>>()
  const commands = new Map<string, MockCommand>()
  const notices: MockNotice[] = []
  const titleUpdates: string[] = []
  const eventSubscribers: MockEventSubscriber[] = []
  const rpcEmitted: Array<{ readonly name: string; readonly data: any }> = []
  let rpcHandlers: Record<string, (input: any) => any> = {}
  let providerReloadCount = 0
  let mcpEntries: Array<[string, any]> = []
  let mcpTransformCb: ((editor: any) => void) | undefined

  const includeInstructionsApi = opts.includeInstructionsApi ?? Boolean(opts.liveEntries)

  const sessionGet =
    opts.sessionGet ??
    (opts.failSessionGet
      ? () => Effect.fail(new Error("not found"))
      : opts.sessionInfos
        ? ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() => opts.sessionInfos!.get(sessionID) ?? { location: { directory } })
        : () => Effect.succeed({ location: { directory } }))

  const ctx: any = {
    location: { directory },
    options: opts.options ?? {},
    storage: {
      get: (key: string) => Effect.sync(() => store.get(key)),
      set: (key: string, val: any) =>
        Effect.sync(() => {
          store.set(key, val)
        }),
      remove: (key: string) =>
        Effect.sync(() => {
          store.delete(key)
        }),
    },
    session: {
      get: sessionGet,
      update: (args?: any) =>
        Effect.sync(() => {
          if (typeof args?.title === "string") titleUpdates.push(args.title)
        }),
      synthetic: (input: any) =>
        Effect.sync(() => {
          notices.push(input)
          return {}
        }),
      hook: (name: string, cb: (input: any) => Effect.Effect<void>) =>
        Effect.sync(() => {
          const list = hooks.get(name) ?? []
          list.push(cb)
          hooks.set(name, list)
          return { dispose: Effect.void }
        }),
      ...(opts.sessionContext ? { context: opts.sessionContext } : {}),
      ...(opts.sessionForm ? { form: opts.sessionForm } : {}),
      ...(includeInstructionsApi
        ? {
            instructions: {
              entry: {
                list: () =>
                  Effect.promise(async () => ({
                    data: opts.liveEntries ? await opts.liveEntries() : [],
                    entries: [],
                  })),
              },
            },
          }
        : {}),
    },
    permission: {
      assert: opts.permissionAssert ?? (() => Effect.void),
    },
    provider: {
      transform:
        opts.providerTransform ?? (() => Effect.sync(() => ({ dispose: Effect.void }))),
      reload:
        opts.providerReload ??
        (() =>
          Effect.sync(() => {
            providerReloadCount += 1
          })),
    },
    aisdk: {
      hook: () => Effect.sync(() => ({ dispose: Effect.void })),
    },
    rpc: {
      register: (_schema: any, handlers: Record<string, (input: any) => any>) =>
        Effect.sync(() => {
          rpcHandlers = handlers
          return {
            dispose: Effect.void,
            events: {
              emit: (name: string, data: unknown) =>
                Effect.sync(() => {
                  rpcEmitted.push({ name, data })
                }),
            },
          }
        }),
    },
    event: {
      subscribe:
        opts.eventSubscribe ??
        (opts.enableEvents
          ? (filter: { readonly types: readonly string[] }) => {
              const q = Effect.runSync(Queue.unbounded<any>())
              eventSubscribers.push({
                types: filter.types,
                emit: (evt) => {
                  if (filter.types.includes(evt?.type)) {
                    Effect.runSync(Queue.offer(q, evt))
                  }
                },
              })
              return Stream.fromQueue(q)
            }
          : () => ({ pipe: () => Effect.void })),
    },
    mcp: {
      list: () => Effect.succeed({}),
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          mcpTransformCb = cb
          cb({ list: () => mcpEntries })
          return { dispose: Effect.void }
        }),
    },
    command: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          cb({
            add: (def: MockCommand) => {
              commands.set(def.name, def)
            },
          })
          return { dispose: Effect.void }
        }),
    },
    ...(opts.worktrees
      ? {
          worktree: {
            list: () =>
              Effect.succeed({
                data: opts.worktrees!.map((dir) => ({ directory: dir })),
              }),
          },
        }
      : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  }

  return {
    ctx,
    store,
    storage: store,
    hooks,
    commands,
    notices,
    titleUpdates,
    eventSubscribers,
    rpcEmitted,
    emitEvent(evt: any) {
      for (const sub of eventSubscribers) {
        sub.emit(evt)
      }
    },
    getRpcHandlers: () => rpcHandlers,
    getProviderReloadCount: () => providerReloadCount,
    setMcps(entries: Array<[string, any]>) {
      mcpEntries = entries
      mcpTransformCb?.({ list: () => mcpEntries })
    },
  }
}

export function createPluginMockCtx(opts: MockCtxOptions = {}): MockCtxHandle {
  return createMockCtx({
    logger: {
      info: () => Effect.void,
      warn: () => Effect.void,
      debug: () => Effect.void,
    },
    ...opts,
  })
}
