import { describe, expect, test } from "bun:test"
import {
  deriveActionBadge,
  derivePopupModel,
  deriveStateKind,
  formatHost,
  getPendingActionLabel,
} from "../extension/popup-state.js"

describe("popup-state", () => {
  test("connected state hides pairing controls and shows the live tabs", () => {
    const model = derivePopupModel({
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
      activeCommands: 0,
    })

    expect(model.kind).toBe("connected")
    expect(model.tone).toBe("idle")
    expect(model.statusLabel).toBe("Connected")
    expect(model.headline).toBeNull()
    expect(model.primaryAction).toBeNull()
    expect(model.secondaryAction?.id).toBe("disconnect")
    expect(model.showPairingCode).toBe(false)
    expect(model.showAgentTabs).toBe(true)
    expect(model.showUnpair).toBe(true)
    expect(model.staleBuild).toBeNull()
  })

  test("connected state says Running while a command is in flight", () => {
    const model = derivePopupModel({
      phase: "connected",
      connected: true,
      paired: true,
      bridgePort: 47389,
      agentTabs: [],
      activeCommands: 2,
    })
    expect(model.statusLabel).toBe("Running")
  })

  test("paused state offers Connect without the pairing code", () => {
    const model = derivePopupModel({
      phase: "paused",
      connected: false,
      paired: true,
      paused: true,
      bridgePort: 47389,
      agentTabs: [],
    })

    expect(model.kind).toBe("paused")
    expect(model.statusLabel).toBe("Disconnected")
    expect(model.primaryAction).toEqual({ id: "reconnect", label: "Connect", variant: "primary" })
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
    expect(model.headline).toBe("A newer connection replaced this one")
    expect(model.tone).toBe("caution")
    expect(model.statusLabel).toBe("Disconnected")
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
    expect(retrying.statusLabel).toBe("Connecting")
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
    expect(offline.statusLabel).toBe("Offline")
    expect(offline.headline).toBe("The daemon isn't running")
    expect(offline.hintCommand).toBe("tabsmith service start")
    expect(offline.primaryAction?.id).toBe("reconnect")
    expect(offline.secondaryAction?.id).toBe("disconnect")
  })

  test("pairing state can open the approval tab again or take a pairing code", () => {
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
    expect(model.tone).toBe("idle")
    expect(model.statusLabel).toBe("Pairing")
    expect(model.headline).toBe("Approve in the tab that opened")
    expect(model.primaryAction).toEqual({
      id: "connect",
      label: "Open it again",
      variant: "secondary",
    })
    expect(model.secondaryAction).toBeNull()
    expect(model.showPairingCode).toBe(true)
    expect(model.showAgentTabs).toBe(false)
    expect(model.showUnpair).toBe(false)
    expect(model.staleBuild).toBeNull()
  })

  test("unpaired state shows Connect and the pairing code, with nothing to unpair", () => {
    const model = derivePopupModel({
      phase: "unpaired",
      connected: false,
      paired: false,
      bridgePort: 47389,
    })

    expect(model.kind).toBe("unpaired")
    expect(model.tone).toBe("idle")
    expect(model.statusLabel).toBe("Not paired")
    expect(model.hintCommand).toBeNull()
    expect(model.primaryAction).toEqual({
      id: "connect",
      label: "Connect",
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
    expect(model.statusLabel).toBe("Not paired")
    expect(model.headline).toBe("The daemon isn't running")
    expect(model.hintCommand).toBe("tabsmith service start")
    expect(model.showPairingCode).toBe(true)
    expect(model.showUnpair).toBe(false)
  })

  test("auth-error state shows the rejection reason when there is one", () => {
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
    expect(fallback.headline).toBe("Pairing rejected")
    expect(fallback.detail).toBeNull()
  })

  test("null status yields unavailable offline state with Retry and null staleBuild", () => {
    const model = derivePopupModel(null)
    expect(deriveStateKind(null)).toBe("offline")
    expect(model.statusLabel).toBe("Unavailable")
    expect(model.primaryAction).toEqual({ id: "refresh", label: "Retry", variant: "primary" })
    expect(model.version).toBeNull()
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
    expect(mismatched.staleBuild).toEqual({
      headline: "Version 0.4.3 is ready",
      action: { id: "reload-extension", label: "Reload", variant: "primary" },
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

  test("a pending action says what is happening", () => {
    expect(getPendingActionLabel("connect")).toBe("Opening")
    expect(getPendingActionLabel("reconnect")).toBe("Connecting")
    expect(getPendingActionLabel("disconnect")).toBe("Disconnecting")
    expect(getPendingActionLabel("unknown")).toBe("Working")
  })

  test("action badge mirrors connection state and live agent tab count", () => {
    const connected = { phase: "connected", connected: true, paired: true }
    const cases: ReadonlyArray<
      readonly [Parameters<typeof deriveActionBadge>[0], number, string, string, string]
    > = [
      [connected, 0, "", "#0a0a0a", "Tabsmith: connected"],
      [connected, 1, "1", "#0a0a0a", "Tabsmith: 1 agent tab"],
      [connected, 3, "3", "#0a0a0a", "Tabsmith: 3 agent tabs"],
      [connected, 120, "99+", "#0a0a0a", "Tabsmith: 120 agent tabs"],
      [{ phase: "paused", paired: true }, 0, "off", "#0a0a0a", "Tabsmith: disconnected"],
      [
        { phase: "replaced", paired: true },
        0,
        "!",
        "#b45309",
        "Tabsmith: replaced by a newer connection",
      ],
      [{ phase: "reconnecting", paired: true }, 0, "...", "#0a0a0a", "Tabsmith: connecting"],
      [
        { phase: "reconnecting", paired: true, daemonReachable: false },
        0,
        "!",
        "#b45309",
        "Tabsmith: daemon offline",
      ],
      [{ phase: "pairing" }, 0, "...", "#0a0a0a", "Tabsmith: waiting for approval"],
      [{ phase: "error" }, 0, "!", "#c03838", "Tabsmith: pairing rejected"],
      [{ phase: "unpaired" }, 0, "", "#0a0a0a", "Tabsmith: not paired"],
      [null, 0, "", "#0a0a0a", "Tabsmith: not paired"],
    ]
    for (const [status, tabs, text, background, title] of cases) {
      expect(deriveActionBadge(status, tabs)).toEqual({
        text,
        background,
        color: "#ffffff",
        title,
      })
    }
  })

  test("a tab shows the host of its address", () => {
    expect(formatHost("https://www.github.com/rhighs/tabsmith")).toBe("github.com")
    expect(formatHost("chrome://extensions")).toBe("chrome")
    expect(formatHost("not-a-url")).toBe("")
  })
})
