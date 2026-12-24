import { derivePopupModel, formatHost, getPendingActionLabel } from "./popup-state.js"

const el = (id) => document.getElementById(id)

let pendingAction = null
let lastStatus = null
let unpairConfirming = false
let lastTabsKey = ""
let noticeTimer = null
let unpairTimer = null
let currentPrimaryId = null
let currentSecondaryId = null

const isAnyPending = () => pendingAction !== null
const isPendingAction = (actionId) => pendingAction !== null && pendingAction.id === actionId

function setButtonPending(button, pending) {
  if (pending) {
    button.dataset.pending = "true"
    button.setAttribute("aria-busy", "true")
  } else {
    delete button.dataset.pending
    button.removeAttribute("aria-busy")
  }
}

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

function clearNotice() {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  const node = el("notice")
  if (node) {
    node.hidden = true
    node.textContent = ""
  }
}

function showNotice(text, tone = "info", durationMs = 3500) {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  const node = el("notice")
  if (!node) {
    return
  }
  node.textContent = text
  node.dataset.tone = tone
  node.hidden = false
  if (durationMs > 0) {
    noticeTimer = setTimeout(() => {
      noticeTimer = null
      node.hidden = true
    }, durationMs)
  }
}

async function sendCommand(message, errorPrefix = "") {
  const response = await chrome.runtime.sendMessage(message)
  if (response && response.ok === false) {
    showNotice(`${errorPrefix}${response.error}`, "error", 5000)
    return null
  }
  return response ?? { ok: true }
}

function syncUnpairControls() {
  const unpairing = isPendingAction("forget")
  const busy = isAnyPending()
  const unpairBtn = el("unpair")
  const cancelBtn = el("unpair-cancel")
  const confirmBtn = el("unpair-confirm")

  unpairBtn.hidden = unpairConfirming
  cancelBtn.hidden = !unpairConfirming
  confirmBtn.hidden = !unpairConfirming

  unpairBtn.disabled = busy
  cancelBtn.disabled = busy
  confirmBtn.disabled = busy
  confirmBtn.textContent = unpairing
    ? getPendingActionLabel("forget", "Confirm unpair")
    : "Confirm unpair"
  setButtonPending(confirmBtn, unpairing)
}

function setUnpairConfirming(confirming) {
  if (unpairTimer !== null) {
    clearTimeout(unpairTimer)
    unpairTimer = null
  }
  unpairConfirming = confirming
  syncUnpairControls()
  if (confirming && !isPendingAction("forget")) {
    unpairTimer = setTimeout(() => {
      if (!isPendingAction("forget")) {
        setUnpairConfirming(false)
      }
    }, 5000)
  }
}

function syncTabRowsPending(list) {
  const busy = isAnyPending()
  const activeTabId =
    pendingAction !== null && typeof pendingAction.tabId === "number"
      ? String(pendingAction.tabId)
      : null
  for (const item of list.children) {
    const rowPending = activeTabId !== null && item.dataset.tabId === activeTabId
    if (rowPending) {
      item.dataset.pending = "true"
    } else {
      delete item.dataset.pending
    }
    for (const button of item.querySelectorAll("button")) {
      button.disabled = busy
      if (rowPending) {
        button.setAttribute("aria-busy", "true")
      } else {
        button.removeAttribute("aria-busy")
      }
    }
  }
}

