import { beginTabWork, detachTab, endTabWork, ensureAttached } from "./cdp.js"
import { waitForLoad } from "./settle.js"

const GROUP_TITLE = "Tabsmith"
const SESSION_TABS_KEY = "tabsmithSessionTabs"
const AGENT_TABS_KEY = "tabsmithAgentTabs"
const KEEP_OPEN_KEY = "tabsmithKeepOpenTabs"
const LAST_CLI_TAB_KEY = "tabsmithLastCliTabId"
const KNOWN_SESSIONS_KEY = "tabsmithKnownSessions"
const ALLOWED_SCHEMES = new Set([
  "http:",
  "https:",
  "about:",
  "chrome:",
  "chrome-extension:",
  "file:",
  "data:",
  "blob:",
  "view-source:",
  "devtools:",
])

const tabQueues = new Map()
const groupQueues = new Map()
const sessionTabs = new Map()
const knownSessions = new Set()
const agentTabs = new Set()
const keepOpenTabs = new Set()
const openedByOpener = new Map()
let lastCliTabId = null
let hydrated = false
let hydrating = null
let persistQueue = Promise.resolve()

function persistState() {
  const run = persistQueue.then(async () => {
    if (!chrome.storage?.session) {
      return
    }
    const serializedSessions = {}
    for (const [sid, set] of sessionTabs) {
      if (set.size > 0) {
        serializedSessions[sid] = [...set]
      }
    }
    try {
      await chrome.storage.session.set({
        [SESSION_TABS_KEY]: serializedSessions,
        [AGENT_TABS_KEY]: [...agentTabs],
        [KEEP_OPEN_KEY]: [...keepOpenTabs],
        [LAST_CLI_TAB_KEY]: lastCliTabId,
        [KNOWN_SESSIONS_KEY]: [...knownSessions],
      })
    } catch {
      return
    }
  })
  persistQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function ensureHydrated() {
  if (hydrated) {
    return
  }
  if (hydrating) {
    return hydrating
  }
  hydrating = (async () => {
    try {
      if (!chrome.storage?.session) {
        return
      }
      const stored = await chrome.storage.session.get([
        SESSION_TABS_KEY,
        AGENT_TABS_KEY,
        KEEP_OPEN_KEY,
        LAST_CLI_TAB_KEY,
        KNOWN_SESSIONS_KEY,
      ])
      const sessionsObj = stored[SESSION_TABS_KEY]
      if (sessionsObj && typeof sessionsObj === "object") {
        for (const [sid, ids] of Object.entries(sessionsObj)) {
          if (!Array.isArray(ids)) {
            continue
          }
          const set = sessionTabs.get(sid) ?? new Set()
          for (const id of ids) {
            if (typeof id === "number") {
              set.add(id)
            }
          }
          if (set.size > 0) {
            sessionTabs.set(sid, set)
          }
        }
      }
      if (Array.isArray(stored[AGENT_TABS_KEY])) {
        for (const id of stored[AGENT_TABS_KEY]) {
          if (typeof id === "number") {
            agentTabs.add(id)
          }
        }
      }
      if (Array.isArray(stored[KEEP_OPEN_KEY])) {
        for (const id of stored[KEEP_OPEN_KEY]) {
          if (typeof id === "number") {
            keepOpenTabs.add(id)
          }
        }
      }
      if (Array.isArray(stored[KNOWN_SESSIONS_KEY])) {
        for (const sid of stored[KNOWN_SESSIONS_KEY]) {
          if (typeof sid === "string" && sid.length > 0) {
            knownSessions.add(sid)
          }
        }
      }
      if (typeof stored[LAST_CLI_TAB_KEY] === "number") {
        lastCliTabId = stored[LAST_CLI_TAB_KEY]
      }
    } catch {
      return
    } finally {
      hydrated = true
      hydrating = null
    }
  })()
  return hydrating
}

export function withTabLock(tabId, fn) {
  const previous = tabQueues.get(tabId) ?? Promise.resolve()
  const run = previous.then(async () => {
    beginTabWork(tabId)
    try {
      return await fn()
    } finally {
      endTabWork(tabId)
    }
  })
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  tabQueues.set(tabId, tail)
  void tail.then(() => {
    if (tabQueues.get(tabId) === tail) {
      tabQueues.delete(tabId)
    }
  })
  return run
}

function withGroupLock(windowId, fn) {
  const previous = groupQueues.get(windowId) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  groupQueues.set(windowId, tail)
  void tail.then(() => {
    if (groupQueues.get(windowId) === tail) {
      groupQueues.delete(windowId)
    }
  })
  return run
}

export function drainOpenedTabs(openerTabId) {
  const list = openedByOpener.get(openerTabId)
  if (!list || list.length === 0) {
    return []
  }
  openedByOpener.delete(openerTabId)
  return list
}

export async function recordSessionTab(sessionId, tabId, keepOpen = false) {
  await ensureHydrated()
  if (typeof tabId !== "number") {
    return
  }
  agentTabs.add(tabId)
  if (keepOpen) {
    keepOpenTabs.add(tabId)
  }
  if (typeof sessionId === "string" && sessionId.length > 0) {
    knownSessions.add(sessionId)
    let set = sessionTabs.get(sessionId)
    if (!set) {
      set = new Set()
      sessionTabs.set(sessionId, set)
    }
    set.add(tabId)
  } else {
    lastCliTabId = tabId
  }
  await persistState()
}

export async function getOwnershipSets(sessionId) {
  await ensureHydrated()
  const owned =
    typeof sessionId === "string" && sessionId.length > 0
      ? new Set(sessionTabs.get(sessionId) ?? [])
      : new Set()
  return { agent: new Set(agentTabs), owned }
}

export async function listAgentTabs(attachedSet) {
  await ensureHydrated()
  const [allTabs, groups] = await Promise.all([
    chrome.tabs.query({}).catch(() => []),
    chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []),
  ])
  const groupIds = new Set(groups.map((group) => group.id))
  const tabSession = new Map()
  for (const [sid, set] of sessionTabs) {
    for (const id of set) {
      if (!tabSession.has(id)) {
        tabSession.set(id, sid)
      }
    }
  }
  const liveIds = new Set()
  const items = []
  for (const tab of allTabs) {
    if (typeof tab.id !== "number") {
      continue
    }
    liveIds.add(tab.id)
    if (agentTabs.has(tab.id) || groupIds.has(tab.groupId)) {
      items.push({
        id: tab.id,
        windowId: tab.windowId,
        title: tab.title || tab.url || "Untitled tab",
        url: tab.url || "",
        active: tab.active === true,
        attached: Boolean(attachedSet?.has(tab.id)),
        sessionId: tabSession.get(tab.id) ?? null,
        keepOpen: keepOpenTabs.has(tab.id),
      })
    }
  }
  let pruned = false
  for (const id of [...agentTabs]) {
    if (!liveIds.has(id)) {
      agentTabs.delete(id)
      keepOpenTabs.delete(id)
      pruned = true
    }
  }
  if (pruned) {
    await persistState()
  }
  return items
}

