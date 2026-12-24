import {
  type BrowserRecord,
  type BrowserStatus,
  type ExtensionInfo,
  parseExtensionInfo,
  requiredCapability,
  SAFE_RETRY_METHODS,
  STALE_FAILURE,
  staleExtensionError,
} from "./bridge-protocol.ts"

export type SocketData = {
  browser?: BrowserConnection
  installId?: string
  label?: string
  closed: boolean
  pairingPending: boolean
  lastSeen: number
  authTimer?: ReturnType<typeof setTimeout> | undefined
}

export type BridgeSocket = Bun.ServerWebSocket<SocketData>

type Message = Readonly<Record<string, unknown>>

type Pending = {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

type ReconnectWaiter = {
  readonly check: () => void
  readonly fail: (error: Error) => void
}

export type BrowserConnection = {
  record: BrowserRecord
  readonly name: string
  readonly connected: boolean
  readonly extension: ExtensionInfo | undefined
  readonly status: BrowserStatus
  holds(socket: BridgeSocket): boolean
  attach(socket: BridgeSocket): void
  detach(socket: BridgeSocket): void
  receiveHello(message: Message): void
  receiveResponse(message: Message): void
  beat(): void
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  end(error: Error): BridgeSocket | undefined
}

export type ConnectionOptions = {
  readonly requestTimeoutMs: number
  readonly reconnectWaitMs: number
  readonly staleMs: number
  readonly now: () => number
  readonly send: (socket: BridgeSocket, payload: unknown) => boolean
  readonly closeSocket: (socket: BridgeSocket, code: number, reason: string) => void
}

class SocketDroppedError extends Error {}

export const createBrowserConnection = (
  initial: BrowserRecord,
  options: ConnectionOptions,
): BrowserConnection => {
  const { requestTimeoutMs, reconnectWaitMs, staleMs, now, send, closeSocket } = options
  const pending = new Map<string, Pending>()
  const waiters = new Set<ReconnectWaiter>()

  let record = initial
  let socket: BridgeSocket | undefined
  let extension: ExtensionInfo | undefined
  let sequence = 0

  const droppedError = () =>
    new SocketDroppedError(`browser bridge: extension disconnected (${record.name})`)

  const notConnectedError = () =>
    new Error(
      `browser bridge: extension not connected (${record.name}): check the browser is open and click Reconnect in Tabsmith Browser Bridge`,
    )

  const failPending = (error: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
      pending.delete(id)
    }
  }

  const isReady = (capability: string | undefined): boolean => {
    if (!socket) {
      return false
    }
    if (!capability) {
      return true
    }
    return Boolean(extension?.capabilities?.includes(capability))
  }

  const notifyReady = () => {
    for (const waiter of [...waiters]) {
      waiter.check()
    }
  }

  const waitForReconnect = (capability: string | undefined): Promise<boolean> => {
    if (isReady(capability)) {
      return Promise.resolve(true)
    }
    if (reconnectWaitMs <= 0) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer)
        waiters.delete(waiter)
      }
      const waiter: ReconnectWaiter = {
        check: () => {
          if (isReady(capability)) {
            finish()
            resolve(true)
          }
        },
        fail: (error) => {
          finish()
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        finish()
        resolve(isReady(capability))
      }, reconnectWaitMs)
      waiters.add(waiter)
    })
  }

  const sendOnce = <T>(
    target: BridgeSocket,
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
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      if (!send(target, { t: "req", id, method, params })) {
        pending.delete(id)
        clearTimeout(timer)
        reject(droppedError())
      }
    })
  }

  return {
    get record() {
      return record
    },
    set record(next) {
      record = next
    },
    get name() {
      return record.name
    },
    get connected() {
      return socket !== undefined
    },
    get extension() {
      return extension
    },
    get status() {
      return {
        name: record.name,
        connected: socket !== undefined,
        pairedAt: record.pairedAt,
        ...(extension === undefined ? {} : { extension }),
      }
    },

    holds: (candidate) => candidate === socket,

    attach(next) {
      const previous = socket
      socket = next
      if (previous && previous !== next) {
        extension = undefined
        failPending(new Error(`browser bridge: extension connection replaced (${record.name})`))
        closeSocket(previous, 1001, "replaced by a new connection")
      }
      notifyReady()
    },

    detach(candidate) {
      if (candidate !== socket) {
        return
      }
      socket = undefined
      extension = undefined
      failPending(droppedError())
    },

    receiveHello(message) {
      extension = parseExtensionInfo(message)
      notifyReady()
    },

    receiveResponse(message) {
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
    },

    beat() {
      if (!socket) {
        return
      }
      if (now() - socket.data.lastSeen > staleMs) {
        closeSocket(socket, 1001, "stale")
        return
      }
      send(socket, { t: "ping" })
    },

    async request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      const capability = requiredCapability(method, params)
      if (!socket || (capability && extension === undefined)) {
        await waitForReconnect(capability)
        if (!socket) {
          throw notConnectedError()
        }
      }
      try {
        return await sendOnce<T>(socket, method, params, timeoutMs)
      } catch (error) {
        if (!(error instanceof SocketDroppedError)) {
          throw error
        }
        if (!SAFE_RETRY_METHODS.has(method)) {
          throw new Error(
            `browser bridge: extension disconnected (${record.name}) during ${method}; the action may or may not have happened, check page state before retrying`,
          )
        }
        const reconnected = await waitForReconnect(capability)
        if (!reconnected || !socket) {
          throw new Error(
            `browser bridge: extension disconnected (${record.name}): check the browser is open and click Reconnect in Tabsmith Browser Bridge`,
          )
        }
        return sendOnce<T>(socket, method, params, timeoutMs)
      }
    },

    end(error) {
      const last = socket
      socket = undefined
      extension = undefined
      failPending(error)
      for (const waiter of [...waiters]) {
        waiter.fail(error)
      }
      return last
    },
  }
}
