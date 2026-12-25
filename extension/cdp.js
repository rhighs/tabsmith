import { followScreen, forgetCursor, markWorking, removeCursor } from "./cursor.js"
import { clearDialogState, hasPendingDialog, onDialogClosed, onDialogOpening } from "./dialogs.js"
import { injectedScript } from "./injected-script.js"
import { forgetPainting, stopPainting } from "./painting.js"
import {
  clearTelemetry,
  recordConsoleApi,
  recordException,
  recordLogEntry,
  recordNetworkFailed,
  recordNetworkFinished,
  recordNetworkRequest,
  recordNetworkResponse,
} from "./telemetry.js"
import { forgetWorld, trackWorld, watchWorld } from "./world.js"

export { injectedScript } from "./injected-script.js"

export const attached = new Set()

const ATTACHED_AT_PREFIX = "tabsmithAttachedAt:"
const inflightByTab = new Map()
const actedAtByTab = new Map()
const networkDoneAtByTab = new Map()
const activeOpsByTab = new Map()
const idleTimersByTab = new Map()
const pendingDetachByTab = new Map()
const pendingAttachByTab = new Map()
const MAX_REQUEST_AGE_MS = 5_000
let idleDetachMs = 60_000
let clipboardTail = Promise.resolve()

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function enhanceDebuggerError(tabId, error) {
  const message = error instanceof Error ? error.message : String(error)
  if (
    message.includes("chrome-extension://") ||
    message.includes("Detached while handling command") ||
    message.includes("Another debugger is already attached")
  ) {
    return new Error(
      `debugger conflict on tab ${tabId} (${message}); close DevTools or disable autofill extensions such as 1Password on this site`,
    )
  }
  return error instanceof Error ? error : new Error(message)
}

const attachedAtKey = (tabId) => `${ATTACHED_AT_PREFIX}${tabId}`

async function recordAttachedTimestamp(tabId) {
  await chrome.storage?.session?.set({ [attachedAtKey(tabId)]: Date.now() }).catch(() => undefined)
}

async function removeAttachedTimestamp(tabId) {
  await chrome.storage?.session?.remove(attachedAtKey(tabId)).catch(() => undefined)
}

async function attachedTimestamps() {
  const stored = await chrome.storage?.session?.get(null).catch(() => undefined)
  return new Map(
    Object.entries(stored ?? {})
      .filter(([key]) => key.startsWith(ATTACHED_AT_PREFIX))
      .map(([key, at]) => [Number(key.slice(ATTACHED_AT_PREFIX.length)), at]),
  )
}

async function ownAttachedTabIds() {
  const ids = new Set(attached)
  if (typeof chrome.debugger?.getTargets === "function") {
    try {
      const [targets, timestamps] = await Promise.all([
        chrome.debugger.getTargets(),
        attachedTimestamps(),
      ])
      for (const target of targets) {
        if (target.attached && timestamps.has(target.tabId)) {
          ids.add(target.tabId)
        }
      }
    } catch {
      return ids
    }
  }
  return ids
}

export function setIdleDetachMs(ms) {
  if (typeof ms === "number" && Number.isFinite(ms) && ms >= 50) {
    idleDetachMs = Math.round(ms)
    for (const tabId of attached) {
      scheduleIdleDetach(tabId)
    }
  }
}

export function getIdleDetachMs() {
  return idleDetachMs
}

function clearIdleTimer(tabId) {
  const timer = idleTimersByTab.get(tabId)
  if (timer) {
    clearTimeout(timer)
    idleTimersByTab.delete(tabId)
  }
}

export async function detachTab(tabId, force = false) {
  clearIdleTimer(tabId)
  if (!force && (activeOpsByTab.get(tabId) ?? 0) > 0) {
    return
  }
  const existing = pendingDetachByTab.get(tabId)
  if (existing) {
    return existing
  }
  const tracked = attached.has(tabId)
  attached.delete(tabId)
  inflightByTab.delete(tabId)
  const dialogOpen = hasPendingDialog(tabId)
  clearDialogState(tabId, true)
  const task = (async () => {
    if (tracked || force) {
      if (!dialogOpen) {
        await removeCursor(tabId)
      }
      await chrome.debugger
        .sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => false)
      await chrome.debugger.detach({ tabId }).catch(() => undefined)
      forgetPainting(tabId)
      forgetWorld(tabId)
    }
    await removeAttachedTimestamp(tabId)
  })().finally(() => {
    pendingDetachByTab.delete(tabId)
  })
  pendingDetachByTab.set(tabId, task)
  return task
}

