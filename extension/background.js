import {
  copyElementValue,
  extractTarget,
  keyAction,
  pointerAction,
  uploadAction,
} from "./actions.js"
import { runBatch, runFill } from "./batch.js"
import {
  attached,
  cdp,
  clearInflight,
  delay,
  detachAllTabs,
  ensureAttached,
  getIdleDetachMs,
  setIdleDetachMs,
} from "./cdp.js"
import { scrollAction } from "./controls.js"
import {
  assertNoPendingDialog,
  currentDialogOutcome,
  hasPendingDialog,
  raceWithPendingDialog,
  runDialogAction,
  withDialogPolicy,
} from "./dialogs.js"
import { captureScreenshot, captureSnapshot, captureText, observeTab } from "./observe.js"
import {
  isSameDocumentNavigation,
  settlePage,
  waitForCondition,
  waitForLoad,
  waitForNextComplete,
} from "./settle.js"
import {
  closeAllAgentTabs,
  closeSessionTabs,
  closeTabs,
  ensureGroup,
  getOwnershipSets,
  openTabs,
  resolveTab,
  withTabLock,
} from "./tabs.js"
import { readConsole, readNetwork } from "./telemetry.js"

const DEFAULT_PORT = 47389
const RECONNECT_ALARM = "tabsmith-browser-reconnect"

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

