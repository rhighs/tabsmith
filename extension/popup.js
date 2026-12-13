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

el("connect").addEventListener("click", async () => {
  el("connect").disabled = true
  el("status").textContent = "Opening the approval page…"
  setVisualState("pairing", "Pairing")
  try {
    const response = await chrome.runtime.sendMessage({ type: "pair-request" })
    if (response && response.ok === false) {
      el("status").textContent = `Pairing failed: ${response.error}`
      setVisualState("error", "Error")
    } else {
      el("status").textContent = "Approve Tabsmith in the tab that opened."
    }
  } finally {
    el("connect").disabled = false
    setTimeout(refresh, 600)
  }
})

el("pair").addEventListener("click", async () => {
  el("pair").disabled = true
  try {
    const response = await chrome.runtime.sendMessage({ type: "pair", code: el("code").value })
    if (response && response.ok === false) {
      el("status").textContent = `Pairing failed: ${response.error}`
      setVisualState("error", "Error")
    }
  } finally {
    el("pair").disabled = false
    setTimeout(refresh, 400)
  }
})

el("reconnect").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "reconnect" })
  setTimeout(refresh, 400)
})

el("disconnect").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "disconnect" })
  setTimeout(refresh, 300)
})

el("close-tabs").addEventListener("click", async () => {
  const response = await chrome.runtime.sendMessage({ type: "close-agent-tabs" })
  if (response && typeof response.closed === "number") {
    el("status").textContent = `Closed ${response.closed} agent tab(s).`
  }
  setTimeout(refresh, 800)
})

el("forget").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "forget" })
  setTimeout(refresh, 400)
})

refresh()
setInterval(refresh, 1000)
