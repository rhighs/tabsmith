import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import { handleControlRequest } from "./bridge-control.ts"
import { handlePairApproval, type PairApproval } from "./bridge-pair.ts"
import {
  type ExtensionInfo,
  requiredCapability,
  SAFE_RETRY_METHODS,
  STALE_FAILURE,
  staleExtensionError,
} from "./bridge-protocol.ts"
import { diskExtensionVersion } from "./config.ts"

export {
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
  readonly extensionOrigin: string
  readonly token?: string
  readonly onToken?: (token: string) => void | Promise<void>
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
  readonly events: readonly string[]
  start(): Promise<void>
  stop(): Promise<void>
  pair(): PairingCode
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
}

type SocketData = {
  authed: boolean
  closed: boolean
  pairingPending: boolean
  lastSeen: number
  authTimer?: ReturnType<typeof setTimeout> | undefined
}

type Pending = {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly socket: Bun.ServerWebSocket<SocketData>
}

type SocketApproval = PairApproval<Bun.ServerWebSocket<SocketData>>

const DEFAULT_AUTH_TIMEOUT_MS = 10_000

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const DEFAULT_RECONNECT_WAIT_MS = 3_000

const DEFAULT_HEARTBEAT_MS = 20_000

const DEFAULT_STALE_MS = 60_000

const PAIRING_TTL_MS = 300_000

class SocketDroppedError extends Error {}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest()

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b))
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"