async function liveTabsForSession(sessionId) {
  await ensureHydrated()
  const set = sessionTabs.get(sessionId)
  if (!set || set.size === 0) {
    return []
  }
  const live = []
  let pruned = false
  for (const id of [...set]) {
    const tab = await chrome.tabs.get(id).catch(() => null)
    if (tab) {
      live.push(tab)
    } else {
      set.delete(id)
      agentTabs.delete(id)
      keepOpenTabs.delete(id)
      pruned = true
    }
  }
  if (set.size === 0) {
    sessionTabs.delete(sessionId)
  }
  if (pruned) {
    await persistState()
  }
  return live
}

export async function resolveTab(tabId, sessionId) {
  await ensureHydrated()
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab) {
      throw new Error(`tab ${tabId} not found`)
    }
    return tab
  }

  if (typeof sessionId === "string" && sessionId.length > 0) {
    const live = await liveTabsForSession(sessionId)
    if (live.length === 1) {
      return live[0]
    }
    if (live.length > 1) {
      const ids = live.map((item) => item.id).join(", ")
      throw new Error(`session "${sessionId}" has multiple tabs (${ids}); pass --tab <id>`)
    }
    if (knownSessions.has(sessionId)) {
      throw new Error(
        `all tabs for session "${sessionId}" were closed; open a new tab or pass --tab <id>`,
      )
    }
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (!active) {
      throw new Error("no active tab to act on")
    }
    return active
  }

  if (lastCliTabId !== null) {
    const tab = await chrome.tabs.get(lastCliTabId).catch(() => null)
    if (tab) {
      return tab
    }
    lastCliTabId = null
    await persistState()
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!active) {
    throw new Error("no active tab to act on")
  }
  return active
}

