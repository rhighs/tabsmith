import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import { handleControlRequest } from "./bridge-control.ts"
import { handlePairApproval, type PairApproval } from "./bridge-pair.ts"
import {
  BROWSER_NAME_RULE,
  type BrowserRecord,
  type BrowserStatus,
  type ExtensionInfo,
  isBrowserName,
  isInstallId,
  isRecord,
} from "./bridge-protocol.ts"
import {
  type BridgeSocket,
  type BrowserConnection,
  createBrowserConnection,
  type SocketData,
} from "./browser-connection.ts"
import { BrowserNameError, createBrowserRegistry } from "./browser-registry.ts"
import { diskExtensionVersion } from "./config.ts"

export {
  type BrowserRecord,
  type BrowserStatus,
  EXTENSION_CAPABILITIES,
  type ExtensionInfo,
  isStaleExtension,
  SAFE_RETRY_METHODS,
} from "./bridge-protocol.ts"

export type BridgeEvent = { readonly name: string; readonly data: unknown }

export type PairingCode = {
  readonly code: string
  readonly expiresAt: number
}

export interface BridgeOptions {
  readonly port: number
  readonly extensionOrigin?: string
  readonly extensionOrigins?: readonly string[] | ReadonlySet<string>
  readonly token?: string
  readonly browsers?: unknown
  readonly onBrowsers?: (browsers: readonly BrowserRecord[]) => void | Promise<void>
  readonly controlToken?: string
  readonly diskVersion?: string
  readonly onEvent?: (event: BridgeEvent) => void
  readonly authTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly reconnectWaitMs?: number
  readonly heartbeatMs?: number
  readonly staleMs?: number
  readonly now?: () => number
  readonly log?: (message: string) => void
}

export interface Bridge {
  readonly port: number
  readonly connected: boolean
  readonly paired: boolean
  readonly pairGeneration: number
  readonly extension: ExtensionInfo | undefined
  readonly browsers: readonly BrowserStatus[]
  readonly events: readonly string[]
  start(): Promise<void>
  stop(): Promise<void>
  pair(name?: string): PairingCode
  unpair(browser: string): Promise<void>
  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    browser?: string,
  ): Promise<T>
}

type SocketApproval = PairApproval<BridgeSocket>

const DEFAULT_AUTH_TIMEOUT_MS = 10_000

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const DEFAULT_RECONNECT_WAIT_MS = 3_000

const DEFAULT_HEARTBEAT_MS = 20_000

const DEFAULT_STALE_MS = 60_000

const PAIRING_TTL_MS = 300_000

