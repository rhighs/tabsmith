import { describe, expect, test } from "bun:test"
import {
  deriveActionBadge,
  derivePopupModel,
  deriveStateKind,
  formatHost,
  formatRelativeTime,
  getPendingActionLabel,
} from "../extension/popup-state.js"

describe("popup-state", () => {
  test("connected state hides pairing controls and promotes live tabs over redundant CTAs", () => {
    const model = derivePopupModel(
      {
        phase: "connected",
        connected: true,
        paired: true,
        paused: false,
        daemonReachable: true,
        bridgePort: 47389,
        version: "0.4.2",
        agentTabs: [
          { id: 10, title: "Example", url: "https://www.example.com/path", attached: true },
        ],
        attachedCount: 1,
        activeCommands: 0,
        lastActivityAt: 1_000_000,
      },
      1_015_000,
    )

    expect(model.kind).toBe("connected")
    expect(model.tone).toBe("connected")
    expect(model.badgeLabel).toBe("Connected")
    expect(model.headline).toBeNull()
    expect(model.primaryAction).toBeNull()
    expect(model.secondaryAction?.id).toBe("disconnect")
    expect(model.showPairingCode).toBe(false)
    expect(model.showAgentTabs).toBe(true)
    expect(model.showUnpair).toBe(true)
    expect(model.activityLabel).toBe("1 attached")
    expect(model.diskVersion).toBeNull()
    expect(model.staleBuild).toBeNull()
  })

  test("connected state shows running badge and pulsing dot while a command is in flight", () => {
    const model = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      bridgePort: 47389,
      agentTabs: [],
      attachedCount: 0,
      activeCommands: 2,
    })

    expect(model.pulsing).toBe(true)
    expect(model.badgeLabel).toBe("Running")
    expect(model.activityLabel).toBe("Running…")
  })

  test("paused state promotes Reconnect and hides Connect to Tabsmith", () => {
    const model = derivePopupModel({
      phase: "paused",
      connected: false,
      paired: true,
      paused: true,
      bridgePort: 47389,
      agentTabs: [],
    })

    expect(model.kind).toBe("paused")
    expect(model.badgeLabel).toBe("Paused")
    expect(model.primaryAction).toEqual({ id: "reconnect", label: "Reconnect", variant: "primary" })
    expect(model.secondaryAction).toBeNull()
    expect(model.showPairingCode).toBe(false)
    expect(model.showAgentTabs).toBe(false)
    expect(model.showUnpair).toBe(true)
  })

  test("paused state still surfaces leftover agent tabs so the user can close them", () => {
    const model = derivePopupModel({
      phase: "paused",
      connected: false,
      paired: true,
      paused: true,
      bridgePort: 47389,
      agentTabs: [{ id: 1, title: "Docs", url: "https://docs.example.com", attached: false }],
    })

    expect(model.showAgentTabs).toBe(true)
    expect(model.agentTabs).toHaveLength(1)
  })

  test("replaced state offers Take over as primary CTA", () => {
    const model = derivePopupModel({
      phase: "replaced",
      connected: false,
      paired: true,
      paused: true,
      bridgePort: 47389,
      browserName: "rm",
    })

    expect(model.kind).toBe("replaced")
    expect(model.browserName).toBe("rm")
    expect(model.headline).toBe("This browser connected twice")
    expect(model.detail).toBe("The daemon kept the newer connection and closed this one.")
    expect(model.tone).toBe("caution")
    expect(model.badgeLabel).toBe("Replaced")
    expect(model.primaryAction).toEqual({ id: "reconnect", label: "Take over", variant: "primary" })
    expect(model.showPairingCode).toBe(false)
    expect(model.showUnpair).toBe(true)
  })

  test("reconnecting distinguishes active retry from daemon offline", () => {
    const retrying = derivePopupModel({
      phase: "reconnecting",
      connected: false,
      paired: true,
      paused: false,
      daemonReachable: true,
      bridgePort: 47389,
    })
    expect(retrying.badgeLabel).toBe("Connecting")
    expect(retrying.pulsing).toBe(true)
    expect(retrying.hintCommand).toBeNull()

    const offline = derivePopupModel({
      phase: "reconnecting",
      connected: false,
      paired: true,
      paused: false,
      daemonReachable: false,
      error: "bridge unreachable; is tabsmith running?",
      bridgePort: 47389,
    })
    expect(offline.badgeLabel).toBe("Daemon offline")
    expect(offline.pulsing).toBe(false)
    expect(offline.hintCommand).toBe("tabsmith service start")
    expect(offline.primaryAction?.id).toBe("reconnect")
    expect(offline.secondaryAction?.id).toBe("disconnect")
  })

  test("pairing state pulses and surfaces approval tab CTA with pairing code fallback", () => {
    const model = derivePopupModel({
      phase: "pairing",
      connected: false,
      paired: false,
      bridgePort: 47389,
      version: "0.4.2",
      diskVersion: "0.4.3",
      agentTabs: [],
    })

    expect(model.kind).toBe("pairing")
    expect(model.tone).toBe("pairing")
    expect(model.pulsing).toBe(true)
    expect(model.badgeLabel).toBe("Pairing")
    expect(model.headline).toBe("Waiting for approval")
    expect(model.primaryAction).toEqual({
      id: "connect",
      label: "Open approval tab",
      variant: "secondary",
    })
    expect(model.secondaryAction).toBeNull()
    expect(model.showPairingCode).toBe(true)
    expect(model.showAgentTabs).toBe(false)
    expect(model.showUnpair).toBe(false)
    expect(model.staleBuild).toBeNull()
  })

  test("unpaired state shows Connect to Tabsmith and pairing code without unpair clutter", () => {
    const model = derivePopupModel({
      phase: "unpaired",
      connected: false,
      paired: false,
      bridgePort: 47389,
    })

    expect(model.kind).toBe("unpaired")
    expect(model.tone).toBe("idle")
    expect(model.badgeLabel).toBe("Not paired")
    expect(model.hintCommand).toBeNull()
    expect(model.primaryAction).toEqual({
      id: "connect",
      label: "Connect to Tabsmith",
      variant: "primary",
    })
    expect(model.showPairingCode).toBe(true)
    expect(model.showUnpair).toBe(false)
  })

  test("unpaired daemon-offline state warns with start command", () => {
    const model = derivePopupModel({
      phase: "unpaired",
      connected: false,
      paired: false,
      daemonReachable: false,
      bridgePort: 48123,
    })

    expect(model.kind).toBe("unpaired")
    expect(model.tone).toBe("caution")
    expect(model.pulsing).toBe(false)
    expect(model.badgeLabel).toBe("Daemon offline")
    expect(model.headline).toBe("Local daemon unreachable")
    expect(model.detail).toBe("Start the local daemon on 127.0.0.1:48123, then connect.")
    expect(model.hintCommand).toBe("tabsmith service start")
    expect(model.showPairingCode).toBe(true)
    expect(model.showUnpair).toBe(false)
  })

  test("auth-error state exposes rejection reason and falls back cleanly when omitted", () => {
    const withReason = derivePopupModel({
      phase: "error",
      connected: false,
      paired: false,
      error: "invalid token",
      bridgePort: 47389,
    })

    expect(withReason.kind).toBe("auth-error")
    expect(withReason.tone).toBe("error")
    expect(withReason.detail).toBe("invalid token")
    expect(withReason.primaryAction?.id).toBe("connect")
    expect(withReason.showPairingCode).toBe(true)
    expect(withReason.showUnpair).toBe(false)

    const fallback = derivePopupModel({
      phase: "error",
      connected: false,
      paired: false,
      error: "",
      bridgePort: 47389,
    })

    expect(fallback.kind).toBe("auth-error")
    expect(fallback.detail).toBe("This profile's pairing credential is no longer valid.")
  })

  test("null status yields unavailable offline state with Retry and null staleBuild", () => {
    const model = derivePopupModel(null)
    expect(deriveStateKind(null)).toBe("offline")
    expect(model.badgeLabel).toBe("Unavailable")
    expect(model.primaryAction).toEqual({ id: "refresh", label: "Retry", variant: "primary" })
    expect(model.version).toBeNull()
    expect(model.diskVersion).toBeNull()
    expect(model.staleBuild).toBeNull()
  })

  test("staleBuild triggers only when connected with differing non-empty versions", () => {
    const mismatched = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      version: " 0.4.2 ",
      diskVersion: " 0.4.3 ",
      bridgePort: 47389,
    })

    expect(mismatched.version).toBe("0.4.2")
    expect(mismatched.diskVersion).toBe("0.4.3")
    expect(mismatched.staleBuild).toEqual({
      loadedVersion: "0.4.2",
      diskVersion: "0.4.3",
      headline: "Extension build changed",
      detail: "Loaded v0.4.2 · disk v0.4.3",
      action: { id: "reload-extension", label: "Reload", variant: "secondary" },
    })

    const matching = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      version: "0.4.2",
      diskVersion: "0.4.2 ",
    })
    expect(matching.staleBuild).toBeNull()

    const missingDisk = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      version: "0.4.2",
      diskVersion: "   ",
    })
    expect(missingDisk.diskVersion).toBeNull()
    expect(missingDisk.staleBuild).toBeNull()

    const missingLoaded = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      version: "",
      diskVersion: "0.4.3",
    })
    expect(missingLoaded.version).toBeNull()
    expect(missingLoaded.staleBuild).toBeNull()

    const nonConnectedInputs = [
      { phase: "paused", paired: true, paused: true, version: "0.4.2", diskVersion: "0.4.3" },
      { phase: "replaced", paired: true, version: "0.4.2", diskVersion: "0.4.3" },
      { phase: "reconnecting", paired: true, version: "0.4.2", diskVersion: "0.4.3" },
      { phase: "pairing", paired: false, version: "0.4.2", diskVersion: "0.4.3" },
      { phase: "error", paired: false, version: "0.4.2", diskVersion: "0.4.3" },
      { phase: "unpaired", paired: false, version: "0.4.2", diskVersion: "0.4.3" },
      null,
    ]
    for (const input of nonConnectedInputs) {
      expect(derivePopupModel(input).staleBuild).toBeNull()
    }
  })

  test("agentTabs normalizes sessionId and keepOpen metadata across parallel sessions", () => {
    const model = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      agentTabs: [
        {
          id: 101,
          title: "PR Review",
          url: "https://github.com/org/repo/pull/1",
          attached: true,
          sessionId: "  alpha-1  ",
          keepOpen: true,
        },
        {
          id: 102,
          title: "Staging App",
          url: "https://staging.example.com",
          attached: false,
          sessionId: "beta-2",
          keepOpen: false,
        },
        {
          id: 103,
          title: "Blank Session",
          url: "https://example.com",
          attached: false,
          sessionId: "   ",
        },
        {
          id: 104,
          title: "Unscoped Tab",
          url: "https://docs.example.com",
          attached: true,
          sessionId: null,
        },
      ],
    })

    expect(model.agentTabs).toHaveLength(4)
    expect(model.agentTabs[0]?.sessionId).toBe("alpha-1")
    expect(model.agentTabs[0]?.keepOpen).toBe(true)
    expect(model.agentTabs[1]?.sessionId).toBe("beta-2")
    expect(model.agentTabs[1]?.keepOpen).toBe(false)
    expect(model.agentTabs[2]?.sessionId).toBeNull()
    expect(model.agentTabs[2]?.keepOpen).toBe(false)
    expect(model.agentTabs[3]?.sessionId).toBeNull()
    expect(model.agentTabs[3]?.keepOpen).toBe(false)
  })

  test("getPendingActionLabel maps every action and label variant cleanly", () => {
    expect(getPendingActionLabel("connect", "Connect to Tabsmith")).toBe("Opening…")
    expect(getPendingActionLabel("connect", "Open approval tab")).toBe("Opening…")
    expect(getPendingActionLabel("reconnect", "Reconnect")).toBe("Reconnecting…")
    expect(getPendingActionLabel("reconnect")).toBe("Reconnecting…")
    expect(getPendingActionLabel("reconnect", "Take over")).toBe("Taking over…")
    expect(getPendingActionLabel("reconnect", "Retry now")).toBe("Retrying…")
    expect(getPendingActionLabel("disconnect", "Disconnect")).toBe("Disconnecting…")
    expect(getPendingActionLabel("disconnect", "Pause")).toBe("Pausing…")
    expect(getPendingActionLabel("refresh", "Retry")).toBe("Retrying…")
    expect(getPendingActionLabel("reload-extension", "Reload")).toBe("Reloading…")
    expect(getPendingActionLabel("pair", "Pair")).toBe("Pairing…")
    expect(getPendingActionLabel("close-all-tabs", "Close all")).toBe("Closing…")
    expect(getPendingActionLabel("forget", "Confirm unpair")).toBe("Unpairing…")
    expect(getPendingActionLabel("unknown")).toBe("Working…")
  })

  test("action badge mirrors connection state and live agent tab count", () => {
    const idleConnected = deriveActionBadge(
      { phase: "connected", connected: true, paired: true },
      0,
    )
    expect(idleConnected.text).toBe("")
    expect(idleConnected.title).toBe("Tabsmith · Connected")

    const singleTab = deriveActionBadge({ phase: "connected", connected: true, paired: true }, 1)
    expect(singleTab.text).toBe("1")
    expect(singleTab.title).toBe("Tabsmith · Connected (1 agent tab)")

    const activeTabs = deriveActionBadge({ phase: "connected", connected: true, paired: true }, 3)
    expect(activeTabs.text).toBe("3")
    expect(activeTabs.title).toBe("Tabsmith · Connected (3 agent tabs)")

    const cappedTabs = deriveActionBadge({ phase: "connected", connected: true, paired: true }, 120)
    expect(cappedTabs.text).toBe("99+")
    expect(cappedTabs.title).toBe("Tabsmith · Connected (120 agent tabs)")

    const paused = deriveActionBadge({ phase: "paused", paired: true, paused: true }, 0)
    expect(paused.text).toBe("–")

    const replaced = deriveActionBadge({ phase: "replaced", paired: true }, 0)
    expect(replaced.text).toBe("!")
    expect(replaced.title).toBe("Tabsmith · This browser connected twice")

    const reconnecting = deriveActionBadge(
      { phase: "reconnecting", paired: true, daemonReachable: true },
      0,
    )
    expect(reconnecting.text).toBe("…")
    expect(reconnecting.title).toBe("Tabsmith · Connecting")

    const reconnectingOffline = deriveActionBadge(
      { phase: "reconnecting", paired: true, daemonReachable: false },
      0,
    )
    expect(reconnectingOffline.text).toBe("!")
    expect(reconnectingOffline.title).toBe("Tabsmith · Daemon offline")

    const pairing = deriveActionBadge({ phase: "pairing", paired: false }, 0)
    expect(pairing.text).toBe("…")
    expect(pairing.background).toBe("#3d5afe")
    expect(pairing.title).toBe("Tabsmith · Waiting for pairing approval")

    const authError = deriveActionBadge({ phase: "error", paired: false }, 0)
    expect(authError.text).toBe("!")
    expect(authError.background).toBe("#c03838")
    expect(authError.title).toBe("Tabsmith · Authentication error")

    const unpaired = deriveActionBadge({ phase: "unpaired", paired: false }, 0)
    expect(unpaired.text).toBe("")
    expect(unpaired.title).toBe("Tabsmith · Not paired")

    const offline = deriveActionBadge(null, 0)
    expect(offline.text).toBe("")
    expect(offline.title).toBe("Tabsmith · Not paired")
  })

  test("formatting helpers stay concise and resilient", () => {
    expect(formatHost("https://www.github.com/rhighs/tabsmith")).toBe("github.com")
    expect(formatHost("chrome://extensions")).toBe("chrome")
    expect(formatHost("not-a-url")).toBe("")
    expect(formatRelativeTime(10_000, 15_000)).toBe("Active just now")
    expect(formatRelativeTime(10_000, 42_000)).toBe("Active 32s ago")
    expect(formatRelativeTime(0, 180_000)).toBe("Active 3m ago")
    expect(formatRelativeTime(null, 10_000)).toBeNull()
  })
})