export function ensureGroup(windowId, tabId) {
  return withGroupLock(windowId, async () => {
    const groups = await chrome.tabGroups.query({ windowId })
    const existing = groups.find((group) => group.title === GROUP_TITLE)
    if (existing) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id })
      return existing.id
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } })
    await chrome.tabGroups.update(groupId, {
      title: GROUP_TITLE,
      color: "yellow",
      collapsed: false,
    })
    return groupId
  })
}

export function normalizeUrl(rawInput) {
  const raw = typeof rawInput === "string" && rawInput.trim() ? rawInput.trim() : "about:blank"
  if (/^\s*javascript:/i.test(raw)) {
    throw new Error("javascript: URLs are not allowed")
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(raw)
  if (schemeMatch) {
    const scheme = `${schemeMatch[1].toLowerCase()}:`
    if (ALLOWED_SCHEMES.has(scheme) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      return raw
    }
  }
  const isLoopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$|\?|#)/i.test(raw)
  return `${isLoopback ? "http" : "https"}://${raw}`
}

async function openOneTab(rawUrl, options) {
  const url = normalizeUrl(rawUrl)
  const tab = await chrome.tabs.create({ url, active: options.active })
  await recordSessionTab(options.sessionId, tab.id, options.keepOpen)
  let groupId = null
  if (tab.id !== undefined) {
    try {
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab)
      groupId = await ensureGroup(fresh.windowId, tab.id)
    } catch {
      groupId = null
    }
    if (options.attach) {
      await ensureAttached(tab.id).catch(() => false)
    }
    await waitForLoad(tab.id)
  }
  const updated = tab.id !== undefined ? await chrome.tabs.get(tab.id).catch(() => tab) : tab
  return {
    id: tab.id,
    windowId: updated?.windowId ?? tab.windowId,
    url: updated?.url || tab.url || url,
    active: tab.active,
    groupId,
    keepOpen: options.keepOpen,
  }
}

export async function openTabs(params) {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined
  const keepOpen = params?.keepOpen === true
  const wantActive = params?.active === true
  const attach = params?.attach !== false
  if (Array.isArray(params?.urls) && params.urls.length > 0) {
    const urls = params.urls.map((item) => String(item))
    const tabs = await Promise.all(
      urls.map((rawUrl, index) =>
        openOneTab(rawUrl, {
          sessionId,
          keepOpen,
          attach,
          active: wantActive && index === urls.length - 1,
        }),
      ),
    )
    if (!sessionId && tabs.length > 0) {
      const last = tabs[tabs.length - 1]
      if (typeof last?.id === "number") {
        lastCliTabId = last.id
        await persistState()
      }
    }
    return { tabs }
  }
  return openOneTab(params?.url, {
    sessionId,
    keepOpen,
    attach,
    active: wantActive,
  })
}

export async function activateTab(tab) {
  await chrome.tabs.update(tab.id, { active: true })
  if (typeof tab.windowId === "number") {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => false)
  }
  return { tabId: tab.id, windowId: tab.windowId, active: true }
}

async function removeTabIds(ids) {
  const unique = [...new Set(ids.filter((id) => typeof id === "number"))]
  const closed = []
  for (const id of unique) {
    await detachTab(id, true)
    try {
      await chrome.tabs.remove(id)
      closed.push(id)
    } catch {
      void 0
    } finally {
      agentTabs.delete(id)
      keepOpenTabs.delete(id)
      openedByOpener.delete(id)
      if (lastCliTabId === id) {
        lastCliTabId = null
      }
      for (const [sid, set] of sessionTabs) {
        set.delete(id)
        if (set.size === 0) {
          sessionTabs.delete(sid)
        }
      }
    }
  }
  await persistState()
  return closed
}