const digest = (value: string): Buffer => createHash("sha256").update(value).digest()

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b))
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export function createBridge(options: BridgeOptions): Bridge {
  const now = options.now ?? (() => Date.now())
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const reconnectWaitMs = options.reconnectWaitMs ?? DEFAULT_RECONNECT_WAIT_MS
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const log = options.log ?? (() => {})
  const resolveDiskVersion = (): string => options.diskVersion ?? diskExtensionVersion()
  const allowedOrigins = new Set<string>([
    ...(options.extensionOrigin === undefined ? [] : [options.extensionOrigin]),
    ...(options.extensionOrigins ?? []),
  ])

  let server: Bun.Server<SocketData> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let pairing: (PairingCode & { readonly name: string | undefined }) | undefined
  let pairGeneration = 0
  const sockets = new Set<BridgeSocket>()
  const approvals = new Map<string, SocketApproval>()
  const events: string[] = []

  const clearAuthTimer = (socket: BridgeSocket) => {
    if (socket.data.authTimer) {
      clearTimeout(socket.data.authTimer)
      socket.data.authTimer = undefined
    }
  }

  const armAuthTimer = (socket: BridgeSocket, ms: number) => {
    clearAuthTimer(socket)
    const timer = setTimeout(() => {
      socket.data.authTimer = undefined
      if (socket.data.browser || socket.data.closed) {
        return
      }
      if (!socket.data.pairingPending) {
        record("closed idle unpaired socket")
        closeSocket(socket, 1000, "idle")
        return
      }
      closeUnauthenticated(socket, "authentication timeout")
    }, ms)
    timer.unref?.()
    socket.data.authTimer = timer
  }

  const record = (message: string) => {
    events.push(`${new Date().toISOString().slice(11, 19)} ${message}`)
    if (events.length > 12) {
      events.splice(0, events.length - 12)
    }
    log(message)
  }

  const closeSocket = (socket: BridgeSocket, code: number, reason: string) => {
    clearAuthTimer(socket)
    try {
      socket.close(code, reason)
    } catch (error) {
      log(`ignored socket close failure: ${describe(error)}`)
    }
  }

  const send = (socket: BridgeSocket, payload: unknown): boolean => {
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch (error) {
      log(`ignored socket send failure: ${describe(error)}`)
      return false
    }
  }

  const registry = createBrowserRegistry({
    stored: options.browsers,
    legacyToken: options.token,
    now,
    sameSecret,
    connect: (paired) =>
      createBrowserConnection(paired, {
        requestTimeoutMs,
        reconnectWaitMs,
        staleMs,
        now,
        send,
        closeSocket,
      }),
    persist: async (records) => options.onBrowsers?.(records),
  })

  const connectedBrowsers = () => registry.browsers.filter((browser) => browser.connected)

  const soleExtension = (): ExtensionInfo | undefined => {
    const connected = connectedBrowsers()
    return connected.length === 1 ? connected[0]?.extension : undefined
  }

  const browserStatuses = () => registry.browsers.map((browser) => browser.status)

  const closeUnauthenticated = (socket: BridgeSocket, reason: string) => {
    record(`rejected: ${reason}`)
    send(socket, { t: "auth-fail", reason })
    closeSocket(socket, 1008, reason)
  }

  const acceptSocket = (socket: BridgeSocket, browser: BrowserConnection) => {
    clearAuthTimer(socket)
    socket.data.browser = browser
    socket.data.pairingPending = false
    browser.attach(socket)
  }

  const issueToken = async (socket: BridgeSocket, name?: string): Promise<string> => {
    const token = randomBytes(32).toString("hex")
    const paired = await registry.pair(socket.data, token, name, (browser) => {
      pairGeneration += 1
      if (socket.data.closed) {
        throw new Error("browser bridge: extension socket closed before pairing completed")
      }
      acceptSocket(socket, browser)
      send(socket, {
        t: "pair-ok",
        token,
        browser: browser.name,
        diskVersion: resolveDiskVersion(),
      })
      record(`extension paired as ${browser.name}`)
    })
    return paired.name
  }

  const handlePair = async (socket: BridgeSocket, code: string) => {
    const active = pairing
    if (!active || now() > active.expiresAt || !sameSecret(code.trim(), active.code)) {
      closeUnauthenticated(socket, "invalid or expired pairing code")
      return
    }
    pairing = undefined
    try {
      await issueToken(socket, active.name)
    } catch (error) {
      if (error instanceof BrowserNameError) {
        pairing ??= active
        closeUnauthenticated(socket, error.message)
        return
      }
      record(`pairing persistence failed: ${describe(error)}`)
      closeSocket(socket, 1011, "pairing failed")
    }
  }

  const handlePairRequest = (socket: BridgeSocket) => {
    const id = randomBytes(16).toString("hex")
    const approval = randomBytes(24).toString("hex")
    const expiresAt = now() + PAIRING_TTL_MS
    socket.data.pairingPending = true
    armAuthTimer(socket, PAIRING_TTL_MS)
    approvals.set(id, { socket, token: approval, expiresAt })
    const port = server?.port ?? options.port
    send(socket, {
      t: "pair-url",
      url: `http://127.0.0.1:${port}/pair/${id}?token=${approval}`,
      expiresAt,
    })
    record("pairing approval requested")
  }

  const findByToken = (candidate: string): BrowserConnection | undefined => {
    let match: BrowserConnection | undefined
    for (const browser of registry.browsers) {
      if (sameSecret(candidate, browser.record.token)) {
        match = browser
      }
    }
    return match
  }

  const handleAuth = (socket: BridgeSocket, candidate: string) => {
    const browser = findByToken(candidate)
    if (!browser) {
      closeUnauthenticated(socket, "invalid token")
      return
    }
    acceptSocket(socket, browser)
    send(socket, { t: "auth-ok", browser: browser.name, diskVersion: resolveDiskVersion() })
    record(`extension authenticated as ${browser.name}`)
    if (socket.data.installId && !browser.record.installId) {
      registry
        .adoptInstallId(browser, socket.data.installId)
        .catch((error) => record(`could not store the install id: ${describe(error)}`))
    }
  }

  const removeBrowser = async (browser: BrowserConnection): Promise<BridgeSocket | undefined> => {
    await registry.remove(browser)
    record(`unpaired ${browser.name}`)
    return browser.end(new Error(`browser bridge: ${browser.name} was unpaired`))
  }

  const handleUnpair = async (socket: BridgeSocket, browser: BrowserConnection) => {
    try {
      const last = await removeBrowser(browser)
      if (last) {
        closeSocket(last, 1000, "unpaired")
      }
    } catch (error) {
      record(`unpairing ${browser.name} failed: ${describe(error)}`)
      closeSocket(socket, 1011, "unpairing failed")
    }
  }

  const unpair = async (name: string): Promise<void> => {
    const socket = await removeBrowser(registry.find(name))
    if (socket) {
      send(socket, { t: "auth-fail", reason: `${name} was unpaired; pair this browser again` })
      closeSocket(socket, 1000, "unpaired")
    }
  }

  const handleMessage = (socket: BridgeSocket, raw: string | Buffer) => {
    socket.data.lastSeen = now()
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : raw.toString())
      if (!isRecord(parsed)) {
        return
      }
      message = parsed
    } catch {
      return
    }

    const browser = socket.data.browser
    if (!browser) {
      if (isInstallId(message.installId)) {
        socket.data.installId = message.installId
      }
      if (typeof message.label === "string") {
        socket.data.label = message.label
      }
      if (message.t === "auth" && typeof message.token === "string") {
        handleAuth(socket, message.token)
        return
      }
      if (message.t === "pair" && typeof message.code === "string") {
        void handlePair(socket, message.code)
        return
      }
      if (message.t === "pair-request") {
        handlePairRequest(socket)
        return
      }
      closeUnauthenticated(socket, "authentication required")
      return
    }

    if (!browser.holds(socket)) {
      return
    }

    switch (message.t) {
      case "hello":
        browser.receiveHello(message)
        return
      case "ping":
        send(socket, { t: "pong" })
        return
      case "pong":
        return
      case "event":
        if (typeof message.name === "string") {
          options.onEvent?.({ name: message.name, data: message.data })
        }
        return
      case "res":
        browser.receiveResponse(message)
        return
      case "unpair":
        void handleUnpair(socket, browser)
        return
      default:
        return
    }
  }

  const handlePairPage = (request: Request, url: URL): Promise<Response> =>
    handlePairApproval(request, url, {
      approvals,
      now,
      sameSecret,
      send,
      suggestName: (socket) => registry.suggestName(socket.data),
      issueToken,
    })

  const issuePairing = (name?: string): PairingCode => {
    if (name !== undefined && !isBrowserName(name)) {
      throw new BrowserNameError(BROWSER_NAME_RULE)
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
    const expiresAt = now() + PAIRING_TTL_MS
    pairing = { code, expiresAt, name }
    return { code, expiresAt }
  }

  const dispatch = async <T>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    browser?: string,
  ): Promise<T> => registry.pick(browser, params).request<T>(method, params, timeoutMs)

  const handleControl = (request: Request): Promise<Response> =>
    handleControlRequest(request, {
      controlToken: options.controlToken,
      sameSecret,
      getStatus: () => {
        const extension = soleExtension()
        return {
          port: server?.port ?? options.port,
          connected: connectedBrowsers().length > 0,
          paired: registry.browsers.length > 0,
          pairGeneration,
          ...(extension === undefined ? {} : { extension }),
          browsers: browserStatuses(),
          events: events.slice(-6),
        }
      },
      issuePairing,
      unpair,
      dispatch,
    })

  return {
    get port() {
      return server?.port ?? options.port
    },
    get connected() {
      return connectedBrowsers().length > 0
    },
    get paired() {
      return registry.browsers.length > 0
    },
    get pairGeneration() {
      return pairGeneration
    },
    get extension() {
      return soleExtension()
    },
    get browsers() {
      return browserStatuses()
    },
    get events() {
      return [...events]
    },

    async start() {
      if (server) {
        return
      }
      try {
        server = Bun.serve<SocketData>({
          hostname: "127.0.0.1",
          port: options.port,
          idleTimeout: 0,
          fetch(request, srv) {
            const url = new URL(request.url)
            if (url.pathname.startsWith("/pair/")) {
              return handlePairPage(request, url)
            }
            if (url.pathname === "/rpc") {
              return handleControl(request)
            }
            if (url.pathname !== "/ws") {
              return new Response("not found", { status: 404 })
            }
            const origin = request.headers.get("origin") ?? ""
            if (!allowedOrigins.has(origin)) {
              return new Response("forbidden", { status: 403 })
            }
            if (
              srv.upgrade(request, {
                data: { closed: false, pairingPending: false, lastSeen: now() },
              })
            ) {
              return undefined
            }
            return new Response("upgrade failed", { status: 400 })
          },
          websocket: {
            open(socket) {
              sockets.add(socket)
              record("extension socket opened")
              armAuthTimer(socket, authTimeoutMs)
            },
            message: handleMessage,
            close(socket) {
              socket.data.closed = true
              clearAuthTimer(socket)
              sockets.delete(socket)
              record("extension socket closed")
              for (const [id, entry] of approvals) {
                if (entry.socket === socket) {
                  approvals.delete(id)
                }
              }
              socket.data.browser?.detach(socket)
            },
          },
        })
      } catch (error) {
        throw new Error(
          `browser bridge: cannot listen on 127.0.0.1:${options.port} (${describe(error)})`,
        )
      }
      heartbeat = setInterval(() => {
        for (const browser of registry.browsers) {
          browser.beat()
        }
      }, heartbeatMs)
      heartbeat.unref?.()
      log(`listening on 127.0.0.1:${server.port}`)
      if (options.token) {
        await registry
          .save()
          .catch((error) => record(`could not store the paired browsers: ${describe(error)}`))
      }
    },

    async stop() {
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = undefined
      }
      for (const socket of sockets) {
        clearAuthTimer(socket)
      }
      sockets.clear()
      approvals.clear()
      for (const browser of registry.browsers) {
        const socket = browser.end(new Error("browser bridge: stopped"))
        if (socket) {
          closeSocket(socket, 1001, "bridge stopped")
        }
      }
      const running = server
      server = undefined
      if (running) {
        await running.stop(true)
      }
    },

    pair: issuePairing,
    unpair,
    request: dispatch,
  }
}
