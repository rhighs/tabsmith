import { beginTabWork, delay, detachTab, endTabWork, ensureAttached } from "./cdp.js"
import { waitForLoad } from "./settle.js"
import {
  assertTabAccess,
  ensureHydrated,
  foreignTabIds,
  ownership,
  persistState,
} from "./tab-ownership.js"

const GROUP_TITLE = "Tabsmith"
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

const OPENED_TAB_TIMEOUT_MS = 300
const OPENED_TAB_POLL_MS = 5

const { sessionTabs, knownSessions, agentTabs, keepOpenTabs } = ownership
const tabQueues = new Map()
const groupQueues = new Map()
const openedByOpener = new Map()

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

export async function waitForOpenedTabs(openerTabId, count) {
  const deadline = Date.now() + OPENED_TAB_TIMEOUT_MS
  while ((openedByOpener.get(openerTabId)?.length ?? 0) < count && Date.now() < deadline) {
    await delay(OPENED_TAB_POLL_MS)
  }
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
    ownership.lastCliTabId = tabId
  }
  await persistState()
}

export async function getOwnershipSets(sessionId) {
  await ensureHydrated()
  const owned =
    typeof sessionId === "string" && sessionId.length > 0
      ? new Set(sessionTabs.get(sessionId) ?? [])
      : new Set()
  return { agent: new Set(agentTabs), owned, foreign: foreignTabIds(sessionId) }
}

const canQueryTabGroups = () => typeof chrome.tabGroups?.query === "function"

export function supportsTabGroups() {
  return (
    canQueryTabGroups() &&
    typeof chrome.tabGroups?.update === "function" &&
    typeof chrome.tabs?.group === "function"
  )
}

export async function listAgentTabs(attachedSet) {
  await ensureHydrated()
  const [allTabs, groups] = await Promise.all([
    chrome.tabs.query({}).catch(() => []),
    canQueryTabGroups()
      ? chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => [])
      : Promise.resolve([]),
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

export async function getTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab) {
    throw new Error(`tab ${tabId} not found`)
  }
  return tab
}

export async function resolveTab(tabId, sessionId) {
  await ensureHydrated()
  if (typeof tabId === "number") {
    const tab = await getTab(tabId)
    assertTabAccess(tabId, sessionId)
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
  } else if (ownership.lastCliTabId !== null) {
    const tab = await chrome.tabs.get(ownership.lastCliTabId).catch(() => null)
    if (tab) {
      return tab
    }
    ownership.lastCliTabId = null
    await persistState()
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!active) {
    throw new Error("no active tab to act on")
  }
  assertTabAccess(active.id, sessionId)
  return active
}

export function ensureGroup(windowId, tabId) {
  if (!supportsTabGroups()) {
    return Promise.resolve(null)
  }
  return withGroupLock(windowId, async () => {
    try {
      const groups = await chrome.tabGroups.query({ windowId })
      const existing = groups.find((group) => group.title === GROUP_TITLE)
      if (existing) {
        await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id })
        return existing.id
      }
      const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } })
      await chrome.tabGroups.update(groupId, {
        title: GROUP_TITLE,
        color: "grey",
        collapsed: false,
      })
      return groupId
    } catch {
      return null
    }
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
        ownership.lastCliTabId = last.id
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

export async function removeTabIds(ids) {
  await ensureHydrated()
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
      if (ownership.lastCliTabId === id) {
        ownership.lastCliTabId = null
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
    const ids = params.tabIds.map((id) => Number(id))
    for (const id of ids) {
      assertTabAccess(id, sessionId)
    }
    return { closed: await removeTabIds(ids) }
  }
  if (typeof params?.tabId === "number") {
    assertTabAccess(params.tabId, sessionId)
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
  if (ownership.lastCliTabId !== null) {
    const closed = await removeTabIds([ownership.lastCliTabId])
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
  if (!canQueryTabGroups()) {
    return removeTabIds([...ids])
  }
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

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
  void (async () => {
    await ensureHydrated()
    if (!agentTabs.has(sourceTabId)) {
      return
    }
    agentTabs.add(tabId)
    for (const set of sessionTabs.values()) {
      if (set.has(sourceTabId)) {
        set.add(tabId)
      }
    }
    const list = openedByOpener.get(sourceTabId) ?? []
    list.push(tabId)
    openedByOpener.set(sourceTabId, list)
    await persistState()
  })()
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await ensureHydrated()
    let changed = false
    if (ownership.lastCliTabId === tabId) {
      ownership.lastCliTabId = null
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
