import { clearDialogState, hasPendingDialog, onDialogClosed, onDialogOpening } from "./dialogs.js"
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

export const attached = new Set()

const ATTACHED_AT_KEY = "tabsmithAttachedAt"
const inflightByTab = new Map()
const activeOpsByTab = new Map()
const idleTimersByTab = new Map()
const pendingDetachByTab = new Map()
const pendingAttachByTab = new Map()
const scriptCache = new Map()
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

async function recordAttachedTimestamp(tabId) {
  if (!chrome.storage?.session) {
    return
  }
  try {
    const stored = await chrome.storage.session.get(ATTACHED_AT_KEY)
    const map =
      stored[ATTACHED_AT_KEY] && typeof stored[ATTACHED_AT_KEY] === "object"
        ? { ...stored[ATTACHED_AT_KEY] }
        : {}
    map[String(tabId)] = Date.now()
    await chrome.storage.session.set({ [ATTACHED_AT_KEY]: map })
  } catch {
    return
  }
}

async function removeAttachedTimestamp(tabId) {
  if (!chrome.storage?.session) {
    return
  }
  try {
    const stored = await chrome.storage.session.get(ATTACHED_AT_KEY)
    const map =
      stored[ATTACHED_AT_KEY] && typeof stored[ATTACHED_AT_KEY] === "object"
        ? { ...stored[ATTACHED_AT_KEY] }
        : null
    if (!map || !(String(tabId) in map)) {
      return
    }
    delete map[String(tabId)]
    await chrome.storage.session.set({ [ATTACHED_AT_KEY]: map })
  } catch {
    return
  }
}

async function ownAttachedTabIds() {
  const ids = new Set(attached)
  if (typeof chrome.debugger?.getTargets === "function") {
    try {
      const targets = await chrome.debugger.getTargets()
      for (const target of targets) {
        if (
          typeof target.tabId === "number" &&
          target.attached &&
          target.extensionId === chrome.runtime.id
        ) {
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
  clearDialogState(tabId, true)
  const task = (async () => {
    if (tracked || force) {
      await chrome.debugger
        .sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => false)
      await chrome.debugger.detach({ tabId }).catch(() => undefined)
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
  let timestamps = {}
  if (chrome.storage?.session) {
    try {
      const stored = await chrome.storage.session.get(ATTACHED_AT_KEY)
      if (stored[ATTACHED_AT_KEY] && typeof stored[ATTACHED_AT_KEY] === "object") {
        timestamps = stored[ATTACHED_AT_KEY]
      }
    } catch {
      timestamps = {}
    }
  }
  const now = Date.now()
  for (const tabId of ids) {
    if ((activeOpsByTab.get(tabId) ?? 0) > 0 || hasPendingDialog(tabId)) {
      continue
    }
    const lastSeen = Number(timestamps[String(tabId)] ?? 0)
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
}

export function endTabWork(tabId) {
  const next = Math.max(0, (activeOpsByTab.get(tabId) ?? 1) - 1)
  if (next === 0) {
    activeOpsByTab.delete(tabId)
    if (attached.has(tabId)) {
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

export async function cdp(tabId, method, params = {}) {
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
  await cdp(tabId, "Page.enable", {}).catch(() => false)
  await cdp(tabId, "Runtime.enable", {}).catch(() => false)
  await cdp(tabId, "Network.enable", {}).catch(() => false)
  await cdp(tabId, "Log.enable", {}).catch(() => false)
  await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => false)
  attached.add(tabId)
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

export async function injectedScript(name) {
  const cached = scriptCache.get(name)
  if (cached !== undefined) {
    return cached
  }
  const response = await fetch(chrome.runtime.getURL(`injected/${name}.js`))
  if (!response.ok) {
    throw new Error(`injected script ${name} failed (${response.status})`)
  }
  const text = (await response.text()).replace(/^\s*;+/, "")
  scriptCache.set(name, text)
  return text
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
    inflightByTab.get(tabId)?.delete(params.requestId)
    return
  }
  if (method === "Network.loadingFailed") {
    recordNetworkFailed(tabId, params)
    inflightByTab.get(tabId)?.delete(params.requestId)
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
  }
})

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") {
    clearIdleTimer(source.tabId)
    attached.delete(source.tabId)
    inflightByTab.delete(source.tabId)
    clearDialogState(source.tabId, true)
    void removeAttachedTimestamp(source.tabId)
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  clearIdleTimer(tabId)
  attached.delete(tabId)
  inflightByTab.delete(tabId)
  activeOpsByTab.delete(tabId)
  clearDialogState(tabId, false)
  clearTelemetry(tabId)
  void removeAttachedTimestamp(tabId)
})
