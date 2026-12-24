export function formatRelativeTime(timestamp, now = Date.now()) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return null
  }
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000))
  if (diffSec < 10) {
    return "Active just now"
  }
  if (diffSec < 60) {
    return `Active ${diffSec}s ago`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `Active ${diffMin}m ago`
  }
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) {
    return `Active ${diffHr}h ago`
  }
  return `Active ${Math.floor(diffHr / 24)}d ago`
}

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

export function getPendingActionLabel(actionId, currentLabel = "") {
  const normalized = typeof currentLabel === "string" ? currentLabel.trim().toLowerCase() : ""
  switch (actionId) {
    case "connect":
      return "Opening…"
    case "reconnect":
      if (normalized === "take over") {
        return "Taking over…"
      }
      if (normalized.startsWith("retry")) {
        return "Retrying…"
      }
      return "Reconnecting…"
    case "disconnect":
      if (normalized === "pause") {
        return "Pausing…"
      }
      return "Disconnecting…"
    case "refresh":
      return "Retrying…"
    case "reload-extension":
      return "Reloading…"
    case "pair":
      return "Pairing…"
    case "close-all-tabs":
      return "Closing…"
    case "forget":
      return "Unpairing…"
    default:
      return "Working…"
  }
}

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

export function deriveActionBadge(status, agentTabCount = 0) {
  const kind = deriveStateKind(status)
  const daemonOffline = status?.daemonReachable === false || Boolean(status?.error)
  switch (kind) {
    case "connected":
      if (agentTabCount > 0) {
        return {
          text: String(agentTabCount > 99 ? "99+" : agentTabCount),
          background: "#126e44",
          color: "#ffffff",
          title: `Tabsmith · Connected (${agentTabCount} agent tab${agentTabCount === 1 ? "" : "s"})`,
        }
      }
      return {
        text: "",
        background: "#126e44",
        color: "#ffffff",
        title: "Tabsmith · Connected",
      }
    case "paused":
      return {
        text: "–",
        background: "#52525b",
        color: "#ffffff",
        title: "Tabsmith · Paused",
      }
    case "reconnecting":
      return {
        text: daemonOffline ? "!" : "…",
        background: "#b45309",
        color: "#ffffff",
        title: daemonOffline ? "Tabsmith · Daemon offline" : "Tabsmith · Connecting",
      }
    case "replaced":
      return {
        text: "!",
        background: "#b45309",
        color: "#ffffff",
        title: "Tabsmith · This browser connected twice",
      }
    case "pairing":
      return {
        text: "…",
        background: "#3d5afe",
        color: "#ffffff",
        title: "Tabsmith · Waiting for pairing approval",
      }
    case "auth-error":
      return {
        text: "!",
        background: "#c03838",
        color: "#ffffff",
        title: "Tabsmith · Authentication error",
      }
    default:
      return {
        text: "",
        background: "#52525b",
        color: "#ffffff",
        title: "Tabsmith · Not paired",
      }
  }
}

