const el = (id) => document.getElementById(id)

function setVisualState(state, label) {
  const statusEl = el("status")
  if (statusEl) {
    statusEl.dataset.state = state
  }
  const badge = el("badge")
  if (badge) {
    badge.dataset.state = state
  }
  const badgeLabel = el("badge-label")
  if (badgeLabel) {
    badgeLabel.textContent = label
  }
}

function render(status) {
  const lines = []
  lines.push(status.connected ? "Bridge: connected" : "Bridge: not connected")
  lines.push(`Paired: ${status.paired ? "yes" : "no"}`)
  lines.push(`Port: ${status.bridgePort}`)
  if (status.error) {
    lines.push(`Error: ${status.error}`)
  }
  el("status").textContent = lines.join("\n")
  if (status.error) {
    setVisualState("error", status.phase === "replaced" ? "Replaced" : "Error")
  } else if (status.connected && status.paired) {
    setVisualState("connected", "Connected")
  } else if (status.phase === "pairing" || status.phase === "connecting") {
    setVisualState("pairing", status.phase === "pairing" ? "Pairing" : "Connecting")
  } else {
    setVisualState("idle", status.paired ? "Disconnected" : "Unpaired")
  }
}

async function refresh() {
  try {
    const status = await chrome.runtime.sendMessage({ type: "status" })
    if (status) {
      render(status)
    }
  } catch {
    el("status").textContent = "Background worker unavailable; try reopening the popup."
    setVisualState("error", "Offline")
  }
}

function bindAction(id, handler, delayMs = 400) {
  const button = el(id)
  if (!button) {
    return
  }
  button.addEventListener("click", async () => {
    button.disabled = true
    try {
      await handler()
    } catch (error) {
      el("status").textContent =
        `Action failed: ${error instanceof Error ? error.message : String(error)}`
      setVisualState("error", "Error")
    } finally {
      button.disabled = false
      setTimeout(refresh, delayMs)
    }
  })
}

bindAction(
  "connect",
  async () => {
    el("status").textContent = "Opening the approval page..."
    setVisualState("pairing", "Pairing")
    const response = await chrome.runtime.sendMessage({ type: "pair-request" })
    if (response && response.ok === false) {
      el("status").textContent = `Pairing failed: ${response.error}`
      setVisualState("error", "Error")
    } else {
      el("status").textContent = "Approve Tabsmith in the tab that opened."
    }
  },
  600,
)

bindAction("pair", async () => {
  const response = await chrome.runtime.sendMessage({ type: "pair", code: el("code").value })
  if (response && response.ok === false) {
    el("status").textContent = `Pairing failed: ${response.error}`
    setVisualState("error", "Error")
  }
})

bindAction("reconnect", async () => {
  await chrome.runtime.sendMessage({ type: "reconnect" })
})

bindAction(
  "disconnect",
  async () => {
    await chrome.runtime.sendMessage({ type: "disconnect" })
  },
  300,
)

bindAction(
  "close-tabs",
  async () => {
    const response = await chrome.runtime.sendMessage({ type: "close-agent-tabs" })
    if (response && typeof response.closed === "number") {
      el("status").textContent = `Closed ${response.closed} agent tab(s).`
    }
  },
  800,
)

bindAction("forget", async () => {
  await chrome.runtime.sendMessage({ type: "forget" })
})

refresh()
setInterval(refresh, 1000)
