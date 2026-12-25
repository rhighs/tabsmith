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

const codeSection = el("code-section")
const codeInput = el("code")
const pairButton = el("pair")

const tabCount = (n) => (n === 0 ? "No agent tabs" : `${n} agent tab${n === 1 ? "" : "s"}`)
const isAnyPending = () => pendingAction !== null
const isPendingAction = (actionId) => pendingAction !== null && pendingAction.id === actionId

function setButton(button, label, actionId, enabled = true) {
  const pending = isPendingAction(actionId)
  button.textContent = pending ? getPendingActionLabel(actionId) : label
  button.disabled = isAnyPending() || !enabled
  button.setAttribute("aria-busy", String(pending))
}

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

function clearNotice() {
  clearTimeout(noticeTimer)
  el("notice").hidden = true
}

function showNotice(text, tone = "idle", durationMs = 3500) {
  clearNotice()
  const node = el("notice")
  node.textContent = text
  node.dataset.tone = tone
  node.hidden = false
  if (durationMs > 0) {
    noticeTimer = setTimeout(clearNotice, durationMs)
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
  el("unpair").hidden = unpairConfirming
  el("unpair-cancel").hidden = !unpairConfirming
  el("unpair-confirm").hidden = !unpairConfirming
  el("unpair").disabled = isAnyPending()
  el("unpair-cancel").disabled = isAnyPending()
  setButton(el("unpair-confirm"), "Confirm unpair", "forget")
}

function setUnpairConfirming(confirming) {
  clearTimeout(unpairTimer)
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
  for (const button of list.querySelectorAll("button")) {
    const tabId = Number(button.closest("li").dataset.tabId)
    button.disabled = isAnyPending()
    button.setAttribute("aria-busy", String(pendingAction?.tabId === tabId))
  }
}

const textNode = (className, text) => {
  const node = document.createElement("span")
  node.className = className
  node.textContent = text
  return node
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

  const sub = document.createElement("span")
  sub.className = "tab-sub"
  const owner = [tab.sessionId, tab.keepOpen ? "kept open" : null].filter(Boolean).join(", ")
  sub.append(textNode("truncate", formatHost(tab.url)), textNode("truncate", owner))
  focusBtn.append(textNode("truncate", tab.title || "Untitled tab"), sub)

  const closeBtn = document.createElement("button")
  closeBtn.type = "button"
  closeBtn.className = "text tab-close"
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
  const closeAll = el("close-all-tabs")
  el("tabs-count").textContent = tabCount(tabs.length)
  closeAll.hidden = tabs.length === 0
  setButton(closeAll, "Close all", "close-all-tabs")
  list.hidden = tabs.length === 0

  const nextKey = JSON.stringify(
    tabs.map((tab) => [tab.id, tab.sessionId, tab.keepOpen, tab.title, tab.url]),
  )
  if (nextKey !== lastTabsKey) {
    lastTabsKey = nextKey
    list.replaceChildren(...tabs.map(buildTabItem))
  }
  syncTabRowsPending(list)
}

function configureButton(button, action) {
  button.hidden = !action
  if (!action) {
    return null
  }
  button.className = action.variant
  setButton(button, action.label, action.id)
  return action.id
}

function render(status) {
  const model = derivePopupModel(status)

  el("browser-name").textContent = model.browserName ?? ""
  el("browser-name").title = model.browserName ?? ""
  el("status").textContent = model.statusLabel
  el("status").dataset.tone = model.tone

  el("stale-banner").hidden = !model.staleBuild
  if (model.staleBuild) {
    el("stale-headline").textContent = model.staleBuild.headline
    setButton(el("reload-extension"), model.staleBuild.action.label, model.staleBuild.action.id)
  }

  el("state").hidden = !model.headline
  el("state-headline").textContent = model.headline ?? ""
  el("state-detail").textContent = model.detail ?? ""
  el("state-detail").hidden = !model.detail
  el("hint-command-text").textContent = model.hintCommand ?? ""
  el("hint-command").hidden = !model.hintCommand

  el("tabs").hidden = !model.showAgentTabs
  renderTabs(model.agentTabs)

  currentPrimaryId = configureButton(el("primary-action"), model.primaryAction)
  currentSecondaryId = configureButton(el("secondary-action"), model.secondaryAction)
  el("actions").hidden = currentPrimaryId === null && currentSecondaryId === null

  codeSection.hidden = !model.showPairingCode
  codeSection.open &&= model.showPairingCode
  syncPairButton()

  el("version").textContent = model.version ?? ""
  el("unpair-area").hidden = !model.showUnpair
  if (unpairConfirming && !model.showUnpair) {
    setUnpairConfirming(false)
  }
  syncUnpairControls()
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
      clearNotice()
      await runAction(
        "connect",
        async () => Boolean(await sendCommand({ type: "pair-request" }, "Pairing failed: ")),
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
    async () => Boolean(await sendCommand({ type: "close-agent-tabs" })),
    { delayMs: 250 },
  )
})

function syncPairButton() {
  const digits = codeInput.value.replace(/\D/g, "").slice(0, 6)
  if (codeInput.value !== digits) {
    codeInput.value = digits
  }
  setButton(pairButton, "Pair", "pair", digits.length === 6)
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
    showNotice("Copied")
  } catch {
    showNotice("Could not copy the command", "error")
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
  clearTimeout(unpairTimer)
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
        showNotice(`Unpaired ${name ?? "this browser"}`)
        return true
      }
      const command = name ? `tabsmith browsers remove ${name}` : "tabsmith browsers"
      showNotice(
        `Unpaired here, but not in the daemon. To remove it there, run:\n${command}`,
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