export function derivePopupModel(status, now = Date.now()) {
  const kind = deriveStateKind(status)
  const port = typeof status?.bridgePort === "number" ? status.bridgePort : 47389
  const version = normalizeText(status?.version)
  const diskVersion = normalizeText(status?.diskVersion)
  const browserName = normalizeText(status?.browserName)
  const agentTabs = normalizeAgentTabs(status?.agentTabs)
  const attachedCount = typeof status?.attachedCount === "number" ? status.attachedCount : 0
  const activeCommands = typeof status?.activeCommands === "number" ? status.activeCommands : 0
  const daemonOffline = status?.daemonReachable === false
  const errorText =
    typeof status?.error === "string" && status.error.length > 0 ? status.error : null
  const staleBuild =
    kind === "connected" && version !== null && diskVersion !== null && version !== diskVersion
      ? {
          loadedVersion: version,
          diskVersion,
          headline: "Extension build changed",
          detail: `Loaded v${version} · disk v${diskVersion}`,
          action: { id: "reload-extension", label: "Reload", variant: "secondary" },
        }
      : null

  if (kind === "offline") {
    return {
      kind,
      browserName,
      tone: "error",
      pulsing: false,
      badgeLabel: "Unavailable",
      headline: "Extension worker unavailable",
      detail: "Reopen this popup or retry waking the background worker.",
      hintCommand: null,
      primaryAction: { id: "refresh", label: "Retry", variant: "primary" },
      secondaryAction: null,
      showPairingCode: false,
      showAgentTabs: false,
      showUnpair: false,
      agentTabs: [],
      attachedCount: 0,
      activityLabel: null,
      port,
      version: null,
      diskVersion: null,
      staleBuild: null,
    }
  }

  if (kind === "connected") {
    const activityLabel =
      activeCommands > 0
        ? "Running…"
        : attachedCount > 0
          ? `${attachedCount} attached`
          : (formatRelativeTime(status.lastActivityAt, now) ?? "Ready")
    return {
      kind,
      browserName,
      tone: "connected",
      pulsing: activeCommands > 0,
      badgeLabel: activeCommands > 0 ? "Running" : "Connected",
      headline: null,
      detail: null,
      hintCommand: null,
      primaryAction: null,
      secondaryAction: { id: "disconnect", label: "Disconnect", variant: "secondary" },
      showPairingCode: false,
      showAgentTabs: true,
      showUnpair: true,
      agentTabs,
      attachedCount,
      activityLabel,
      port,
      version,
      diskVersion,
      staleBuild,
    }
  }

  if (kind === "paused") {
    return {
      kind,
      browserName,
      tone: "idle",
      pulsing: false,
      badgeLabel: "Paused",
      headline: "Bridge paused",
      detail: "Local agents cannot reach this browser profile until you reconnect.",
      hintCommand: null,
      primaryAction: { id: "reconnect", label: "Reconnect", variant: "primary" },
      secondaryAction: null,
      showPairingCode: false,
      showAgentTabs: agentTabs.length > 0,
      showUnpair: true,
      agentTabs,
      attachedCount,
      activityLabel: null,
      port,
      version,
      diskVersion,
      staleBuild: null,
    }
  }

  if (kind === "replaced") {
    return {
      kind,
      browserName,
      tone: "caution",
      pulsing: false,
      badgeLabel: "Replaced",
      headline: "This browser connected twice",
      detail: "The daemon kept the newer connection and closed this one.",
      hintCommand: null,
      primaryAction: { id: "reconnect", label: "Take over", variant: "primary" },
      secondaryAction: null,
      showPairingCode: false,
      showAgentTabs: agentTabs.length > 0,
      showUnpair: true,
      agentTabs,
      attachedCount,
      activityLabel: null,
      port,
      version,
      diskVersion,
      staleBuild: null,
    }
  }

  if (kind === "reconnecting") {
    const unreachable = daemonOffline || Boolean(errorText)
    return {
      kind,
      browserName,
      tone: "caution",
      pulsing: !unreachable,
      badgeLabel: unreachable ? "Daemon offline" : "Connecting",
      headline: unreachable ? "Local daemon unreachable" : "Connecting to daemon…",
      detail: unreachable
        ? `No response on 127.0.0.1:${port}.`
        : `Reconnecting to 127.0.0.1:${port}.`,
      hintCommand: unreachable ? "tabsmith service start" : null,
      primaryAction: { id: "reconnect", label: "Retry now", variant: "primary" },
      secondaryAction: { id: "disconnect", label: "Pause", variant: "secondary" },
      showPairingCode: false,
      showAgentTabs: agentTabs.length > 0,
      showUnpair: true,
      agentTabs,
      attachedCount,
      activityLabel: null,
      port,
      version,
      diskVersion,
      staleBuild: null,
    }
  }

  if (kind === "pairing") {
    return {
      kind,
      browserName,
      tone: "pairing",
      pulsing: true,
      badgeLabel: "Pairing",
      headline: "Waiting for approval",
      detail: "Approve this browser profile in the Tabsmith tab that opened.",
      hintCommand: null,
      primaryAction: { id: "connect", label: "Open approval tab", variant: "secondary" },
      secondaryAction: null,
      showPairingCode: true,
      showAgentTabs: agentTabs.length > 0,
      showUnpair: false,
      agentTabs,
      attachedCount,
      activityLabel: null,
      port,
      version,
      diskVersion,
      staleBuild: null,
    }
  }

  if (kind === "auth-error") {
    return {
      kind,
      browserName,
      tone: "error",
      pulsing: false,
      badgeLabel: "Auth error",
      headline: "Pairing rejected",
      detail: errorText ?? "This profile's pairing credential is no longer valid.",
      hintCommand: null,
      primaryAction: { id: "connect", label: "Connect to Tabsmith", variant: "primary" },
      secondaryAction: null,
      showPairingCode: true,
      showAgentTabs: agentTabs.length > 0,
      showUnpair: false,
      agentTabs,
      attachedCount,
      activityLabel: null,
      port,
      version,
      diskVersion,
      staleBuild: null,
    }
  }

  return {
    kind: "unpaired",
    browserName,
    tone: daemonOffline ? "caution" : "idle",
    pulsing: false,
    badgeLabel: daemonOffline ? "Daemon offline" : "Not paired",
    headline: daemonOffline ? "Local daemon unreachable" : "Not connected to Tabsmith",
    detail: daemonOffline
      ? `Start the local daemon on 127.0.0.1:${port}, then connect.`
      : "Approve this browser profile to let local CLI agents drive tabs.",
    hintCommand: daemonOffline ? "tabsmith service start" : null,
    primaryAction: { id: "connect", label: "Connect to Tabsmith", variant: "primary" },
    secondaryAction: null,
    showPairingCode: true,
    showAgentTabs: agentTabs.length > 0,
    showUnpair: false,
    agentTabs,
    attachedCount,
    activityLabel: null,
    port,
    version,
    diskVersion,
    staleBuild: null,
  }
}
