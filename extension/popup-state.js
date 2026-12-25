export function formatHost(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return ""
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.replace(/^www\./, "")
    }
    return parsed.protocol.replace(/:$/, "")
  } catch {
    return ""
  }
}

function normalizeText(value) {
  if (typeof value !== "string") {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeAgentTabs(rawTabs) {
  if (!Array.isArray(rawTabs)) {
    return []
  }
  return rawTabs.map((tab) => {
    const rawSession = typeof tab?.sessionId === "string" ? tab.sessionId.trim() : ""
    return {
      ...tab,
      sessionId: rawSession.length > 0 ? rawSession : null,
      keepOpen: tab?.keepOpen === true,
    }
  })
}

const PENDING_LABELS = {
  connect: "Opening",
  reconnect: "Connecting",
  disconnect: "Disconnecting",
  refresh: "Retrying",
  "reload-extension": "Reloading",
  pair: "Pairing",
  "close-all-tabs": "Closing",
  forget: "Unpairing",
}

export const getPendingActionLabel = (actionId) => PENDING_LABELS[actionId] ?? "Working"

export function deriveStateKind(status) {
  if (!status || typeof status !== "object") {
    return "offline"
  }
  if (status.phase === "replaced") {
    return "replaced"
  }
  if (status.phase === "pairing") {
    return "pairing"
  }
  if (status.connected === true && status.paired === true && status.phase === "connected") {
    return "connected"
  }
  if (status.phase === "error" && status.paired !== true) {
    return "auth-error"
  }
  if (
    status.paired === true &&
    (status.paused === true || status.phase === "paused" || status.phase === "disconnected")
  ) {
    return "paused"
  }
  if (status.paired === true) {
    return "reconnecting"
  }
  return "unpaired"
}

const NEUTRAL = "#0a0a0a"
const CAUTION = "#b45309"
const DANGER = "#c03838"

const actionBadge = (text, background, state) => ({
  text,
  background,
  color: "#ffffff",
  title: `Tabsmith: ${state}`,
})

export function deriveActionBadge(status, agentTabCount = 0) {
  const daemonOffline = status?.daemonReachable === false || Boolean(status?.error)
  switch (deriveStateKind(status)) {
    case "connected":
      if (agentTabCount > 0) {
        const tabs = `${agentTabCount} agent tab${agentTabCount === 1 ? "" : "s"}`
        return actionBadge(agentTabCount > 99 ? "99+" : String(agentTabCount), NEUTRAL, tabs)
      }
      return actionBadge("", NEUTRAL, "connected")
    case "paused":
      return actionBadge("off", NEUTRAL, "disconnected")
    case "reconnecting":
      return daemonOffline
        ? actionBadge("!", CAUTION, "daemon offline")
        : actionBadge("...", NEUTRAL, "connecting")
    case "replaced":
      return actionBadge("!", CAUTION, "replaced by a newer connection")
    case "pairing":
      return actionBadge("...", NEUTRAL, "waiting for approval")
    case "auth-error":
      return actionBadge("!", DANGER, "pairing rejected")
    default:
      return actionBadge("", NEUTRAL, "not paired")
  }
}

const START_DAEMON = "tabsmith service start"
const DAEMON_DOWN = "The daemon isn't running"

const action = (id, label, variant = "primary") => ({ id, label, variant })

function describeState(kind, status, daemonOffline, error) {
  switch (kind) {
    case "offline":
      return {
        statusLabel: "Unavailable",
        tone: "error",
        headline: "The extension isn't responding",
        primaryAction: action("refresh", "Retry"),
      }
    case "connected":
      return {
        statusLabel: status.activeCommands > 0 ? "Running" : "Connected",
        secondaryAction: action("disconnect", "Disconnect", "secondary"),
      }
    case "paused":
      return { statusLabel: "Disconnected", primaryAction: action("reconnect", "Connect") }
    case "replaced":
      return {
        statusLabel: "Disconnected",
        tone: "caution",
        headline: "A newer connection replaced this one",
        primaryAction: action("reconnect", "Take over"),
      }
    case "reconnecting": {
      const down = daemonOffline || error !== null
      return {
        statusLabel: down ? "Offline" : "Connecting",
        ...(down ? { tone: "caution", headline: DAEMON_DOWN, hintCommand: START_DAEMON } : {}),
        primaryAction: action("reconnect", "Retry"),
        secondaryAction: action("disconnect", "Disconnect", "secondary"),
      }
    }
    case "pairing":
      return {
        statusLabel: "Pairing",
        headline: "Approve in the tab that opened",
        primaryAction: action("connect", "Open it again", "secondary"),
      }
    case "auth-error":
      return {
        statusLabel: "Not paired",
        tone: "error",
        headline: "Pairing rejected",
        detail: error,
        primaryAction: action("connect", "Connect"),
      }
    default:
      return {
        statusLabel: "Not paired",
        ...(daemonOffline
          ? { tone: "caution", headline: DAEMON_DOWN, hintCommand: START_DAEMON }
          : {}),
        primaryAction: action("connect", "Connect"),
      }
  }
}

export function derivePopupModel(status) {
  const kind = deriveStateKind(status)
  const version = normalizeText(status?.version)
  const diskVersion = normalizeText(status?.diskVersion)
  const agentTabs = normalizeAgentTabs(status?.agentTabs)
  const isStale =
    kind === "connected" && version !== null && diskVersion !== null && version !== diskVersion
  return {
    kind,
    browserName: normalizeText(status?.browserName),
    tone: "idle",
    headline: null,
    detail: null,
    hintCommand: null,
    primaryAction: null,
    secondaryAction: null,
    ...describeState(kind, status, status?.daemonReachable === false, normalizeText(status?.error)),
    showPairingCode: ["pairing", "auth-error", "unpaired"].includes(kind),
    showAgentTabs: kind === "connected" || agentTabs.length > 0,
    showUnpair: ["connected", "paused", "replaced", "reconnecting"].includes(kind),
    agentTabs,
    version,
    staleBuild: isStale
      ? {
          headline: `Version ${diskVersion} is ready`,
          action: action("reload-extension", "Reload"),
        }
      : null,
  }
}