function buildTabItem(tab) {
  const item = document.createElement("li")
  item.className = "tab-row"
  item.dataset.tabId = String(tab.id)

  const focusBtn = document.createElement("button")
  focusBtn.type = "button"
  focusBtn.className = "tab-focus"
  focusBtn.title = tab.url || tab.title
  focusBtn.addEventListener("click", () => {
    void runAction(
      "focus-tab",
      async () => Boolean(await sendCommand({ type: "focus-tab", tabId: tab.id })),
      { tabId: tab.id, delayMs: 150 },
    )
  })

  const dot = document.createElement("span")
  dot.className = "dot tab-dot"
  dot.dataset.attached = tab.attached ? "true" : "false"
  dot.title = tab.attached ? "Debugger attached" : "Idle agent tab"

  const textWrap = document.createElement("span")
  textWrap.className = "col tab-text"

  const name = document.createElement("span")
  name.className = "tab-name truncate"
  name.textContent = tab.title || "Untitled tab"
  textWrap.append(name)

  const host = formatHost(tab.url)
  if (host || tab.sessionId || tab.keepOpen) {
    const sub = document.createElement("span")
    sub.className = "tab-sub"

    if (host) {
      const hostNode = document.createElement("span")
      hostNode.className = "tab-host truncate"
      hostNode.textContent = host
      sub.append(hostNode)
    }

    if (tab.sessionId) {
      const sessionNode = document.createElement("span")
      sessionNode.className = "pill tab-session truncate"
      sessionNode.textContent = tab.sessionId
      sessionNode.title = `Session ${tab.sessionId}`
      sub.append(sessionNode)
    }

    if (tab.keepOpen) {
      const keptNode = document.createElement("span")
      keptNode.className = "pill tab-kept"
      keptNode.textContent = "kept"
      keptNode.title = "Kept open when session ends"
      sub.append(keptNode)
    }

    textWrap.append(sub)
  }

  focusBtn.append(dot, textWrap)

  const closeBtn = document.createElement("button")
  closeBtn.type = "button"
  closeBtn.className = "text-btn danger tab-close"
  closeBtn.textContent = "×"
  closeBtn.setAttribute("aria-label", `Close ${tab.title || "agent tab"}`)
  closeBtn.addEventListener("click", () => {
    void runAction(
      "close-tab",
      async () => Boolean(await sendCommand({ type: "close-tab", tabId: tab.id })),
      { tabId: tab.id, delayMs: 150 },
    )
  })

  item.append(focusBtn, closeBtn)
  return item
}

function renderTabs(tabs) {
  const list = el("tabs-list")
  const empty = el("tabs-empty")
  const closeAll = el("close-all-tabs")
  const closingAll = isPendingAction("close-all-tabs")

  el("tabs-count").textContent = String(tabs.length)
  closeAll.hidden = tabs.length === 0
  closeAll.textContent = closingAll
    ? getPendingActionLabel("close-all-tabs", "Close all")
    : "Close all"
  closeAll.disabled = isAnyPending()
  setButtonPending(closeAll, closingAll)
  empty.hidden = tabs.length > 0
  list.hidden = tabs.length === 0

  const nextKey = tabs
    .map(
      (tab) =>
        `${tab.id}:${tab.attached ? 1 : 0}:${tab.sessionId ?? ""}:${tab.keepOpen ? 1 : 0}:${tab.title}:${tab.url}`,
    )
    .join("|")
  if (nextKey !== lastTabsKey) {
    lastTabsKey = nextKey
    list.textContent = ""
    for (const tab of tabs) {
      list.append(buildTabItem(tab))
    }
  }

  syncTabRowsPending(list)
}

function configureButton(button, action) {
  if (!action) {
    button.hidden = true
    setButtonPending(button, false)
    return null
  }
  const pending = isPendingAction(action.id)
  button.hidden = false
  button.textContent = pending ? getPendingActionLabel(action.id, action.label) : action.label
  button.className = action.variant === "primary" ? "action-btn" : "action-btn secondary"
  button.disabled = isAnyPending()
  setButtonPending(button, pending)
  return action.id
}

