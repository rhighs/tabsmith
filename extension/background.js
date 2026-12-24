import {
  copyElementValue,
  extractTarget,
  keyAction,
  pointerAction,
  uploadAction,
} from "./actions.js"
import { runBatch, runFill } from "./batch.js"
import { createBridgeClient } from "./bridge-ws.js"
import {
  attached,
  cdp,
  clearInflight,
  delay,
  detachAllTabs,
  ensureAttached,
  getIdleDetachMs,
  setIdleDetachMs,
  setViewport,
  sweepIdleAttachments,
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
import {
  captureScreenshot,
  captureSnapshot,
  captureText,
  evalAction,
  observeTab,
} from "./observe.js"
import { deriveActionBadge } from "./popup-state.js"
import {
  isSameDocumentNavigation,
  settlePage,
  waitForCondition,
  waitForLoad,
  waitForNextComplete,
} from "./settle.js"
import {
  activateTab,
  closeAllAgentTabs,
  closeSessionTabs,
  closeTabs,
  ensureGroup,
  getOwnershipSets,
  getTab,
  listAgentTabs,
  normalizeUrl,
  openTabs,
  removeTabIds,
  resolveTab,
  withTabLock,
} from "./tabs.js"
import { readConsole, readNetwork, readNetworkBody } from "./telemetry.js"

const RECONNECT_ALARM = "tabsmith-browser-reconnect"
let inFlightCommands = 0
let lastActivityAt = null
let badgeSyncPending = false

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
  const url = raw ? normalizeUrl(raw) : ""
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
      waitComplete = sameDoc || tab.url === url ? null : waitForNextComplete(tab.id)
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
  return captureScreenshot(tabId, {
    annotate: params?.annotate === true,
    fullPage: params?.fullPage === true,
    format: params?.format,
    quality: params?.quality,
    ref: params?.ref,
    selector: params?.selector,
  })
}

async function consoleOne(tabId, params) {
  await ensureAttached(tabId)
  return readConsole(tabId, params ?? {})
}

async function networkOne(tabId, params) {
  await ensureAttached(tabId)
  return readNetwork(tabId, params ?? {})
}

async function runAcrossTabs({ tabIds, sessionId }, runner) {
  const results = await Promise.all(
    tabIds.map(async (rawId) => {
      const tabId = Number(rawId)
      try {
        const tab = await resolveTab(tabId, sessionId)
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

async function syncActionBadge() {
  if (!chrome.action || badgeSyncPending) {
    return
  }
  badgeSyncPending = true
  try {
    const agentTabs = await listAgentTabs(attached)
    const badge = deriveActionBadge(bridge.getStatus(), agentTabs.length)
    await Promise.all([
      chrome.action.setBadgeText({ text: badge.text }),
      chrome.action.setBadgeBackgroundColor({ color: badge.background }),
      chrome.action.setBadgeTextColor?.({ color: badge.color }),
      chrome.action.setTitle({ title: badge.title }),
    ])
  } catch {
    return
  } finally {
    badgeSyncPending = false
  }
}

async function buildPopupStatus() {
  const manifest = chrome.runtime.getManifest()
  const agentTabs = await listAgentTabs(attached)
  const current = bridge.getStatus()
  return {
    ...current,
    diskVersion: current.diskVersion ?? null,
    version: manifest.version_name ?? manifest.version,
    agentTabs,
    attachedCount: attached.size,
    activeCommands: inFlightCommands,
    lastActivityAt,
  }
}

async function dispatchBridgeMethod(method, params) {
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
        port: bridge.getStatus().bridgePort,
        attached: [...attached],
        idleDetachMs: getIdleDetachMs(),
      }
    case "tabs.list": {
      const allTabs = await chrome.tabs.query({})
      const ownership = await getOwnershipSets(params?.sessionId)
      const tabs = allTabs.filter((tab) => !ownership.foreign.has(tab.id))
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
    case "tabs.activate":
      return withResolvedTab(params, (tab) => activateTab(tab))
    case "session.close":
      return closeSessionTabs(params?.sessionId)
    case "tabs.group": {
      const tab = await resolveTab(params?.tabId, params?.sessionId)
      const groupId = await ensureGroup(tab.windowId, tab.id)
      return { tabId: tab.id, groupId }
    }
    case "page.snapshot":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params, (tabId) => snapshotOne(tabId, params))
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
        return runAcrossTabs(params, (tabId) => textOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => textOne(tab.id, params))
    case "page.eval":
      return withResolvedTab(params, async (tab) => {
        await waitForLoad(tab.id)
        await ensureAttached(tab.id)
        assertNoPendingDialog(tab.id)
        return evalAction(tab.id, params)
      })
    case "page.viewport":
      return withResolvedTab(params, (tab) => setViewport(tab.id, params))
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
        return runAcrossTabs(params, (tabId) => consoleOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => consoleOne(tab.id, params))
    case "page.network":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params, (tabId) => networkOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => networkOne(tab.id, params))
    case "page.networkBody":
      return withResolvedTab(params, async (tab) => {
        await ensureAttached(tab.id)
        return readNetworkBody(tab.id, params?.requestId)
      })
    case "page.screenshot":
      if (Array.isArray(params?.tabIds) && params.tabIds.length > 0) {
        return runAcrossTabs(params, (tabId) => screenshotOne(tabId, params))
      }
      return withResolvedTab(params, (tab) => screenshotOne(tab.id, params))
    case "extension.reload":
      setTimeout(() => chrome.runtime.reload(), 50)
      return { reloading: true }
    default:
      throw new Error(`unknown method: ${method}`)
  }
}

const bridge = createBridgeClient(
  async (method, params) => {
    const isActivity = method !== "status"
    if (isActivity) {
      inFlightCommands += 1
      lastActivityAt = Date.now()
    }
    try {
      return await dispatchBridgeMethod(method, params)
    } finally {
      if (isActivity) {
        inFlightCommands = Math.max(0, inFlightCommands - 1)
        lastActivityAt = Date.now()
        void syncActionBadge()
      }
    }
  },
  {
    onStatusChange: () => {
      void syncActionBadge()
    },
  },
)

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void bridge.connect()
    void sweepIdleAttachments()
  }
})
chrome.runtime.onStartup.addListener(() => void bridge.connect())
chrome.runtime.onInstalled.addListener(() => void bridge.connect())
chrome.tabs.onRemoved.addListener(() => void syncActionBadge())
chrome.tabs.onCreated.addListener(() => void syncActionBadge())

