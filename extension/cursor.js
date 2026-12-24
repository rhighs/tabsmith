import { hasPendingDialog } from "./dialogs.js"
import { injectedScript } from "./injected-script.js"

const WAIT_MS = 250
const IDLE_MS = 20_000
const queueByTab = new Map()
const lastByTab = new Map()
const workedAt = new Map()
const offScreen = new Set()

const send = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params)

const fadeIn = (tabId) => (workedAt.get(tabId) ?? 0) + IDLE_MS - Date.now()

async function isOnScreen(tabId) {
  const { active, windowId } = await chrome.tabs.get(tabId)
  return active && (await chrome.windows.get(windowId)).state !== "minimized"
}

async function draw(tabId, state) {
  const script = await injectedScript("cursor")
  const { frameTree } = await send(tabId, "Page.getFrameTree")
  const { executionContextId } = await send(tabId, "Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "tabsmith",
  })
  await send(tabId, "Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${script})(${JSON.stringify(state)})`,
  })
}

function enqueue(tabId, task) {
  const run = (queueByTab.get(tabId) ?? Promise.resolve())
    .then(() => (hasPendingDialog(tabId) ? undefined : task()))
    .catch(() => undefined)
  queueByTab.set(tabId, run)
  return run
}

function capped(promise) {
  let timer
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, WAIT_MS)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

async function clearOffScreen(tabId) {
  if (!offScreen.has(tabId) && !(await isOnScreen(tabId))) {
    await draw(tabId, { op: "remove" })
    offScreen.add(tabId)
  }
}

async function drawOnScreen(tabId, state) {
  if (await isOnScreen(tabId)) {
    await draw(tabId, { ...state, fadeIn: fadeIn(tabId) })
    offScreen.delete(tabId)
    return
  }
  await clearOffScreen(tabId)
}

function drawLast(tabId) {
  const last = lastByTab.get(tabId)
  return drawOnScreen(tabId, { path: last ? [last.point] : [], label: last?.label })
}

export function pointAt(tabId, path, { click = false, sessionId } = {}) {
  const points = path.map(({ x, y }) => ({ x, y }))
  workedAt.set(tabId, Date.now())
  void enqueue(tabId, () => {
    lastByTab.set(tabId, { point: points.at(-1), label: sessionId })
    return drawOnScreen(tabId, { path: points, click, label: sessionId })
  })
}

export function markWorking(tabId) {
  workedAt.set(tabId, Date.now())
  void enqueue(tabId, () => drawLast(tabId))
}

export function followScreen(tabId) {
  const cleared = hasPendingDialog(tabId) ? undefined : clearOffScreen(tabId).catch(() => undefined)
  void enqueue(tabId, async () => {
    await cleared
    if (fadeIn(tabId) > 0 && (await isOnScreen(tabId)) === offScreen.has(tabId)) {
      await drawLast(tabId)
    }
  })
}

export async function withoutCursor(tabId, fn) {
  await capped(enqueue(tabId, () => draw(tabId, { op: "hide" })))
  try {
    return await fn()
  } finally {
    void enqueue(tabId, () => draw(tabId, { op: "show" }))
  }
}

export function removeCursor(tabId) {
  return capped(
    enqueue(tabId, () => {
      lastByTab.delete(tabId)
      return draw(tabId, { op: "remove" })
    }),
  )
}

export function forgetCursor(tabId) {
  workedAt.delete(tabId)
  lastByTab.delete(tabId)
  offScreen.delete(tabId)
  queueByTab.delete(tabId)
}