function render(status) {
  const model = derivePopupModel(status)

  const browserName = el("browser-name")
  browserName.textContent = model.browserName ?? ""
  browserName.title = model.browserName ?? ""

  const badge = el("badge")
  badge.dataset.tone = model.tone
  badge.dataset.pulsing = model.pulsing ? "true" : "false"
  el("badge-label").textContent = model.badgeLabel

  const staleBanner = el("stale-banner")
  const reloadBtn = el("reload-extension")
  if (model.staleBuild) {
    staleBanner.hidden = false
    el("stale-headline").textContent = model.staleBuild.headline
    el("stale-detail").textContent = model.staleBuild.detail
    const reloading = isPendingAction(model.staleBuild.action.id)
    reloadBtn.textContent = reloading
      ? getPendingActionLabel(model.staleBuild.action.id, model.staleBuild.action.label)
      : model.staleBuild.action.label
    reloadBtn.disabled = isAnyPending()
    setButtonPending(reloadBtn, reloading)
  } else {
    staleBanner.hidden = true
    setButtonPending(reloadBtn, false)
  }

  const stateCard = el("state-card")
  if (model.headline) {
    stateCard.hidden = false
    stateCard.dataset.tone = model.tone
    el("state-headline").textContent = model.headline
    const detailNode = el("state-detail")
    detailNode.textContent = model.detail ?? ""
    detailNode.hidden = !model.detail
    const hintBtn = el("hint-command")
    if (model.hintCommand) {
      hintBtn.hidden = false
      el("hint-command-text").textContent = model.hintCommand
    } else {
      hintBtn.hidden = true
    }
  } else {
    stateCard.hidden = true
  }

  const tabsCard = el("tabs-card")
  tabsCard.hidden = !model.showAgentTabs
  if (model.showAgentTabs) {
    const activityMeta = el("activity-meta")
    const showActivityMeta = model.agentTabs.length === 0 && Boolean(model.activityLabel)
    activityMeta.textContent = showActivityMeta ? (model.activityLabel ?? "") : ""
    activityMeta.hidden = !showActivityMeta
    renderTabs(model.agentTabs)
  } else {
    lastTabsKey = ""
  }

  currentPrimaryId = configureButton(el("primary-action"), model.primaryAction)
  currentSecondaryId = configureButton(el("secondary-action"), model.secondaryAction)
  el("actions").hidden = currentPrimaryId === null && currentSecondaryId === null

  const codeSection = el("code-section")
  codeSection.hidden = !model.showPairingCode
  if (!model.showPairingCode) {
    codeSection.open = false
  }
  syncPairButton()

  const metaParts = [`127.0.0.1:${model.port}`]
  if (model.version) {
    metaParts.push(`v${model.version}`)
  }
  el("footer-meta").textContent = metaParts.join(" · ")

  const unpairArea = el("unpair-area")
  unpairArea.hidden = !model.showUnpair
  if (!model.showUnpair) {
    setUnpairConfirming(false)
  } else {
    syncUnpairControls()
  }
}

async function fetchStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ type: "status" })
    return status ?? null
  } catch {
    return null
  }
}

async function refresh() {
  if (pendingAction !== null) {
    return
  }
  const status = await fetchStatus()
  if (pendingAction !== null) {
    return
  }
  lastStatus = status
  render(status)
}

async function runAction(actionId, handler, options = {}) {
  if (pendingAction !== null) {
    return
  }
  const tabId = typeof options.tabId === "number" ? options.tabId : null
  const delayMs = options.delayMs ?? 300
  const keepPendingOnSuccess = options.keepPendingOnSuccess === true
  pendingAction = { id: actionId, tabId }
  render(lastStatus)
  let succeeded = false
  try {
    const outcome = await handler()
    succeeded = outcome !== false
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), "error", 5000)
    succeeded = false
  }
  if (keepPendingOnSuccess && succeeded) {
    return
  }
  if (delayMs > 0) {
    await wait(delayMs)
  }
  const freshStatus = await fetchStatus()
  pendingAction = null
  lastStatus = freshStatus
  render(freshStatus)
}

async function executeNamedAction(actionId) {
  if (isAnyPending()) {
    return
  }
  switch (actionId) {
    case "connect":
      showNotice("Opening approval tab…", "info", 4000)
      await runAction(
        "connect",
        async () => {
          const response = await sendCommand({ type: "pair-request" }, "Pairing failed: ")
          if (!response) {
            return false
          }
          showNotice("Approve Tabsmith in the tab that opened.", "info", 5000)
          return true
        },
        { delayMs: 500 },
      )
      return
    case "reconnect":
      clearNotice()
      await runAction("reconnect", async () => Boolean(await sendCommand({ type: "reconnect" })), {
        delayMs: 350,
      })
      return
    case "disconnect":
      clearNotice()
      await runAction(
        "disconnect",
        async () => Boolean(await sendCommand({ type: "disconnect" })),
        { delayMs: 250 },
      )
      return
    case "refresh":
      clearNotice()
      await runAction("refresh", async () => true, { delayMs: 0 })
      return
    default:
      return
  }
}