export async function detachAllTabs() {
  const ids = [...(await ownAttachedTabIds())]
  await Promise.all(ids.map((id) => detachTab(id, true)))
  return ids.length
}

export async function sweepIdleAttachments() {
  const ids = await ownAttachedTabIds()
  if (ids.size === 0) {
    return
  }
  const timestamps = await attachedTimestamps()
  const now = Date.now()
  for (const tabId of ids) {
    if ((activeOpsByTab.get(tabId) ?? 0) > 0 || hasPendingDialog(tabId)) {
      continue
    }
    const lastSeen = timestamps.get(tabId) ?? 0
    if (lastSeen === 0 || now - lastSeen >= idleDetachMs) {
      await detachTab(tabId, true)
    }
  }
}

function scheduleIdleDetach(tabId) {
  clearIdleTimer(tabId)
  if (!attached.has(tabId)) {
    return
  }
  if ((activeOpsByTab.get(tabId) ?? 0) > 0) {
    return
  }
  if (hasPendingDialog(tabId)) {
    return
  }
  const timer = setTimeout(() => {
    idleTimersByTab.delete(tabId)
    if ((activeOpsByTab.get(tabId) ?? 0) === 0) {
      void detachTab(tabId)
    }
  }, idleDetachMs)
  idleTimersByTab.set(tabId, timer)
}

export function beginTabWork(tabId) {
  clearIdleTimer(tabId)
  activeOpsByTab.set(tabId, (activeOpsByTab.get(tabId) ?? 0) + 1)
  if (attached.has(tabId)) {
    markWorking(tabId)
  }
}

export function endTabWork(tabId) {
  const next = Math.max(0, (activeOpsByTab.get(tabId) ?? 1) - 1)
  if (next === 0) {
    activeOpsByTab.delete(tabId)
    stopPainting(tabId)
    if (attached.has(tabId)) {
      markWorking(tabId)
      void recordAttachedTimestamp(tabId)
      scheduleIdleDetach(tabId)
    }
  } else {
    activeOpsByTab.set(tabId, next)
  }
}

export function withClipboardLock(fn) {
  const run = clipboardTail.then(fn, fn)
  clipboardTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function tabInflight(tabId) {
  let map = inflightByTab.get(tabId)
  if (!map) {
    map = new Map()
    inflightByTab.set(tabId, map)
  }
  return map
}

function finishRequest(tabId, requestId) {
  if (inflightByTab.get(tabId)?.delete(requestId)) {
    networkDoneAtByTab.set(tabId, Date.now())
  }
}

function forgetTab(tabId) {
  clearIdleTimer(tabId)
  attached.delete(tabId)
  inflightByTab.delete(tabId)
  actedAtByTab.delete(tabId)
  networkDoneAtByTab.delete(tabId)
  forgetPainting(tabId)
  forgetWorld(tabId)
  forgetCursor(tabId)
}

export function clearInflight(tabId) {
  inflightByTab.delete(tabId)
}

export function inflightCount(tabId) {
  const map = inflightByTab.get(tabId)
  if (!map || map.size === 0) {
    return 0
  }
  const cutoff = Date.now() - MAX_REQUEST_AGE_MS
  for (const [id, started] of map) {
    if (started < cutoff) {
      map.delete(id)
    }
  }
  return map.size
}

export const markAction = (tabId) => {
  actedAtByTab.set(tabId, Date.now())
}

export const lastChange = (tabId) => ({
  actedAt: actedAtByTab.get(tabId),
  networkDoneAt: networkDoneAtByTab.get(tabId) ?? 0,
})

export async function cdp(tabId, method, params = {}) {
  if (method.startsWith("Input.")) {
    markAction(tabId)
  }
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params)
  } catch (error) {
    throw enhanceDebuggerError(tabId, error)
  }
}

async function performAttach(tabId) {
  clearIdleTimer(tabId)
  const detaching = pendingDetachByTab.get(tabId)
  if (detaching) {
    await detaching
  }
  if (attached.has(tabId)) {
    return
  }
  let alreadyAttached = false
  try {
    await chrome.debugger.attach({ tabId }, "1.3")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!message.includes("Another debugger is already attached")) {
      throw enhanceDebuggerError(tabId, error)
    }
    alreadyAttached = true
  }
  if (alreadyAttached) {
    const ownIds = await ownAttachedTabIds()
    if (!ownIds.has(tabId)) {
      try {
        await chrome.debugger.sendCommand({ tabId }, "Runtime.enable", {})
      } catch {
        throw new Error(
          `another debugger (such as DevTools or a password manager extension) is attached to tab ${tabId}; close DevTools or disable autofill on this site`,
        )
      }
    }
  }
  const quiet = await injectedScript("quiet")
  await Promise.allSettled([
    cdp(tabId, "Page.enable"),
    watchWorld(tabId, `(${quiet})()`),
    cdp(tabId, "Runtime.enable"),
    cdp(tabId, "Network.enable"),
    cdp(tabId, "Log.enable"),
    cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }),
  ])
  attached.add(tabId)
  markWorking(tabId)
  void recordAttachedTimestamp(tabId)
  if ((activeOpsByTab.get(tabId) ?? 0) === 0) {
    scheduleIdleDetach(tabId)
  }
}

