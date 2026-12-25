import { delay, evaluate, inflightCount, injectedScript, lastChange } from "./cdp.js"
import { assertNoPendingDialog, hasPendingDialog, raceWithPendingDialog } from "./dialogs.js"
import { evaluateInWorld, mainFrameOf } from "./world.js"

const DEFAULT_LOAD_TIMEOUT_MS = 8_000
const DEFAULT_WAIT_TIMEOUT_MS = 8_000
const DEFAULT_SETTLE_MAX_MS = 2_000
const QUIET_MS = 120
const REACTED_QUIET_MS = 50
const POLL_STEP_MS = 10
const LEAVE_TIMEOUT_MS = 500
const NEXT_FRAME = `new Promise((done) => {
  requestAnimationFrame(() => setTimeout(done))
  setTimeout(done, 100)
})`
const AFTER_HANDLERS = "undefined"
const AFTER_QUEUED_TIMERS = "new Promise((done) => setTimeout(() => setTimeout(done)))"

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

const within = (promise, ms) => {
  let timer
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, false)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

async function waitForQuiet(tabId, giveUpAt) {
  const { actedAt, networkDoneAt } = lastChange(tabId)
  const ask = {
    quietMs: QUIET_MS,
    reactedMs: actedAt === undefined ? QUIET_MS : REACTED_QUIET_MS,
    actedAt: Math.max(actedAt ?? 0, networkDoneAt),
    giveUpAt,
  }
  const quiet = await injectedScript("quiet")
  return evaluateInWorld(tabId, `(${quiet})(${JSON.stringify(ask)})`, true)
}

export async function settlePage(tabId, { maxWaitMs = DEFAULT_SETTLE_MAX_MS } = {}) {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline && !hasPendingDialog(tabId)) {
    if (inflightCount(tabId) > 0) {
      await delay(POLL_STEP_MS)
      continue
    }
    try {
      const outcome = await raceWithPendingDialog(
        tabId,
        within(waitForQuiet(tabId, deadline), deadline - Date.now() + 80),
      )
      if (outcome.interrupted) {
        return false
      }
      if (inflightCount(tabId) === 0) {
        return Boolean(outcome.value)
      }
    } catch {
      await delay(POLL_STEP_MS)
    }
  }
  return false
}

export async function waitForFrame(tabId) {
  const frame = evaluateInWorld(tabId, NEXT_FRAME, true).catch(() => undefined)
  await raceWithPendingDialog(tabId, frame)
}

export function watchReaction(tabId) {
  let openedTabs = 0
  let leaving = false
  let loading = false
  let arrive
  const arrived = new Promise((resolve) => {
    arrive = resolve
  })

  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId) {
      return
    }
    if (method === "Page.windowOpen") {
      openedTabs += 1
      return
    }
    if (params?.frameId !== mainFrameOf(tabId)) {
      return
    }
    if (method === "Page.frameRequestedNavigation") {
      leaving ||= params.disposition === undefined || params.disposition === "currentTab"
    } else if (method === "Page.frameStartedLoading") {
      loading = true
    } else if (loading && method === "Page.frameStoppedLoading") {
      arrive()
    }
  }
  chrome.debugger.onEvent.addListener(onEvent)

  const follow = async (typed) => {
    const reacted = typed ? AFTER_HANDLERS : AFTER_QUEUED_TIMERS
    await evaluateInWorld(tabId, reacted, true).catch(() => undefined)
    if (leaving && !loading) {
      const givenUpAt = Date.now() + LEAVE_TIMEOUT_MS
      while (!loading && Date.now() < givenUpAt) {
        await delay(POLL_STEP_MS)
      }
    }
    if (loading) {
      await arrived
    }
    return true
  }

  return {
    async finish({ typed = false } = {}) {
      try {
        const followed = within(follow(typed), DEFAULT_LOAD_TIMEOUT_MS)
        const { value } = await raceWithPendingDialog(tabId, followed)
        return { openedTabs, timedOut: value === false }
      } finally {
        chrome.debugger.onEvent.removeListener(onEvent)
      }
    },
  }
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
