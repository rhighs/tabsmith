const SESSION_TABS_KEY = "tabsmithSessionTabs"
const AGENT_TABS_KEY = "tabsmithAgentTabs"
const KEEP_OPEN_KEY = "tabsmithKeepOpenTabs"
const LAST_CLI_TAB_KEY = "tabsmithLastCliTabId"
const KNOWN_SESSIONS_KEY = "tabsmithKnownSessions"

export const ownership = {
  sessionTabs: new Map(),
  knownSessions: new Set(),
  agentTabs: new Set(),
  keepOpenTabs: new Set(),
  lastCliTabId: null,
}

const { sessionTabs, knownSessions, agentTabs, keepOpenTabs } = ownership
let hydrated = false
let hydrating = null
let persistQueue = Promise.resolve()

export function persistState() {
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
        [LAST_CLI_TAB_KEY]: ownership.lastCliTabId,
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

export async function ensureHydrated() {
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
        ownership.lastCliTabId = stored[LAST_CLI_TAB_KEY]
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

export function foreignTabIds(sessionId) {
  const foreign = new Set()
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return foreign
  }
  for (const [sid, ids] of sessionTabs) {
    if (sid === sessionId) {
      continue
    }
    for (const id of ids) {
      foreign.add(id)
    }
  }
  return foreign
}

export function assertTabAccess(tabId, sessionId) {
  const owned = [...sessionTabs.values()].some((ids) => ids.has(tabId))
  if (owned && !sessionTabs.get(sessionId)?.has(tabId)) {
    throw new Error(
      `tab ${tabId} belongs to another session; open a new tab or use one of your own`,
    )
  }
}
