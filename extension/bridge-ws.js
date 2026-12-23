import { delay } from "./cdp.js"

const DEFAULT_PORT = 47389

const VALID_PAUSE_REASONS = new Set(["user", "replaced", "auth-fail"])

const normalizePauseReason = (reason) => (VALID_PAUSE_REASONS.has(reason) ? reason : null)

const normalizeError = (error) => (typeof error === "string" && error.length > 0 ? error : null)

const normalizeDiskVersion = (version) =>
  typeof version === "string" && version.length > 0 ? version : null

const CAPABILITIES = [
  "page.text",
  "page.navigate",
  "page.pointer.selector",
  "page.screenshot",
  "page.eval",
  "page.viewport",
  "page.networkBody",
  "tabs.activate",
]

export function createBridgeClient(handleRequest, options = {}) {
  const onStatusChange =
    typeof options.onStatusChange === "function" ? options.onStatusChange : null
  let socket = null
  let pendingPairCode = null
  let pendingPairRequest = false
  let reconnectDelay = 150
  let reconnectTimer = null
  let connectPromise = null
  let stateEpoch = 0
  let storageSync = Promise.resolve()
  let paused = false
  let status = {
    phase: "idle",
    paired: false,
    connected: false,
    paused: false,
    daemonReachable: null,
    connectedAt: null,
    diskVersion: null,
    error: null,
    bridgePort: DEFAULT_PORT,
  }

  function trackStorageWrite(promise) {
    const next = storageSync.then(() => promise).catch(() => undefined)
    storageSync = next
    return promise
  }

  async function settings() {
    const stored = await chrome.storage.local.get([
      "port",
      "token",
      "paused",
      "pauseReason",
      "lastError",
    ])
    const port =
      typeof stored.port === "number" && stored.port > 0 && stored.port < 65536
        ? stored.port
        : DEFAULT_PORT
    const token = typeof stored.token === "string" && stored.token.length > 0 ? stored.token : null
    const pauseReason = normalizePauseReason(stored.pauseReason)
    const lastError = normalizeError(stored.lastError)
    return { port, token, paused: stored.paused === true, pauseReason, lastError }
  }

  async function setPaused(next, reason = "user", error = null) {
    stateEpoch += 1
    paused = next
    connectPromise = null
    if (next) {
      clearReconnectTimer()
      await trackStorageWrite(
        chrome.storage.local.set({
          paused: true,
          pauseReason: normalizePauseReason(reason) ?? "user",
          lastError: normalizeError(error),
        }),
      )
      return
    }
    await trackStorageWrite(
      chrome.storage.local.set({
        paused: false,
        pauseReason: null,
        lastError: null,
      }),
    )
  }

  function publish(patch) {
    status = { ...status, ...patch }
    if (onStatusChange) {
      onStatusChange(status)
    }
  }

  function send(payload) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload))
      return true
    }
    return false
  }

  function hello() {
    const manifest = chrome.runtime.getManifest()
    send({
      t: "hello",
      version: manifest.version,
      versionName: manifest.version_name ?? manifest.version,
      browser: navigator.userAgent,
      capabilities: CAPABILITIES,
    })
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function closeCurrentSocket() {
    clearReconnectTimer()
    pendingPairCode = null
    pendingPairRequest = false
    const current = socket
    socket = null
    try {
      current?.close()
    } catch {
      return
    }
  }

  function scheduleReconnect(overrideMs) {
    clearReconnectTimer()
    const wait = typeof overrideMs === "number" ? overrideMs : reconnectDelay
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connect()
    }, wait)
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
  }

  async function openSocket() {
    const epoch = stateEpoch
    await storageSync
    if (epoch !== stateEpoch) {
      return
    }
    const { port, token, paused: storedPaused, pauseReason, lastError } = await settings()
    if (epoch !== stateEpoch) {
      return
    }
    if (paused || storedPaused) {
      paused = true
      if (pauseReason === "auth-fail" || status.phase === "error") {
        publish({
          bridgePort: port,
          paired: false,
          paused: true,
          connected: false,
          phase: "error",
          error: lastError ?? status.error ?? "authentication failed",
        })
        return
      }
      if (pauseReason === "replaced" || status.phase === "replaced") {
        publish({
          bridgePort: port,
          paired: Boolean(token),
          paused: true,
          connected: false,
          phase: "replaced",
          error:
            lastError ??
            status.error ??
            "replaced by another browser profile; click Take over to reconnect",
        })
        return
      }
      publish({
        bridgePort: port,
        paired: Boolean(token),
        paused: true,
        connected: false,
        phase: token ? "paused" : "unpaired",
        error: null,
      })
      return
    }
    publish({
      bridgePort: port,
      phase: "connecting",
      paused: false,
      error: null,
      paired: Boolean(token),
    })

    let ws
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    } catch (error) {
      publish({ phase: "error", connected: false, daemonReachable: false, error: String(error) })
      return
    }
    socket = ws

    let opened = false
    ws.onopen = () => {
      if (socket !== ws) {
        return
      }
      opened = true
      clearReconnectTimer()
      reconnectDelay = 150
      publish({
        connected: false,
        daemonReachable: true,
        phase:
          pendingPairCode || pendingPairRequest ? "pairing" : token ? "connecting" : "unpaired",
        error: null,
      })
      if (pendingPairCode) {
        const code = pendingPairCode
        pendingPairCode = null
        send({ t: "pair", code })
        return
      }
      if (pendingPairRequest) {
        pendingPairRequest = false
        send({ t: "pair-request" })
        return
      }
      if (token) {
        send({ t: "auth", token })
      }
    }

    ws.onmessage = async (event) => {
      if (socket !== ws) {
        return
      }
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      switch (message.t) {
        case "ping":
          send({ t: "pong" })
          return
        case "pong":
          return
        case "auth-ok":
          publish({
            paired: true,
            connected: true,
            paused: false,
            daemonReachable: true,
            connectedAt: Date.now(),
            phase: "connected",
            diskVersion: normalizeDiskVersion(message.diskVersion),
            error: null,
          })
          hello()
          return
        case "pair-ok": {
          stateEpoch += 1
          const pairEpoch = stateEpoch
          paused = false
          await trackStorageWrite(
            chrome.storage.local.set({
              token: message.token,
              paused: false,
              pauseReason: null,
              lastError: null,
            }),
          )
          if (socket !== ws || stateEpoch !== pairEpoch) {
            return
          }
          publish({
            paired: true,
            connected: true,
            paused: false,
            daemonReachable: true,
            connectedAt: Date.now(),
            phase: "connected",
            diskVersion: normalizeDiskVersion(message.diskVersion),
            error: null,
          })
          hello()
          return
        }
        case "pair-url":
          publish({ phase: "pairing", daemonReachable: true, error: null })
          await chrome.tabs.create({ url: message.url })
          return
        case "pair-denied":
          publish({ phase: "unpaired", paired: false, connected: false, error: "pairing denied" })
          return
        case "auth-fail": {
          stateEpoch += 1
          const reason = normalizeError(message.reason) ?? "authentication failed"
          const persist = trackStorageWrite(
            Promise.all([
              setPaused(true, "auth-fail", reason),
              chrome.storage.local.remove("token"),
            ]),
          )
          clearReconnectTimer()
          publish({
            phase: "error",
            connected: false,
            paired: false,
            paused: true,
            daemonReachable: true,
            connectedAt: null,
            diskVersion: null,
            error: reason,
          })
          await persist
          return
        }
        case "req": {
          try {
            const result = await handleRequest(message.method, message.params)
            send({ t: "res", id: message.id, ok: true, result })
          } catch (error) {
            send({
              t: "res",
              id: message.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }
        default:
          return
      }
    }

    ws.onclose = (event) => {
      if (socket !== ws) {
        return
      }
      socket = null
      if (paused) {
        const preserved = status.phase === "replaced" || status.phase === "error"
        publish({
          connected: false,
          connectedAt: null,
          paused: true,
          phase: preserved ? status.phase : status.paired ? "paused" : "unpaired",
        })
        return
      }
      if (event.code === 1001 && event.reason === "replaced by a new connection") {
        const reason = "replaced by another browser profile; click Take over to reconnect"
        void setPaused(true, "replaced", reason)
        clearReconnectTimer()
        publish({
          connected: false,
          connectedAt: null,
          paused: true,
          daemonReachable: true,
          phase: "replaced",
          error: reason,
        })
        return
      }
      if (event.code === 1000 && event.reason === "idle") {
        publish({ connected: false, connectedAt: null, phase: "unpaired" })
        return
      }
      publish({
        connected: false,
        connectedAt: null,
        phase: status.paired ? "reconnecting" : "unpaired",
      })
      scheduleReconnect(opened ? 50 : undefined)
    }

    ws.onerror = () => {
      if (socket !== ws) {
        return
      }
      publish({ daemonReachable: false, error: "bridge unreachable; is tabsmith running?" })
    }
  }

  function connect() {
    if (connectPromise) {
      return connectPromise
    }
    if (paused) {
      return Promise.resolve()
    }
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      return Promise.resolve()
    }
    const run = openSocket().finally(() => {
      if (connectPromise === run) {
        connectPromise = null
      }
    })
    connectPromise = run
    return run
  }

  async function waitForOpen(timeoutMs = 5_000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (socket && socket.readyState === WebSocket.OPEN) {
        return
      }
      await delay(100)
    }
    throw new Error("bridge did not open")
  }

  async function pair(code) {
    const trimmed = String(code ?? "").trim()
    if (!trimmed) {
      throw new Error("pairing code is required")
    }
    await setPaused(false)
    pendingPairRequest = false
    if (socket && socket.readyState === WebSocket.OPEN) {
      pendingPairCode = null
      send({ t: "pair", code: trimmed })
      return
    }
    pendingPairCode = trimmed
    try {
      await connect()
      await waitForOpen()
    } catch (error) {
      pendingPairCode = null
      throw error
    }
  }

  async function requestApproval() {
    await setPaused(false)
    pendingPairCode = null
    if (socket && socket.readyState === WebSocket.OPEN) {
      pendingPairRequest = false
      send({ t: "pair-request" })
      return
    }
    pendingPairRequest = true
    try {
      await connect()
      await waitForOpen()
    } catch (error) {
      pendingPairRequest = false
      throw error
    }
  }

  return {
    getStatus: () => status,
    hasSocket: () => socket !== null,
    connect,
    setPaused,
    publish,
    closeCurrentSocket,
    pair,
    requestApproval,
  }
}
