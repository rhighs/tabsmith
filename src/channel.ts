import { randomBytes } from "node:crypto"
import { Data, Effect } from "effect"
import {
  type Bridge,
  type BrowserRecord,
  type BrowserStatus,
  createBridge,
  type ExtensionInfo,
  type PairingCode,
  SAFE_RETRY_METHODS,
} from "./bridge.ts"
import { isRecord, parseExtensionInfo } from "./bridge-protocol.ts"
import {
  clearOwnerRecord,
  type OwnerRecord,
  readOwnerRecord,
  writeOwnerRecord,
} from "./discovery.ts"

export type ChannelStatus = {
  readonly mode: "owner" | "proxy" | "unavailable"
  readonly port: number
  readonly connected: boolean
  readonly paired: boolean
  readonly pairGeneration?: number
  readonly extension?: ExtensionInfo
  readonly browsers?: readonly BrowserStatus[]
  readonly events: readonly string[]
  readonly owner?: { readonly pid: number; readonly location?: string }
  readonly error?: string
}

export class ChannelError extends Data.TaggedError("ChannelError")<{ message: string }> {}

export interface BrowserChannel {
  readonly mode: "owner" | "proxy" | "unavailable"
  status(): Effect.Effect<ChannelStatus, ChannelError>
  pair(name?: string): Effect.Effect<PairingCode, ChannelError>
  unpair(browser: string): Effect.Effect<void, ChannelError>
  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Effect.Effect<T, ChannelError>
  stop(): Effect.Effect<void, ChannelError>
}

export interface ChannelOptions {
  readonly port: number
  readonly extensionOrigin?: string
  readonly extensionOrigins?: readonly string[] | ReadonlySet<string>
  readonly stateFile: string
  readonly proxyOnly?: boolean
  readonly browser?: string
  readonly readExtensionToken?: () => Promise<string | undefined>
  readonly readBrowsers?: () => Promise<unknown>
  readonly onBrowsers?: (browsers: readonly BrowserRecord[]) => void | Promise<void>
  readonly location?: string
  readonly resolveMs?: number
  readonly log?: (message: string) => void
}

const RESOLVE_STEP_MS = 200

const DEFAULT_RESOLVE_MS = 5_000

const PROXY_RESOLVE_MS = 1_500

const RELOCATE_MS = 1_500

const PROBE_TIMEOUT_MS = 1_500

const REQUEST_TIMEOUT_MS = 15_000

const UNAVAILABLE_RETRY_MS = 10_000

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export const oldDaemonMessage = (port: number): string =>
  `browser bridge: the daemon on 127.0.0.1:${port} does not know browser names yet; restart it with tabsmith service restart`

const toChannelError = (cause: unknown) => new ChannelError({ message: describe(cause) })

const isPreSendConnectError = (message: string): boolean =>
  /ECONNREFUSED|ConnectionRefused|Unable to connect|connect failed/i.test(message)

const parsePairingCode = (value: unknown): PairingCode => {
  if (!isRecord(value) || typeof value.code !== "string" || typeof value.expiresAt !== "number") {
    throw new Error("browser bridge: owner returned an invalid pairing code")
  }
  return { code: value.code, expiresAt: value.expiresAt }
}

const parseBrowsers = (value: unknown): readonly BrowserStatus[] | undefined => {
  if (!Array.isArray(value)) {
    return
  }
  return value.filter(isRecord).map((item) => {
    const extension = parseExtensionInfo(item.extension)
    return {
      name: String(item.name),
      connected: item.connected === true,
      pairedAt: Number(item.pairedAt),
      ...(extension === undefined ? {} : { extension }),
    }
  })
}

class OwnerUnreachable extends Error {
  readonly beforeSend: boolean
  constructor(message: string, beforeSend = false) {
    super(message)
    this.beforeSend = beforeSend
  }
}

type RpcOutcome =
  | { readonly kind: "result"; readonly value: unknown }
  | { readonly kind: "owner-error"; readonly message: string }
  | { readonly kind: "unreachable"; readonly message: string; readonly beforeSend: boolean }