el("reload-extension").addEventListener("click", () => {
  if (isAnyPending()) {
    return
  }
  clearNotice()
  void runAction(
    "reload-extension",
    async () => Boolean(await sendCommand({ type: "reload-extension" })),
    { delayMs: 250, keepPendingOnSuccess: true },
  )
})

el("primary-action").addEventListener("click", () => {
  if (currentPrimaryId) {
    void executeNamedAction(currentPrimaryId)
  }
})

el("secondary-action").addEventListener("click", () => {
  if (currentSecondaryId) {
    void executeNamedAction(currentSecondaryId)
  }
})

el("close-all-tabs").addEventListener("click", () => {
  void runAction(
    "close-all-tabs",
    async () => {
      const response = await sendCommand({ type: "close-agent-tabs" })
      if (!response) {
        return false
      }
      if (typeof response.closed === "number") {
        const label = response.closed === 1 ? "agent tab" : "agent tabs"
        showNotice(`Closed ${response.closed} ${label}.`, "success", 3000)
      }
      return true
    },
    { delayMs: 250 },
  )
})

const codeSection = el("code-section")
const codeInput = el("code")
const pairButton = el("pair")

function syncPairButton() {
  const pairing = isPendingAction("pair")
  const digits = codeInput.value.replace(/\D/g, "").slice(0, 6)
  if (codeInput.value !== digits) {
    codeInput.value = digits
  }
  pairButton.textContent = pairing ? getPendingActionLabel("pair", "Pair") : "Pair"
  pairButton.disabled = digits.length !== 6 || isAnyPending()
  setButtonPending(pairButton, pairing)
}

async function submitPairCode() {
  const digits = codeInput.value.replace(/\D/g, "")
  if (digits.length !== 6 || isAnyPending()) {
    return
  }
  await runAction(
    "pair",
    async () => {
      const response = await sendCommand({ type: "pair", code: digits }, "Pairing failed: ")
      if (!response) {
        return false
      }
      codeInput.value = ""
      showNotice("Paired with Tabsmith.", "success", 3000)
      return true
    },
    { delayMs: 400 },
  )
}

codeSection.addEventListener("toggle", () => {
  if (codeSection.open && !codeSection.hidden) {
    codeInput.focus()
  }
})

codeInput.addEventListener("input", syncPairButton)
codeInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault()
    void submitPairCode()
  }
})
pairButton.addEventListener("click", () => {
  void submitPairCode()
})

el("hint-command").addEventListener("click", async () => {
  const command = el("hint-command-text").textContent ?? ""
  if (!command) {
    return
  }
  try {
    await navigator.clipboard.writeText(command)
    showNotice(`Copied "${command}"`, "success", 2500)
  } catch {
    showNotice("Could not copy to clipboard.", "error", 3000)
  }
})

el("unpair").addEventListener("click", () => {
  if (isAnyPending()) {
    return
  }
  setUnpairConfirming(true)
})

el("unpair-cancel").addEventListener("click", () => {
  if (isAnyPending()) {
    return
  }
  setUnpairConfirming(false)
})

el("unpair-confirm").addEventListener("click", () => {
  if (isAnyPending()) {
    return
  }
  if (unpairTimer !== null) {
    clearTimeout(unpairTimer)
    unpairTimer = null
  }
  void runAction(
    "forget",
    async () => {
      const name = lastStatus?.browserName
      const response = await sendCommand({ type: "forget" })
      if (!response) {
        setUnpairConfirming(false)
        return false
      }
      if (response.removed) {
        showNotice(`Unpaired ${name ?? "this browser"}.`, "info", 3000)
        return true
      }
      const command = name ? `tabsmith browsers remove ${name}` : "tabsmith browsers"
      showNotice(
        `Unpaired here, but the daemon did not confirm it. To remove it there, run:\n${command}`,
        "caution",
        0,
      )
      return true
    },
    { delayMs: 250 },
  )
})

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && unpairConfirming && !isPendingAction("forget")) {
    event.preventDefault()
    setUnpairConfirming(false)
    el("unpair").focus()
  }
})

void refresh()
setInterval(() => {
  void refresh()
}, 1000)