export async function closeTabs(params) {
  await ensureHydrated()
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined

  if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
    const closed = await removeTabIds(params.tabIds.map((id) => Number(id)))
    return { closed }
  }
  if (typeof params?.tabId === "number") {
    const closed = await removeTabIds([params.tabId])
    return { closed }
  }
  if (params?.all === true) {
    if (sessionId) {
      const live = await liveTabsForSession(sessionId)
      const closed = await removeTabIds(live.map((tab) => tab.id))
      return { closed }
    }
    if (params?.force === true) {
      return { closed: await closeAllAgentTabs() }
    }
    const ownedBySessions = new Set()
    for (const set of sessionTabs.values()) {
      for (const id of set) {
        ownedBySessions.add(id)
      }
    }
    const unowned = [...agentTabs].filter((id) => !ownedBySessions.has(id) && !keepOpenTabs.has(id))
    return { closed: await removeTabIds(unowned) }
  }
  if (sessionId) {
    const live = await liveTabsForSession(sessionId)
    if (live.length === 0) {
      return { closed: [] }
    }
    if (live.length === 1) {
      const closed = await removeTabIds([live[0].id])
      return { closed }
    }
    const ids = live.map((item) => item.id).join(", ")
    throw new Error(`session has multiple tabs (${ids}); pass --tab, --tabs, or --all`)
  }
  if (lastCliTabId !== null) {
    const closed = await removeTabIds([lastCliTabId])
    return { closed }
  }
  throw new Error("close needs --tab, --tabs, or --all")
}

export async function closeSessionTabs(sessionId) {
  await ensureHydrated()
  if (typeof sessionId !== "string" || !sessionId) {
    return { closed: [] }
  }
  const live = await liveTabsForSession(sessionId)
  const ephemeral = live.filter((tab) => !keepOpenTabs.has(tab.id)).map((tab) => tab.id)
  const closed = await removeTabIds(ephemeral)
  sessionTabs.delete(sessionId)
  knownSessions.delete(sessionId)
  await persistState()
  return { closed }
}

export async function closeAllAgentTabs() {
  await ensureHydrated()
  const ids = new Set(agentTabs)
  try {
    const groups = await chrome.tabGroups.query({ title: GROUP_TITLE })
    const groupIds = new Set(groups.map((group) => group.id))
    if (groupIds.size > 0) {
      const allTabs = await chrome.tabs.query({})
      for (const tab of allTabs) {
        if (typeof tab.id === "number" && groupIds.has(tab.groupId)) {
          ids.add(tab.id)
        }
      }
    }
  } catch {
    return removeTabIds([...ids])
  }
  return removeTabIds([...ids])
}

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id !== "number" || typeof tab.openerTabId !== "number") {
    return
  }
  const openerId = tab.openerTabId
  const childId = tab.id
  void (async () => {
    await ensureHydrated()
    if (!agentTabs.has(openerId)) {
      return
    }
    agentTabs.add(childId)
    for (const set of sessionTabs.values()) {
      if (set.has(openerId)) {
        set.add(childId)
      }
    }
    const list = openedByOpener.get(openerId) ?? []
    list.push(childId)
    openedByOpener.set(openerId, list)
    await persistState()
  })()
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await ensureHydrated()
    let changed = false
    if (lastCliTabId === tabId) {
      lastCliTabId = null
      changed = true
    }
    if (agentTabs.delete(tabId)) {
      changed = true
    }
    if (keepOpenTabs.delete(tabId)) {
      changed = true
    }
    openedByOpener.delete(tabId)
    for (const [sid, set] of sessionTabs) {
      if (set.delete(tabId)) {
        changed = true
        if (set.size === 0) {
          sessionTabs.delete(sid)
        }
      }
    }
    if (changed) {
      await persistState()
    }
  })()
})
