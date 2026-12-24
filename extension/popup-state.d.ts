export type PopupAgentTab = {
  readonly id: number
  readonly windowId?: number
  readonly title: string
  readonly url: string
  readonly active?: boolean
  readonly attached: boolean
  readonly sessionId?: string | null
  readonly keepOpen?: boolean
}

export type PopupNormalizedAgentTab = {
  readonly id: number
  readonly windowId?: number
  readonly title: string
  readonly url: string
  readonly active?: boolean
  readonly attached: boolean
  readonly sessionId: string | null
  readonly keepOpen: boolean
}

export type PopupStatusInput = {
  readonly phase?: string
  readonly paired?: boolean
  readonly connected?: boolean
  readonly paused?: boolean
  readonly browserName?: string | null
  readonly daemonReachable?: boolean | null
  readonly connectedAt?: number | null
  readonly error?: string | null
  readonly bridgePort?: number
  readonly version?: string | null
  readonly diskVersion?: string | null
  readonly agentTabs?: readonly PopupAgentTab[]
  readonly attachedCount?: number
  readonly activeCommands?: number
  readonly lastActivityAt?: number | null
} | null

export type PopupStateKind =
  | "offline"
  | "connected"
  | "paused"
  | "replaced"
  | "reconnecting"
  | "pairing"
  | "auth-error"
  | "unpaired"

export type PopupTone = "connected" | "pairing" | "caution" | "error" | "idle"

export type PopupAction = {
  readonly id: string
  readonly label: string
  readonly variant: "primary" | "secondary"
}

export type PopupStaleBuild = {
  readonly loadedVersion: string
  readonly diskVersion: string
  readonly headline: string
  readonly detail: string
  readonly action: PopupAction
}

export type PopupModel = {
  readonly kind: PopupStateKind
  readonly browserName: string | null
  readonly tone: PopupTone
  readonly pulsing: boolean
  readonly badgeLabel: string
  readonly headline: string | null
  readonly detail: string | null
  readonly hintCommand: string | null
  readonly primaryAction: PopupAction | null
  readonly secondaryAction: PopupAction | null
  readonly showPairingCode: boolean
  readonly showAgentTabs: boolean
  readonly showUnpair: boolean
  readonly agentTabs: readonly PopupNormalizedAgentTab[]
  readonly attachedCount: number
  readonly activityLabel: string | null
  readonly port: number
  readonly version: string | null
  readonly diskVersion: string | null
  readonly staleBuild: PopupStaleBuild | null
}

export type ActionBadgeModel = {
  readonly text: string
  readonly background: string
  readonly color: string
  readonly title: string
}

export declare function formatRelativeTime(
  timestamp: number | null | undefined,
  now?: number,
): string | null
export declare function formatHost(rawUrl: string | null | undefined): string
export declare function getPendingActionLabel(actionId: string, currentLabel?: string): string
export declare function deriveStateKind(status: PopupStatusInput): PopupStateKind
export declare function deriveActionBadge(
  status: PopupStatusInput,
  agentTabCount?: number,
): ActionBadgeModel
export declare function derivePopupModel(status: PopupStatusInput, now?: number): PopupModel