function setPaused(next) {
  paused = next
  void chrome.storage.local.set({ paused: next })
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
    capabilities: ["page.text", "page.navigate", "page.pointer.selector", "page.screenshot"],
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

async function connect() {
  if (paused) {
    return
  }
  if (connecting) {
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
        setPaused(true)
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
      setPaused(true)
      clearReconnectTimer()
      publish({
        connected: false,
        phase: "replaced",
        error: "replaced by another browser profile — click Reconnect to take over",
      })
      return
    }
    publish({ connected: false, phase: status.paired ? "reconnecting" : "unpaired" })
    scheduleReconnect(opened ? 50 : undefined)
  }

  ws.onerror = () => {
    if (socket !== ws) {
      return
    }
    publish({ error: "bridge unreachable — is tabsmith running?" })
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

async function pair(code) {
  const trimmed = String(code ?? "").trim()
  if (!trimmed) {
    throw new Error("pairing code is required")
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    send({ t: "pair", code: trimmed })
    return
  }
  pendingPairCode = trimmed
  await connect()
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

async function requestApproval() {
  await connect()
  await waitForOpen()
  send({ t: "pair-request" })
}

async function navigateTab(tab, params) {
  const navAction =
    typeof params?.action === "string" && params.action.trim().length > 0
      ? params.action.trim().toLowerCase()
      : null
  const raw = String(params?.url ?? "").trim()
  if (!navAction && !raw) {
    throw new Error("navigate needs a url or action (back, forward, reload)")
  }
  if (navAction && navAction !== "back" && navAction !== "forward" && navAction !== "reload") {
    throw new Error(`invalid navigate action: ${navAction} (use back, forward, or reload)`)
  }
  const url = raw ? (/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`) : ""
  return withDialogPolicy(tab.id, params?.dialog, params?.dialogPrompt, async () => {
    await ensureAttached(tab.id).catch(() => false)
    assertNoPendingDialog(tab.id)
    clearInflight(tab.id)
    let waitComplete = null
    if (navAction === "back") {
      waitComplete = waitForNextComplete(tab.id)
      await chrome.tabs.goBack(tab.id)
    } else if (navAction === "forward") {
      waitComplete = waitForNextComplete(tab.id)
      await chrome.tabs.goForward(tab.id)
    } else if (navAction === "reload") {
      waitComplete = waitForNextComplete(tab.id)
      await chrome.tabs.reload(tab.id)
    } else {
      const sameDoc = isSameDocumentNavigation(tab.url ?? "", url)
      waitComplete =
        sameDoc || (tab.url === url && url === "about:blank") ? null : waitForNextComplete(tab.id)
      await chrome.tabs.update(tab.id, { url })
    }
    const loadedOutcome = waitComplete
      ? await raceWithPendingDialog(tab.id, waitComplete)
      : { interrupted: false, value: true }
    if (loadedOutcome.interrupted || hasPendingDialog(tab.id)) {
      const dialog = currentDialogOutcome(tab.id)
      const updated = await chrome.tabs.get(tab.id).catch(() => tab)
      return {
        tabId: tab.id,
        url: updated.url ?? url,
        ...(navAction ? { action: navAction } : {}),
        loaded: false,
        settled: false,
        ...(dialog ? { dialog } : {}),
      }
    }
    const loaded = Boolean(loadedOutcome.value)
    await ensureAttached(tab.id)
    const settled = await settlePage(tab.id, { maxWaitMs: 2500 })
    if (params?.waitFor && !hasPendingDialog(tab.id)) {
      await waitForCondition(tab.id, params.waitFor)
    }
    const dialog = currentDialogOutcome(tab.id)
    const observation = dialog?.pending
      ? undefined
      : await observeTab(tab.id, params?.observe, { settle: false })
    const updated = await chrome.tabs.get(tab.id).catch(() => tab)
    return {
      tabId: tab.id,
      url: updated.url ?? url,
      ...(navAction ? { action: navAction } : {}),
      loaded,
      settled,
      ...(dialog ? { dialog } : {}),
      ...(observation ? { observation } : {}),
    }
  })
}

async function snapshotOne(tabId, params) {
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)
  if (params?.settle !== false) {
    await settlePage(tabId, { maxWaitMs: 1500 })
  }
  if (params?.waitFor) {
    await waitForCondition(tabId, params.waitFor)
  }
  return captureSnapshot(tabId, params ?? {})
}

async function textOne(tabId, params) {
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)
  if (params?.settle !== false) {
    await settlePage(tabId, { maxWaitMs: 1500 })
  }
  if (params?.waitFor) {
    await waitForCondition(tabId, params.waitFor)
  }
  return captureText(tabId, { selector: params?.selector, maxChars: params?.maxChars })
}

async function screenshotOne(tabId, params) {
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)
  if (params?.settle !== false) {
    await settlePage(tabId, { maxWaitMs: 1500 })
  }
  if (params?.waitFor) {
    await waitForCondition(tabId, params.waitFor)
  }
  return captureScreenshot(tabId, { annotate: params?.annotate === true })
}

async function consoleOne(tabId, params) {
  await ensureAttached(tabId)
  return readConsole(tabId, params ?? {})
}

async function networkOne(tabId, params) {
  await ensureAttached(tabId)
  return readNetwork(tabId, params ?? {})
}

async function runAcrossTabs(tabIds, runner) {
  const results = await Promise.all(
    tabIds.map(async (rawId) => {
      const tabId = Number(rawId)
      try {
        const tab = await resolveTab(tabId)
        const payload = await withTabLock(tab.id, () => runner(tab.id))
        return { tabId: tab.id, ok: true, ...payload }
      } catch (error) {
        return {
          tabId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }),
  )
  return { results }
}

async function withResolvedTab(params, fn) {
  const tab = await resolveTab(params?.tabId, params?.sessionId)
  return withTabLock(tab.id, () => fn(tab))
}

async function handleRequest(method, params) {
  switch (method) {
    case "status":
      if (typeof params?.idleDetachMs === "number") {
        setIdleDetachMs(params.idleDetachMs)
      }
      return {
        version: chrome.runtime.getManifest().version,
        versionName:
          chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version,
        browser: navigator.userAgent,
        port: status.bridgePort,
        attached: [...attached],
        idleDetachMs: getIdleDetachMs(),
      }
    case "tabs.list": {
      const [tabs, ownership] = await Promise.all([
        chrome.tabs.query({}),
        getOwnershipSets(params?.sessionId),
      ])
      return tabs.map((tab) => ({
        id: tab.id,
        windowId: tab.windowId,
        active: tab.active,
        pinned: tab.pinned,
        groupId: tab.groupId,
        title: tab.title,
        url: tab.url,
        agent: typeof tab.id === "number" && ownership.agent.has(tab.id),
        owned: typeof tab.id === "number" && ownership.owned.has(tab.id),
      }))
    }
    case "tabs.open":
      return openTabs(params)
    case "tabs.close":
      return closeTabs(params)
    case "session.close":
      return closeSessionTabs(params?.sessionId)
    case "tabs.group": {
      const tab = await resolveTab(params?.tabId, params?.sessionId)
      const groupId = await ensureGroup(tab.windowId, tab.id)
      return { tabId: tab.id, groupId }
    }
    case "page.snapshot":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params.tabIds, (tabId) => snapshotOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => snapshotOne(tab.id, params))
    case "page.pointer":
      return withResolvedTab(params, (tab) => pointerAction(tab, params))
    case "page.scroll":
      return withResolvedTab(params, (tab) => scrollAction(tab, params, extractTarget(params)))
    case "page.key":
      return withResolvedTab(params, (tab) => keyAction(tab, params))
    case "page.upload":
      return withResolvedTab(params, (tab) => uploadAction(tab, params))
    case "page.batch":
      return withResolvedTab(params, (tab) => runBatch(tab, params, navigateTab))
    case "page.fill":
      return withResolvedTab(params, (tab) => runFill(tab, params, navigateTab))
    case "page.text":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params.tabIds, (tabId) => textOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => textOne(tab.id, params))
    case "page.navigate":
      return withResolvedTab(params, (tab) => navigateTab(tab, params))
    case "page.copy":
      return withResolvedTab(params, (tab) => copyElementValue(tab, params))
    case "page.dialog":
      return withResolvedTab(params, (tab) =>
        runDialogAction(tab, params, {
          cdp,
          delay,
          ensureAttached,
          waitForLoad,
          waitForCondition,
          observeTab,
        }),
      )
    case "page.console":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params.tabIds, (tabId) => consoleOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => consoleOne(tab.id, params))
    case "page.network":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params.tabIds, (tabId) => networkOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => networkOne(tab.id, params))
    case "page.screenshot":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params.tabIds, (tabId) => screenshotOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => screenshotOne(tab.id, params))
    case "extension.reload":
      setTimeout(() => chrome.runtime.reload(), 50)
      return { reloading: true }
    default:
      throw new Error(`unknown method: ${method}`)
  }
}

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void connect()
  }
})
chrome.runtime.onStartup.addListener(() => void connect())
chrome.runtime.onInstalled.addListener(() => void connect())

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false
  }
  switch (message.type) {
    case "status":
      if (!socket) {
        void connect()
      }
      sendResponse(status)
      return false
    case "pair":
      setPaused(false)
      pair(message.code)
        .then(() => sendResponse({ ok: true, status }))
        .catch((error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      return true
    case "pair-request":
      setPaused(false)
      requestApproval()
        .then(() => sendResponse({ ok: true, status }))
        .catch((error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      return true
    case "reconnect":
      setPaused(false)
      closeCurrentSocket()
      void connect()
      sendResponse({ ok: true })
      return false
    case "disconnect":
      setPaused(true)
      closeCurrentSocket()
      detachAllTabs().then((detached) => {
        publish({ connected: false, phase: "disconnected", error: null })
        sendResponse({ ok: true, detached })
      })
      return true
    case "close-agent-tabs":
      closeAllAgentTabs().then((closed) => {
        sendResponse({ ok: true, closed: closed.length })
      })
      return true
    case "forget":
      setPaused(true)
      closeCurrentSocket()
      Promise.all([detachAllTabs(), chrome.storage.local.remove("token")]).then(() => {
        publish({ paired: false, connected: false, phase: "unpaired" })
        sendResponse({ ok: true })
      })
      return true
    default:
      return false
  }
})

void connect()