const replyError = (sendResponse) => (error) =>
  sendResponse({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  })

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false
  }
  switch (message.type) {
    case "status":
      ;(!bridge.hasSocket() ? bridge.connect() : Promise.resolve())
        .then(() => buildPopupStatus())
        .then((payload) => sendResponse(payload))
        .catch(() => sendResponse(bridge.getStatus()))
      return true
    case "pair":
      bridge
        .pair(message.code)
        .then(() => sendResponse({ ok: true, status: bridge.getStatus() }))
        .catch(replyError(sendResponse))
      return true
    case "pair-request":
      bridge
        .requestApproval()
        .then(() => sendResponse({ ok: true, status: bridge.getStatus() }))
        .catch(replyError(sendResponse))
      return true
    case "reconnect":
      bridge
        .setPaused(false)
        .then(() => {
          bridge.closeCurrentSocket()
          void bridge.connect()
          sendResponse({ ok: true })
        })
        .catch(replyError(sendResponse))
      return true
    case "disconnect":
      bridge
        .setPaused(true, "user")
        .then(() => {
          bridge.closeCurrentSocket()
          return detachAllTabs()
        })
        .then((detached) => {
          bridge.publish({ connected: false, paused: true, phase: "paused", error: null })
          sendResponse({ ok: true, detached })
        })
        .catch(replyError(sendResponse))
      return true
    case "focus-tab":
      getTab(Number(message.tabId))
        .then((tab) => activateTab(tab))
        .then(() => sendResponse({ ok: true }))
        .catch(replyError(sendResponse))
      return true
    case "close-tab":
      removeTabIds([Number(message.tabId)])
        .then((closed) => {
          void syncActionBadge()
          sendResponse({ ok: true, closed: closed.length })
        })
        .catch(replyError(sendResponse))
      return true
    case "close-agent-tabs":
      closeAllAgentTabs()
        .then((closed) => {
          void syncActionBadge()
          sendResponse({ ok: true, closed: closed.length })
        })
        .catch(replyError(sendResponse))
      return true
    case "forget":
      bridge
        .setPaused(true, "user")
        .then(() => {
          bridge.closeCurrentSocket()
          return Promise.all([detachAllTabs(), chrome.storage.local.remove("token")])
        })
        .then(() => {
          bridge.publish({
            paired: false,
            connected: false,
            paused: true,
            phase: "unpaired",
            diskVersion: null,
            error: null,
          })
          sendResponse({ ok: true })
        })
        .catch(replyError(sendResponse))
      return true
    case "reload-extension":
      sendResponse({ ok: true, reloading: true })
      setTimeout(() => chrome.runtime.reload(), 50)
      return false
    default:
      return false
  }
})

void bridge.connect()
void sweepIdleAttachments()
void syncActionBadge()