export function createBridge(options: BridgeOptions): Bridge {
  const now = options.now ?? (() => Date.now())
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const reconnectWaitMs = options.reconnectWaitMs ?? DEFAULT_RECONNECT_WAIT_MS
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const log = options.log ?? (() => {})
  const resolveDiskVersion = (): string => options.diskVersion ?? diskExtensionVersion()

  let token = options.token
  let server: Bun.Server<SocketData> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let pairing: PairingCode | undefined
  let extension: ExtensionInfo | undefined
  let authedSocket: Bun.ServerWebSocket<SocketData> | undefined
  let pairGeneration = 0
  const sockets = new Set<Bun.ServerWebSocket<SocketData>>()
  const pending = new Map<string, Pending>()
  const approvals = new Map<string, SocketApproval>()
  const readyListeners = new Set<() => void>()
  const events: string[] = []
  let sequence = 0

  const clearAuthTimer = (socket: Bun.ServerWebSocket<SocketData>) => {
    if (socket.data.authTimer) {
      clearTimeout(socket.data.authTimer)
      socket.data.authTimer = undefined
    }
  }

  const armAuthTimer = (socket: Bun.ServerWebSocket<SocketData>, ms: number) => {
    clearAuthTimer(socket)
    const timer = setTimeout(() => {
      socket.data.authTimer = undefined
      if (socket.data.authed || socket.data.closed) {
        return
      }
      if (!token && !socket.data.pairingPending) {
        record("closed idle unpaired socket")
        closeSocket(socket, 1000, "idle")
        return
      }
      closeUnauthenticated(socket, "authentication timeout")
    }, ms)
    timer.unref?.()
    socket.data.authTimer = timer
  }

  const notifyReady = () => {
    for (const listener of [...readyListeners]) {
      listener()
    }
  }

  const hasReadySocket = (capability: string | undefined): boolean => {
    if (!authedSocket) {
      return false
    }
    if (!capability) {
      return true
    }
    return Boolean(extension?.capabilities?.includes(capability))
  }

  const waitForReconnect = (capability: string | undefined): Promise<boolean> => {
    if (hasReadySocket(capability)) {
      return Promise.resolve(true)
    }
    if (reconnectWaitMs <= 0) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer)
        readyListeners.delete(check)
        resolve(ok)
      }
      const check = () => {
        if (hasReadySocket(capability)) {
          done(true)
        }
      }
      const timer = setTimeout(() => done(hasReadySocket(capability)), reconnectWaitMs)
      readyListeners.add(check)
    })
  }

  const record = (message: string) => {
    events.push(`${new Date().toISOString().slice(11, 19)} ${message}`)
    if (events.length > 12) {
      events.splice(0, events.length - 12)
    }
    log(message)
  }

  const closeSocket = (socket: Bun.ServerWebSocket<SocketData>, code: number, reason: string) => {
    clearAuthTimer(socket)
    try {
      socket.close(code, reason)
    } catch (error) {
      log(`ignored socket close failure: ${describe(error)}`)
    }
  }

  const send = (socket: Bun.ServerWebSocket<SocketData>, payload: unknown): boolean => {
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch (error) {
      log(`ignored socket send failure: ${describe(error)}`)
      return false
    }
  }

  const failPending = (error: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
      pending.delete(id)
    }
  }

  const failSocketPending = (socket: Bun.ServerWebSocket<SocketData>, error: Error) => {
    for (const [id, entry] of pending) {
      if (entry.socket !== socket) {
        continue
      }
      clearTimeout(entry.timer)
      entry.reject(error)
      pending.delete(id)
    }
  }

  const closeUnauthenticated = (socket: Bun.ServerWebSocket<SocketData>, reason: string) => {
    record(`rejected: ${reason}`)
    send(socket, { t: "auth-fail", reason })
    closeSocket(socket, 1008, reason)
  }

  const acceptSocket = (socket: Bun.ServerWebSocket<SocketData>) => {
    clearAuthTimer(socket)
    const previous = authedSocket
    socket.data.authed = true
    socket.data.pairingPending = false
    authedSocket = socket
    if (previous && previous !== socket) {
      extension = undefined
      failSocketPending(previous, new Error("browser bridge: extension connection replaced"))
      closeSocket(previous, 1001, "replaced by a new connection")
    }
    notifyReady()
  }

  const issueToken = async (socket: Bun.ServerWebSocket<SocketData>): Promise<string> => {
    const nextToken = randomBytes(32).toString("hex")
    await options.onToken?.(nextToken)
    token = nextToken
    pairGeneration += 1
    if (socket.data.closed) {
      throw new Error("browser bridge: extension socket closed before pairing completed")
    }
    acceptSocket(socket)
    send(socket, { t: "pair-ok", token: nextToken, diskVersion: resolveDiskVersion() })
    record("extension paired")
    return nextToken
  }

  const handlePair = async (socket: Bun.ServerWebSocket<SocketData>, code: string) => {
    const active = pairing
    if (!active || now() > active.expiresAt || !sameSecret(code.trim(), active.code)) {
      closeUnauthenticated(socket, "invalid or expired pairing code")
      return
    }
    pairing = undefined
    try {
      await issueToken(socket)
    } catch (error) {
      record(`pairing persistence failed: ${describe(error)}`)
      closeSocket(socket, 1011, "pairing failed")
    }
  }

  const handlePairRequest = (socket: Bun.ServerWebSocket<SocketData>) => {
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

  const handleAuth = (socket: Bun.ServerWebSocket<SocketData>, candidate: string) => {
    if (!token || !sameSecret(candidate, token)) {
      closeUnauthenticated(socket, "invalid token")
      return
    }
    acceptSocket(socket)
    send(socket, { t: "auth-ok", diskVersion: resolveDiskVersion() })
    record("extension authenticated")
  }

  const handleMessage = (socket: Bun.ServerWebSocket<SocketData>, raw: string | Buffer) => {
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

    if (!socket.data.authed) {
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

    if (socket !== authedSocket) {
      return
    }

    switch (message.t) {
      case "hello":
        extension = {
          ...(typeof message.version === "string" ? { version: message.version } : {}),
          ...(typeof message.versionName === "string" ? { versionName: message.versionName } : {}),
          ...(typeof message.browser === "string" ? { browser: message.browser } : {}),
          ...(Array.isArray(message.capabilities)
            ? { capabilities: message.capabilities.filter((item) => typeof item === "string") }
            : {}),
        }
        notifyReady()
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
      case "res": {
        const id = String(message.id)
        const entry = pending.get(id)
        if (!entry) {
          return
        }
        pending.delete(id)
        clearTimeout(entry.timer)
        if (message.ok) {
          entry.resolve(message.result)
          return
        }
        const failure =
          typeof message.error === "string" ? message.error : "browser bridge: extension error"
        entry.reject(
          new Error(
            STALE_FAILURE.test(failure)
              ? `${failure}; the loaded extension build looks stale, reload Tabsmith Browser Bridge at chrome://extensions`
              : failure,
          ),
        )
        return
      }
      default:
        return
    }
  }

  const handlePairPage = (request: Request, url: URL): Promise<Response> =>
    handlePairApproval(request, url, { approvals, now, sameSecret, send, issueToken })

  const issuePairing = (): PairingCode => {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
    pairing = { code, expiresAt: now() + PAIRING_TTL_MS }
    return pairing
  }

  const sendOnce = <T>(
    socket: Bun.ServerWebSocket<SocketData>,
    method: string,
    params: unknown,
    timeoutMs: number | undefined,
  ): Promise<T> => {
    const capability = requiredCapability(method, params)
    if (capability && !extension?.capabilities?.includes(capability)) {
      return Promise.reject(staleExtensionError(capability, extension))
    }
    const id = `r${++sequence}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`browser bridge: ${method} timed out`))
      }, timeoutMs ?? requestTimeoutMs)
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, socket })
      if (!send(socket, { t: "req", id, method, params })) {
        pending.delete(id)
        clearTimeout(timer)
        reject(new SocketDroppedError("browser bridge: extension disconnected"))
      }
    })
  }

  const disconnectedMessage = () =>
    token
      ? "browser bridge: extension not connected: check Chrome is open and click Reconnect in Tabsmith Browser Bridge"
      : "browser bridge: extension not connected (not paired): run tabsmith pair or click Connect in Tabsmith Browser Bridge"

  const dispatch = async <T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> => {
    const safe = SAFE_RETRY_METHODS.has(method)
    const capability = requiredCapability(method, params)
    if (!authedSocket || (capability && extension === undefined)) {
      if (!token) {
        throw new Error(disconnectedMessage())
      }
      await waitForReconnect(capability)
      if (!authedSocket) {
        throw new Error(disconnectedMessage())
      }
    }
    try {
      return await sendOnce<T>(authedSocket, method, params, timeoutMs)
    } catch (error) {
      if (!(error instanceof SocketDroppedError)) {
        throw error
      }
      if (!safe) {
        throw new Error(
          `browser bridge: extension disconnected during ${method}; the action may or may not have happened, check page state before retrying`,
        )
      }
      const reconnected = await waitForReconnect(capability)
      if (!reconnected || !authedSocket) {
        throw new Error(
          "browser bridge: extension disconnected: check Chrome is open and click Reconnect in Tabsmith Browser Bridge",
        )
      }
      return sendOnce<T>(authedSocket, method, params, timeoutMs)
    }
  }

  const handleControl = (request: Request): Promise<Response> =>
    handleControlRequest(request, {
      controlToken: options.controlToken,
      sameSecret,
      getStatus: () => ({
        port: server?.port ?? options.port,
        connected: authedSocket !== undefined,
        paired: token !== undefined,
        pairGeneration,
        ...(extension === undefined ? {} : { extension }),
        events: events.slice(-6),
      }),
      issuePairing,
      dispatch,
    })

  return {
    get port() {
      return server?.port ?? options.port
    },
    get connected() {
      return authedSocket !== undefined
    },
    get paired() {
      return token !== undefined
    },
    get pairGeneration() {
      return pairGeneration
    },
    get extension() {
      return extension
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
            if (origin !== options.extensionOrigin) {
              return new Response("forbidden", { status: 403 })
            }
            if (
              srv.upgrade(request, {
                data: { authed: false, closed: false, pairingPending: false, lastSeen: now() },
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
              if (socket !== authedSocket) {
                return
              }
              authedSocket = undefined
              extension = undefined
              failPending(new SocketDroppedError("browser bridge: extension disconnected"))
            },
          },
        })
      } catch (error) {
        throw new Error(
          `browser bridge: cannot listen on 127.0.0.1:${options.port} (${describe(error)})`,
        )
      }
      heartbeat = setInterval(() => {
        const socket = authedSocket
        if (!socket) {
          return
        }
        if (now() - socket.data.lastSeen > staleMs) {
          closeSocket(socket, 1001, "stale")
          return
        }
        send(socket, { t: "ping" })
      }, heartbeatMs)
      heartbeat.unref?.()
      log(`listening on 127.0.0.1:${server.port}`)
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
      failPending(new Error("browser bridge: stopped"))
      const socket = authedSocket
      authedSocket = undefined
      extension = undefined
      notifyReady()
      readyListeners.clear()
      if (socket) {
        closeSocket(socket, 1001, "bridge stopped")
      }
      const running = server
      server = undefined
      if (running) {
        await running.stop(true)
      }
    },

    pair: issuePairing,
    request: dispatch,
  }
}
