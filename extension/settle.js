import { delay, evaluate, inflightCount } from "./cdp.js"
import { assertNoPendingDialog, hasPendingDialog, raceWithPendingDialog } from "./dialogs.js"

const DEFAULT_LOAD_TIMEOUT_MS = 8_000
const DEFAULT_WAIT_TIMEOUT_MS = 8_000
const DEFAULT_QUIET_MS = 120
const DEFAULT_SETTLE_MAX_MS = 2_000
const POLL_STEP_MS = 50

export function waitForNextCompleteHandle(tabId, timeoutMs = DEFAULT_LOAD_TIMEOUT_MS) {
  let cancel = () => undefined
  const promise = new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      chrome.debugger.onEvent.removeListener(onDebuggerEvent)
      resolve(value)
    }
    cancel = () => finish(false)
    const timer = setTimeout(() => finish(false), timeoutMs)
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") {
        finish(true)
      }
    }
    const onRemoved = (id) => {
      if (id === tabId) {
        finish(false)
      }
    }
    const onDebuggerEvent = (source, method) => {
      if (source.tabId === tabId && method === "Page.navigatedWithinDocument") {
        finish(true)
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    chrome.debugger.onEvent.addListener(onDebuggerEvent)
  })
  return { promise, cancel }
}

export function waitForNextComplete(tabId, timeoutMs = DEFAULT_LOAD_TIMEOUT_MS) {
  return waitForNextCompleteHandle(tabId, timeoutMs).promise
}

export async function waitForLoad(tabId, timeoutMs = DEFAULT_LOAD_TIMEOUT_MS) {
  if (hasPendingDialog(tabId)) {
    return true
  }
  const waiter = waitForNextCompleteHandle(tabId, timeoutMs)
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab || tab.status === "complete") {
      waiter.cancel()
      return Boolean(tab)
    }
    const outcome = await raceWithPendingDialog(tabId, waiter.promise)
    return outcome.interrupted ? false : Boolean(outcome.value)
  } finally {
    waiter.cancel()
  }
}

export function isSameDocumentNavigation(currentUrl, nextUrl) {
  try {
    const before = new URL(currentUrl)
    const after = new URL(nextUrl)
    return (
      before.origin === after.origin &&
      before.pathname === after.pathname &&
      before.search === after.search
    )
  } catch {
    return false
  }
}

async function waitForDomQuiet(tabId, quietMs, capMs) {
  const expression = `new Promise((resolve) => {
    const quietMs = ${Math.max(20, Math.round(quietMs))}
    const capMs = ${Math.max(40, Math.round(capMs))}
    const root = document.documentElement || document
    let settled = false
    let observer
    let quietTimer
    let capTimer
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (quietTimer) clearTimeout(quietTimer)
      if (capTimer) clearTimeout(capTimer)
      if (observer) observer.disconnect()
      resolve(ok)
    }
    const schedule = () => {
      if (quietTimer) clearTimeout(quietTimer)
      quietTimer = setTimeout(() => finish(true), quietMs)
    }
    capTimer = setTimeout(() => finish(false), capMs)
    if (root && typeof MutationObserver === "function") {
      observer = new MutationObserver((records) => {
        for (const rec of records) {
          const node = rec.target && rec.target.nodeType === 1 ? rec.target : rec.target?.parentElement
          if (node && typeof node.closest === "function" && node.closest("[data-tabsmith-annotate]")) continue
          if ([...rec.addedNodes, ...rec.removedNodes].every((n) => n.localName === "tabsmith-cursor")) continue
          schedule()
          return
        }
      })
      observer.observe(root, { childList: true, subtree: true })
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", schedule, { once: true })
    } else {
      schedule()
    }
  })`
  return evaluate(tabId, expression, true)
}

export async function settlePage(tabId, options = {}) {
  const quietMs = options.quietMs ?? DEFAULT_QUIET_MS
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_SETTLE_MAX_MS
  const deadline = Date.now() + maxWaitMs

  while (Date.now() < deadline) {
    if (hasPendingDialog(tabId)) {
      return false
    }
    while (inflightCount(tabId) > 0 && Date.now() < deadline) {
      if (hasPendingDialog(tabId)) {
        return false
      }
      await delay(POLL_STEP_MS)
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0 || hasPendingDialog(tabId)) {
      return false
    }
    let raceTimer
    try {
      const capPromise = new Promise((resolve) => {
        raceTimer = setTimeout(() => resolve(false), remaining + 80)
      })
      const quietRun = waitForDomQuiet(tabId, quietMs, remaining)
      const outcome = await raceWithPendingDialog(tabId, Promise.race([quietRun, capPromise]))
      if (outcome.interrupted) {
        return false
      }
      if (inflightCount(tabId) === 0) {
        return Boolean(outcome.value)
      }
    } catch {
      const stillLeft = deadline - Date.now()
      if (stillLeft <= 0 || hasPendingDialog(tabId)) {
        return false
      }
      await delay(Math.min(100, stillLeft))
    } finally {
      if (raceTimer) {
        clearTimeout(raceTimer)
      }
    }
  }
  return false
}

