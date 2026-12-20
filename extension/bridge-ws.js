import { delay } from "./cdp.js"

const DEFAULT_PORT = 47389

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

export function createBridgeClient(handleRequest) {
  let socket = null
  let pendingPairCode = null
  let reconnectDelay = 150
  let reconnectTimer = null
  let connecting = false
  let paused = false
  let status = {
    phase: "idle",
    paired: false,
    connected: false,
    error: null,
    bridgePort: DEFAULT_PORT,
  }

  async function settings() {
    const stored = await chrome.storage.local.get(["port", "token", "paused"])
    const port =
      typeof stored.port === "number" && stored.port > 0 && stored.port < 65536
        ? stored.port
        : DEFAULT_PORT
    const token = typeof stored.token === "string" && stored.token.length > 0 ? stored.token : null
    return { port, token, paused: stored.paused === true }
  }

  async function setPaused(next) {
    paused = next
    await chrome.storage.local.set({ paused: next })
  }

  function publish(patch) {
    status = { ...status, ...patch }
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
    try {
      socket?.close()
    } catch {
      socket = null
    }
    socket = null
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
    const { port, token, paused: storedPaused } = await settings()
    if (paused || storedPaused) {
      paused = true
      publish({ bridgePort: port, paired: Boolean(token), connected: false })
      return
    }
    publish({ bridgePort: port, phase: "connecting", error: null, paired: Boolean(token) })

    let ws
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    } catch (error) {
      publish({ phase: "error", connected: false, error: String(error) })
      return
    }
    socket = ws

    let opened = false
    ws.onopen = () => {
      opened = true
      clearReconnectTimer()
      reconnectDelay = 150
      publish({ connected: true, phase: token ? "connected" : "unpaired", error: null })
      if (pendingPairCode) {
        const code = pendingPairCode
        pendingPairCode = null
        send({ t: "pair", code })
        return
      }
      if (token) {
        send({ t: "auth", token })
      }
    }

    ws.onmessage = async (event) => {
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
          publish({ paired: true, phase: "connected", error: null })
          hello()
          return
        case "pair-ok":
          paused = false
          await chrome.storage.local.set({ token: message.token, paused: false })
          publish({ paired: true, phase: "connected", error: null })
          hello()
          return
        case "pair-url":
          publish({ phase: "pairing", error: null })
          await chrome.tabs.create({ url: message.url })
          return
        case "pair-denied":
          publish({ phase: "unpaired", paired: false, error: "pairing denied" })
          return
        case "auth-fail":
          void setPaused(true)
          clearReconnectTimer()
          publish({
            phase: "error",
            connected: false,
            paired: false,
            error: message.reason ?? "authentication failed",
          })
          return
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
        publish({ connected: false, phase: "disconnected" })
        return
      }
      if (event.code === 1001 && event.reason === "replaced by a new connection") {
        void setPaused(true)
        clearReconnectTimer()
        publish({
          connected: false,
          phase: "replaced",
          error: "replaced by another browser profile; click Reconnect to take over",
        })
        return
      }
      if (event.code === 1000 && event.reason === "idle") {
        publish({ connected: false, phase: "unpaired" })
        return
      }
      publish({ connected: false, phase: status.paired ? "reconnecting" : "unpaired" })
      scheduleReconnect(opened ? 50 : undefined)
    }

    ws.onerror = () => {
      if (socket !== ws) {
        return
      }
      publish({ error: "bridge unreachable; is tabsmith running?" })
    }
  }

  async function connect() {
    if (paused || connecting) {
      return
    }
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    connecting = true
    try {
      await openSocket()
    } finally {
      connecting = false
    }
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
    if (socket && socket.readyState === WebSocket.OPEN) {
      send({ t: "pair", code: trimmed })
      return
    }
    pendingPairCode = trimmed
    await connect()
    try {
      await waitForOpen()
    } catch (error) {
      pendingPairCode = null
      throw error
    }
  }

  async function requestApproval() {
    await setPaused(false)
    await connect()
    await waitForOpen()
    send({ t: "pair-request" })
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