export async function ensureAttached(tabId) {
  if (attached.has(tabId) && !pendingDetachByTab.has(tabId)) {
    clearIdleTimer(tabId)
    return
  }
  const existing = pendingAttachByTab.get(tabId)
  if (existing) {
    return existing
  }
  const task = performAttach(tabId).finally(() => {
    pendingAttachByTab.delete(tabId)
  })
  pendingAttachByTab.set(tabId, task)
  return task
}

export async function evaluate(tabId, expression, awaitPromise = false) {
  const result = await cdp(tabId, "Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
  })
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails
    throw new Error(detail.exception?.description ?? detail.text ?? "page evaluation failed")
  }
  return result.result?.value
}

export async function setViewport(tabId, params = {}) {
  await ensureAttached(tabId)
  if (params.reset === true) {
    await cdp(tabId, "Emulation.clearDeviceMetricsOverride", {}).catch(() => false)
    await cdp(tabId, "Emulation.setEmulatedMedia", { features: [] }).catch(() => false)
    return { tabId, reset: true }
  }
  if (typeof params.width === "number" && typeof params.height === "number") {
    await cdp(tabId, "Emulation.setDeviceMetricsOverride", {
      width: Math.max(200, Math.round(params.width)),
      height: Math.max(200, Math.round(params.height)),
      deviceScaleFactor: typeof params.dpr === "number" && params.dpr > 0 ? params.dpr : 0,
      mobile: params.mobile === true,
    })
  }
  if (typeof params.colorScheme === "string") {
    const scheme = params.colorScheme.trim().toLowerCase()
    const features =
      scheme === "dark" || scheme === "light"
        ? [{ name: "prefers-color-scheme", value: scheme }]
        : []
    await cdp(tabId, "Emulation.setEmulatedMedia", { features })
  }
  const metrics = await evaluate(
    tabId,
    `({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 })`,
  ).catch(() => ({}))
  return { tabId, ...metrics }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId
  if (typeof tabId !== "number") {
    return
  }
  trackWorld(tabId, method, params)
  if (method === "Runtime.consoleAPICalled") {
    recordConsoleApi(tabId, params)
    return
  }
  if (method === "Runtime.exceptionThrown") {
    recordException(tabId, params)
    return
  }
  if (method === "Log.entryAdded") {
    recordLogEntry(tabId, params)
    return
  }
  if (method === "Network.requestWillBeSent") {
    recordNetworkRequest(tabId, params)
    const type = params?.type
    if (type === "Fetch" || type === "XHR") {
      tabInflight(tabId).set(params.requestId, Date.now())
    }
    return
  }
  if (method === "Network.responseReceived") {
    recordNetworkResponse(tabId, params)
    if (params?.response?.mimeType === "text/event-stream") {
      inflightByTab.get(tabId)?.delete(params.requestId)
    }
    return
  }
  if (method === "Network.loadingFinished") {
    recordNetworkFinished(tabId, params)
    finishRequest(tabId, params.requestId)
    return
  }
  if (method === "Network.loadingFailed") {
    recordNetworkFailed(tabId, params)
    finishRequest(tabId, params.requestId)
    return
  }
  if (method === "Page.javascriptDialogOpening") {
    onDialogOpening(tabId, params, cdp)
    return
  }
  if (method === "Page.javascriptDialogClosed") {
    onDialogClosed(tabId)
    scheduleIdleDetach(tabId)
    return
  }
  if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
    inflightByTab.delete(tabId)
    actedAtByTab.delete(tabId)
  }
})

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") {
    forgetTab(source.tabId)
    clearDialogState(source.tabId, true)
    void removeAttachedTimestamp(source.tabId)
  }
})

const followScreenInAll = () => {
  for (const tabId of attached) {
    followScreen(tabId)
  }
}

chrome.tabs.onActivated.addListener(followScreenInAll)
chrome.windows.onFocusChanged.addListener(followScreenInAll)

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTab(tabId)
  activeOpsByTab.delete(tabId)
  clearDialogState(tabId, false)
  clearTelemetry(tabId)
  void removeAttachedTimestamp(tabId)
})