export function normalizeWaitFor(raw) {
  if (raw === undefined || raw === null) {
    return null
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) {
      return null
    }
    return { any: trimmed, state: "visible", timeoutMs: DEFAULT_WAIT_TIMEOUT_MS }
  }
  if (typeof raw !== "object") {
    return null
  }
  const selector =
    typeof raw.selector === "string" && raw.selector.trim() ? raw.selector.trim() : undefined
  const text = typeof raw.text === "string" && raw.text.length > 0 ? raw.text : undefined
  const url = typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : undefined
  if (!selector && !text && !url) {
    return null
  }
  const rawState = typeof raw.state === "string" ? raw.state.trim().toLowerCase() : ""
  const state =
    rawState === "attached" ||
    rawState === "visible" ||
    rawState === "hidden" ||
    rawState === "detached"
      ? rawState
      : "attached"
  const timeoutMs =
    typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.min(Math.round(raw.timeoutMs), 120_000)
      : DEFAULT_WAIT_TIMEOUT_MS
  return { selector, text, url, state, timeoutMs }
}

export function urlMatchesPattern(actual, pattern) {
  if (pattern.startsWith("re:")) {
    const body = pattern.slice(3)
    try {
      return new RegExp(body).test(actual)
    } catch {
      return actual.includes(pattern)
    }
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")
    return new RegExp(escaped).test(actual)
  }
  return actual.includes(pattern)
}

function describeWaitFor(spec) {
  const parts = []
  if (spec.selector) {
    parts.push(`selector ${JSON.stringify(spec.selector)} (${spec.state})`)
  }
  if (spec.text) {
    parts.push(`text ${JSON.stringify(spec.text)} (${spec.state})`)
  }
  if (spec.url) {
    parts.push(`url matching ${JSON.stringify(spec.url)}`)
  }
  if (spec.any) {
    parts.push(`selector or text ${JSON.stringify(spec.any)}`)
  }
  return parts.join(" and ")
}

async function checkDomCondition(tabId, spec) {
  const expression = `(() => {
    const selector = ${JSON.stringify(spec.selector ?? null)}
    const text = ${JSON.stringify(spec.text ?? null)}
    const any = ${JSON.stringify(spec.any ?? null)}
    const state = ${JSON.stringify(spec.state ?? "attached")}
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false
      const win = el.ownerDocument?.defaultView || window
      const st = win.getComputedStyle(el)
      if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const queryDeep = (root, sel) => {
      try {
        const hit = root.querySelector(sel)
        if (hit) return hit
      } catch {
        throw new Error("invalid waitFor selector: " + sel)
      }
      const nodes = root.querySelectorAll ? root.querySelectorAll("*") : []
      for (const node of nodes) {
        if (node.shadowRoot) {
          const hit = queryDeep(node.shadowRoot, sel)
          if (hit) return hit
        }
        if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
          try {
            if (node.contentDocument) {
              const hit = queryDeep(node.contentDocument, sel)
              if (hit) return hit
            }
          } catch {
            void 0
          }
        }
      }
      return null
    }
    const collectText = (root, chunks) => {
      if (root.body) {
        chunks.push(String(root.body.innerText || ""))
      } else if (root.textContent) {
        chunks.push(String(root.textContent || ""))
      }
      const nodes = root.querySelectorAll ? root.querySelectorAll("*") : []
      for (const node of nodes) {
        if (node.shadowRoot) collectText(node.shadowRoot, chunks)
        if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
          try {
            if (node.contentDocument) collectText(node.contentDocument, chunks)
          } catch {
            void 0
          }
        }
      }
    }
    if (selector) {
      const hit = queryDeep(document, selector)
      if (state === "detached") {
        if (hit) return false
      } else if (state === "hidden") {
        if (hit && isVisible(hit)) return false
      } else if (state === "visible") {
        if (!hit || !isVisible(hit)) return false
      } else {
        if (!hit) return false
      }
    }
    if (text) {
      const chunks = []
      collectText(document, chunks)
      const present = chunks.join("\\n").includes(text)
      if (state === "hidden" || state === "detached") {
        if (present) return false
      } else if (!present) {
        return false
      }
    }
    if (any) {
      let bySelector = null
      try {
        bySelector = queryDeep(document, any)
      } catch {
        bySelector = null
      }
      if (bySelector && isVisible(bySelector)) return true
      const chunks = []
      collectText(document, chunks)
      return chunks.join("\\n").includes(any)
    }
    return true
  })()`
  return Boolean(await evaluate(tabId, expression))
}

export async function waitForCondition(tabId, rawWaitFor) {
  const spec = normalizeWaitFor(rawWaitFor)
  if (!spec) {
    return null
  }
  const started = Date.now()
  const deadline = started + spec.timeoutMs
  let lastUrl = ""

  while (Date.now() < deadline) {
    assertNoPendingDialog(tabId)
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    lastUrl = tab?.url ?? lastUrl
    const urlOk = spec.url ? urlMatchesPattern(lastUrl, spec.url) : true
    if (urlOk) {
      if (!spec.selector && !spec.text && !spec.any) {
        return { matched: true, elapsedMs: Date.now() - started }
      }
      try {
        const outcome = await raceWithPendingDialog(tabId, checkDomCondition(tabId, spec))
        if (outcome.interrupted) {
          assertNoPendingDialog(tabId)
        }
        if (outcome.value) {
          return { matched: true, elapsedMs: Date.now() - started }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (
          message.includes("invalid waitFor selector:") ||
          (message.includes("JavaScript") && message.includes("dialog is open"))
        ) {
          throw error
        }
      }
    }
    await delay(Math.min(80, Math.max(10, deadline - Date.now())))
  }

  throw new Error(
    `waitFor timed out after ${spec.timeoutMs}ms waiting for ${describeWaitFor(spec)} (current url: ${lastUrl || "unknown"})`,
  )
}