const rpc = (record: OwnerRecord, payload: unknown, timeoutMs: number): Promise<RpcOutcome> =>
  fetch(`http://127.0.0.1:${record.port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${record.controlToken}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(
    async (response): Promise<RpcOutcome> => {
      if (response.status === 401 || response.status === 403) {
        return {
          kind: "unreachable",
          message: "browser bridge: the owner rejected this location's control token",
          beforeSend: true,
        }
      }
      if (response.status === 400 || response.status === 405 || response.status === 415) {
        const parsed = await response.json().catch(() => undefined)
        const msg =
          isRecord(parsed) && typeof parsed.error === "string"
            ? parsed.error
            : `browser bridge: owner rejected request (${response.status})`
        return { kind: "owner-error", message: msg }
      }
      if (!response.ok) {
        return {
          kind: "unreachable",
          message: `browser bridge: the owner responded ${response.status}`,
          beforeSend: false,
        }
      }
      const parsed: unknown = await response.json()
      const body = isRecord(parsed) ? parsed : {}
      if (body.ok === true) {
        return { kind: "result", value: body.result }
      }
      return {
        kind: "owner-error",
        message: typeof body.error === "string" ? body.error : "browser bridge: owner error",
      }
    },
    (cause): RpcOutcome => {
      const detail = describe(cause)
      return {
        kind: "unreachable",
        message: `browser bridge: owner unreachable (${detail})`,
        beforeSend: isPreSendConnectError(detail),
      }
    },
  )

export async function createBrowserChannelService(
  options: ChannelOptions,
): Promise<ManagedBrowserChannel> {
  const proxyOnly = options.proxyOnly === true
  const resolveMs = options.resolveMs ?? (proxyOnly ? PROXY_RESOLVE_MS : DEFAULT_RESOLVE_MS)
  const controlToken = randomBytes(32).toString("hex")
  const log = options.log ?? (() => {})

  let mode: BrowserChannel["mode"] = "unavailable"
  let bridge: Bridge | undefined
  let record: OwnerRecord | undefined
  let ownerBrowsers: readonly BrowserStatus[] | undefined
  let error: string | undefined
  let recovering: Promise<boolean> | undefined
  let unavailableCheckedAt = 0
  let stopped = false

  const ownerInfo = (source: OwnerRecord) => ({
    pid: source.pid,
    ...(source.location === undefined ? {} : { location: source.location }),
  })

  const becomeOwner = async (): Promise<boolean> => {
    if (proxyOnly || stopped) {
      return false
    }
    if (bridge) {
      mode = "owner"
      return true
    }
    const extensionToken = await options.readExtensionToken?.()
    const browsers = await options.readBrowsers?.()
    if (stopped) {
      return false
    }
    const candidate = createBridge({
      port: options.port,
      ...(options.extensionOrigin === undefined
        ? {}
        : { extensionOrigin: options.extensionOrigin }),
      ...(options.extensionOrigins === undefined
        ? {}
        : { extensionOrigins: options.extensionOrigins }),
      controlToken,
      ...(extensionToken ? { token: extensionToken } : {}),
      browsers,
      ...(options.onBrowsers ? { onBrowsers: options.onBrowsers } : {}),
      log,
    })
    try {
      await candidate.start()
    } catch (cause) {
      error = describe(cause)
      return false
    }
    if (stopped) {
      await candidate.stop().catch(() => undefined)
      return false
    }
    bridge = candidate
    mode = "owner"
    record = undefined
    error = undefined
    await writeOwnerRecord(options.stateFile, {
      port: candidate.port,
      controlToken,
      pid: process.pid,
      ...(options.location === undefined ? {} : { location: options.location }),
      updatedAt: new Date().toISOString(),
    })
    if (stopped) {
      await clearOwnerRecord(options.stateFile, controlToken).catch(() => undefined)
      await candidate.stop().catch(() => undefined)
      bridge = undefined
      mode = "unavailable"
      return false
    }
    log(`owning the bridge on 127.0.0.1:${candidate.port}`)
    return true
  }

  const adoptOwner = async (): Promise<boolean> => {
    if (stopped) {
      return false
    }
    const found = await readOwnerRecord(options.stateFile)
    if (!found || found.port !== options.port) {
      if (proxyOnly || error === undefined) {
        error = `no running bridge daemon on 127.0.0.1:${options.port}`
      }
      return false
    }
    const outcome = await rpc(found, { op: "status" }, PROBE_TIMEOUT_MS)
    if (outcome.kind !== "result") {
      if (proxyOnly || error === undefined) {
        error = outcome.message
      }
      return false
    }
    record = found
    ownerBrowsers = isRecord(outcome.value) ? parseBrowsers(outcome.value.browsers) : undefined
    mode = "proxy"
    error = undefined
    log(`forwarding to the bridge owned by pid ${found.pid} on 127.0.0.1:${found.port}`)
    return true
  }

  const settle = async (budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs
    for (;;) {
      if (stopped) {
        return false
      }
      if (!proxyOnly && (await becomeOwner())) {
        return true
      }
      if (await adoptOwner()) {
        return true
      }
      if (Date.now() >= deadline) {
        if (!bridge) {
          record = undefined
          mode = "unavailable"
        }
        return false
      }
      await Bun.sleep(RESOLVE_STEP_MS)
    }
  }

  const recover = (budgetMs: number): Promise<boolean> => {
    if (recovering) {
      return recovering
    }
    const attempt = settle(budgetMs).finally(() => {
      recovering = undefined
    })
    recovering = attempt
    return attempt
  }

  const refuseUnknownNames = () => {
    if (ownerBrowsers === undefined) {
      throw new Error(oldDaemonMessage(options.port))
    }
  }

  const forwardRequest = async <T>(
    target: OwnerRecord,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<T> => {
    if (options.browser !== undefined) {
      refuseUnknownNames()
    }
    const outcome = await rpc(
      target,
      {
        op: "request",
        method,
        params,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(options.browser === undefined ? {} : { browser: options.browser }),
      },
      (timeoutMs ?? REQUEST_TIMEOUT_MS) + 5_000,
    )
    if (outcome.kind === "result") {
      return outcome.value as T
    }
    if (outcome.kind === "owner-error") {
      throw new Error(outcome.message)
    }
    throw new OwnerUnreachable(outcome.message, outcome.beforeSend)
  }

  const performRequest = <T>(method: string, params: unknown, timeoutMs?: number): Promise<T> => {
    if (bridge) {
      return bridge.request<T>(method, params, timeoutMs, options.browser)
    }
    if (record) {
      return forwardRequest<T>(record, method, params, timeoutMs)
    }
    return Promise.reject(
      new OwnerUnreachable(
        error ?? `browser bridge: no running daemon on 127.0.0.1:${options.port}`,
        true,
      ),
    )
  }

  const call = async <T>(run: () => Promise<T>, budgetMs: number): Promise<T> => {
    try {
      return await run()
    } catch (cause) {
      if (!(cause instanceof OwnerUnreachable)) {
        throw cause
      }
      if (!(await recover(budgetMs))) {
        throw cause
      }
      return run()
    }
  }

  const unavailableHint = (detail: string) =>
    `browser bridge: service unavailable on 127.0.0.1:${options.port}: start it with tabsmith service start or tabsmith daemon (${detail})`

  const request = async <T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<T> => {
    const hadLiveOwner = bridge !== undefined || record !== undefined
    try {
      return await performRequest<T>(method, params, timeoutMs)
    } catch (cause) {
      if (!(cause instanceof OwnerUnreachable)) {
        throw cause
      }
      const recovered = await recover(RELOCATE_MS)
      if (!hadLiveOwner || cause.beforeSend) {
        if (!recovered) {
          throw new Error(unavailableHint(cause.message))
        }
        return performRequest<T>(method, params, timeoutMs)
      }
      if (!SAFE_RETRY_METHODS.has(method)) {
        throw new Error(
          `browser bridge: service connection dropped during ${method}; the action may or may not have happened, check page state before retrying`,
        )
      }
      if (!recovered) {
        throw new Error(unavailableHint(cause.message))
      }
      const paired = bridge?.browsers ?? ownerBrowsers ?? []
      if (options.browser === undefined && paired.length > 1) {
        throw new Error(
          `browser bridge: service connection dropped during ${method} and several browsers are paired (${paired.map((browser) => browser.name).join(", ")}); run it again with --browser <name>`,
        )
      }
      return performRequest<T>(method, params, timeoutMs)
    }
  }

  const askOwner = async (payload: unknown): Promise<unknown> => {
    if (!record) {
      throw new OwnerUnreachable(
        error ?? `browser bridge: no running daemon on 127.0.0.1:${options.port}`,
        true,
      )
    }
    const outcome = await rpc(record, payload, PROBE_TIMEOUT_MS)
    if (outcome.kind === "result") {
      return outcome.value
    }
    if (outcome.kind === "owner-error") {
      throw new Error(outcome.message)
    }
    throw new OwnerUnreachable(outcome.message, outcome.beforeSend)
  }

  const pair = (name?: string): Promise<PairingCode> =>
    call(async () => {
      if (bridge) {
        return bridge.pair(name)
      }
      if (record && name !== undefined) {
        refuseUnknownNames()
      }
      return parsePairingCode(
        await askOwner({ op: "pair", ...(name === undefined ? {} : { name }) }),
      )
    }, RELOCATE_MS)

  const unpair = (browser: string): Promise<void> =>
    call(async () => {
      if (bridge) {
        return bridge.unpair(browser)
      }
      if (record) {
        refuseUnknownNames()
      }
      await askOwner({ op: "unpair", browser })
    }, RELOCATE_MS)

  const proxyStatus = async (target: OwnerRecord): Promise<ChannelStatus> => {
    const outcome = await rpc(target, { op: "status" }, PROBE_TIMEOUT_MS + 1_000)
    if (outcome.kind === "result") {
      const value = isRecord(outcome.value) ? outcome.value : {}
      const extension = parseExtensionInfo(value.extension)
      const browsers = parseBrowsers(value.browsers)
      return {
        mode: "proxy",
        port: target.port,
        connected: value.connected === true,
        paired: value.paired === true,
        ...(typeof value.pairGeneration === "number"
          ? { pairGeneration: value.pairGeneration }
          : {}),
        ...(extension === undefined ? {} : { extension }),
        ...(browsers === undefined ? {} : { browsers }),
        events: Array.isArray(value.events) ? value.events.map(String) : [],
        owner: ownerInfo(target),
      }
    }
    if (outcome.kind === "owner-error") {
      return {
        mode: "proxy",
        port: target.port,
        connected: false,
        paired: false,
        events: [],
        owner: ownerInfo(target),
        error: outcome.message,
      }
    }
    throw new OwnerUnreachable(outcome.message, outcome.beforeSend)
  }

  const status = async (): Promise<ChannelStatus> => {
    if (bridge) {
      return {
        mode: "owner",
        port: bridge.port,
        connected: bridge.connected,
        paired: bridge.paired,
        pairGeneration: bridge.pairGeneration,
        ...(bridge.extension === undefined ? {} : { extension: bridge.extension }),
        browsers: bridge.browsers,
        events: bridge.events.slice(-6),
        ...(error === undefined ? {} : { error }),
      }
    }
    if (record) {
      try {
        return await proxyStatus(record)
      } catch (cause) {
        if (!(cause instanceof OwnerUnreachable)) {
          throw cause
        }
        if (await recover(RELOCATE_MS)) {
          return status()
        }
        return {
          mode: "unavailable",
          port: options.port,
          connected: false,
          paired: false,
          events: [],
          error: cause.message,
        }
      }
    }
    if (Date.now() - unavailableCheckedAt >= UNAVAILABLE_RETRY_MS) {
      unavailableCheckedAt = Date.now()
      if (await recover(RELOCATE_MS)) {
        return status()
      }
    }
    return {
      mode: "unavailable",
      port: options.port,
      connected: false,
      paired: false,
      events: [],
      ...(error === undefined ? {} : { error }),
    }
  }

  const stop = async () => {
    stopped = true
    if (bridge) {
      const running = bridge
      bridge = undefined
      await clearOwnerRecord(options.stateFile, controlToken)
      await running.stop()
    }
    record = undefined
    mode = "unavailable"
  }

  await settle(resolveMs)
  if (!bridge && !record) {
    unavailableCheckedAt = Date.now()
    if (!error) {
      error = `browser bridge: cannot reach 127.0.0.1:${options.port}`
    }
    log(`bridge unavailable: ${error}`)
  }

  return {
    get mode() {
      return mode
    },
    status,
    pair,
    unpair,
    request,
    stop,
  }
}

export const createBrowserChannel = (
  options: ChannelOptions,
): Effect.Effect<BrowserChannel, ChannelError> =>
  Effect.tryPromise({
    try: () => createBrowserChannelService(options),
    catch: toChannelError,
  }).pipe(
    Effect.map((service) => ({
      get mode() {
        return service.mode
      },
      status: () => Effect.tryPromise({ try: () => service.status(), catch: toChannelError }),
      pair: (name?: string) =>
        Effect.tryPromise({ try: () => service.pair(name), catch: toChannelError }),
      unpair: (browser: string) =>
        Effect.tryPromise({ try: () => service.unpair(browser), catch: toChannelError }),
      request: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) =>
        Effect.tryPromise({
          try: () => service.request<T>(method, params, timeoutMs),
          catch: toChannelError,
        }),
      stop: () => Effect.tryPromise({ try: () => service.stop(), catch: toChannelError }),
    })),
  )

export type PromiseBrowserChannel = {
  readonly mode: "owner" | "proxy" | "unavailable"
  status(): Promise<ChannelStatus>
  pair(name?: string): Promise<PairingCode>
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  stop(): Promise<void>
}

export type ManagedBrowserChannel = PromiseBrowserChannel & {
  unpair(browser: string): Promise<void>
}

export const asPromiseChannel = (channel: BrowserChannel): ManagedBrowserChannel => ({
  get mode() {
    return channel.mode
  },
  status: () => Effect.runPromise(channel.status()),
  pair: (name?: string) => Effect.runPromise(channel.pair(name)),
  unpair: (browser: string) => Effect.runPromise(channel.unpair(browser)),
  request: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) =>
    Effect.runPromise(channel.request<T>(method, params, timeoutMs)),
  stop: () => Effect.runPromise(channel.stop()),
})
