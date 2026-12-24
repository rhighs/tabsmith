import { delay } from "./cdp.js"
import { browserLabel, readInstallId } from "./identity.js"

const DEFAULT_PORT = 47389

const UNPAIR_TIMEOUT_MS = 2_000

const REPLACED_REASON =
  "this browser connected a second time; click Take over to use this connection"

const VALID_PAUSE_REASONS = new Set(["user", "replaced", "auth-fail"])

const normalizePauseReason = (reason) => (VALID_PAUSE_REASONS.has(reason) ? reason : null)

const normalizeError = (error) => (typeof error === "string" && error.length > 0 ? error : null)

const normalizeDiskVersion = (version) =>
  typeof version === "string" && version.length > 0 ? version : null

const normalizeBrowserName = (name) => (typeof name === "string" && name.length > 0 ? name : null)

const CAPABILITIES = [
  "tabs.list",
  "tabs.open",
  "tabs.close",
  "tabs.group",
  "tabs.activate",
  "session.close",
  "page.snapshot",
  "page.pointer",
  "page.pointer.selector",
  "page.scroll",
  "page.key",
  "page.upload",
  "page.batch",
  "page.fill",
  "page.text",
  "page.eval",
  "page.viewport",
  "page.navigate",
  "page.screenshot",
  "page.copy",
  "page.dialog",
  "page.console",
  "page.network",
  "page.networkBody",
  "extension.reload",
]

const socketUrl = (port) => `ws://127.0.0.1:${port}/ws`

function removeFromDaemon(port, auth) {
  return new Promise((resolve) => {
    const ws = new WebSocket(socketUrl(port))
    let reached = false
    const finish = (removed) => {
      clearTimeout(timer)
      ws.onclose = null
      ws.close()
      resolve({ reached, removed })
    }
    const timer = setTimeout(() => finish(false), UNPAIR_TIMEOUT_MS)
    ws.onopen = () => {
      reached = true
      ws.send(JSON.stringify(auth))
    }
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.t === "auth-ok") {
        ws.send(JSON.stringify({ t: "unpair" }))
      }
      if (message.t === "auth-fail") {
        finish(true)
      }
    }
    ws.onclose = (event) => finish(event.code === 1000 && event.reason === "unpaired")
  })
}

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
    browserName: null,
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
      "browserName",
      "paused",
      "pauseReason",
      "lastError",
    ])
    const port =
      typeof stored.port === "number" && stored.port > 0 && stored.port < 65536
        ? stored.port
        : DEFAULT_PORT
    const token = typeof stored.token === "string" && stored.token.length > 0 ? stored.token : null
    const browserName = normalizeBrowserName(stored.browserName)
    const pauseReason = normalizePauseReason(stored.pauseReason)
    const lastError = normalizeError(stored.lastError)
    return { port, token, browserName, paused: stored.paused === true, pauseReason, lastError }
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
    const stored = await settings()
    if (epoch !== stateEpoch) {
      return
    }
    const { port, token, browserName, pauseReason, lastError } = stored
    if (paused || stored.paused) {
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
          browserName,
          paired: Boolean(token),
          paused: true,
          connected: false,
          phase: "replaced",
          error: lastError ?? status.error ?? REPLACED_REASON,
        })
        return
      }
      publish({
        bridgePort: port,
        browserName,
        paired: Boolean(token),
        paused: true,
        connected: false,
        phase: token ? "paused" : "unpaired",
        error: null,
      })
      return
    }
    const installId = await readInstallId()
    if (epoch !== stateEpoch) {
      return
    }
    publish({
      bridgePort: port,
      browserName,
      phase: "connecting",
      paused: false,
      error: null,
      paired: Boolean(token),
    })

    let ws
    try {
      ws = new WebSocket(socketUrl(port))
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
        send({ t: "pair", code, installId, label: browserLabel() })
        return
      }
      if (pendingPairRequest) {
        pendingPairRequest = false
        send({ t: "pair-request", installId, label: browserLabel() })
        return
      }
      if (token) {
        send({ t: "auth", token, installId })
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
        case "auth-ok": {
          const name = normalizeBrowserName(message.browser)
          publish({
            browserName: name,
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
          await trackStorageWrite(chrome.storage.local.set({ browserName: name }))
          return
        }
        case "pair-ok": {
          stateEpoch += 1
          const pairEpoch = stateEpoch
          const name = normalizeBrowserName(message.browser)
          paused = false
          await trackStorageWrite(
            chrome.storage.local.set({
              token: message.token,
              browserName: name,
              paused: false,
              pauseReason: null,
              lastError: null,
            }),
          )
          if (socket !== ws || stateEpoch !== pairEpoch) {
            return
          }
          publish({
            browserName: name,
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
              chrome.storage.local.remove(["token", "browserName"]),
            ]),
          )
          clearReconnectTimer()
          publish({
            phase: "error",
            browserName: null,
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
        void setPaused(true, "replaced", REPLACED_REASON)
        clearReconnectTimer()
        publish({
          connected: false,
          connectedAt: null,
          paused: true,
          daemonReachable: true,
          phase: "replaced",
          error: REPLACED_REASON,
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
    const installId = await readInstallId()
    await setPaused(false)
    pendingPairRequest = false
    if (socket && socket.readyState === WebSocket.OPEN) {
      pendingPairCode = null
      send({ t: "pair", code: trimmed, installId, label: browserLabel() })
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
    const installId = await readInstallId()
    await setPaused(false)
    pendingPairCode = null
    if (socket && socket.readyState === WebSocket.OPEN) {
      pendingPairRequest = false
      send({ t: "pair-request", installId, label: browserLabel() })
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

  async function unpair() {
    await setPaused(true, "user")
    closeCurrentSocket()
    const { port, token } = await settings()
    const { reached, removed } = await removeFromDaemon(port, {
      t: "auth",
      token,
      installId: await readInstallId(),
    })
    await trackStorageWrite(chrome.storage.local.remove(["token", "browserName"]))
    publish({
      browserName: null,
      paired: false,
      connected: false,
      paused: true,
      daemonReachable: reached,
      connectedAt: null,
      diskVersion: null,
      phase: "unpaired",
      error: null,
    })
    return removed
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
    unpair,
  }
}
