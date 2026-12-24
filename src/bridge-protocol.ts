export type ExtensionInfo = {
  readonly version?: string
  readonly versionName?: string
  readonly browser?: string
  readonly capabilities?: readonly string[]
}

export type BrowserRecord = {
  readonly name: string
  readonly token: string
  readonly pairedAt: number
  readonly installId?: string
}

export type BrowserStatus = {
  readonly name: string
  readonly connected: boolean
  readonly pairedAt: number
  readonly extension?: ExtensionInfo
}

export const BROWSER_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

export const BROWSER_NAME_RULE =
  "a browser name is 1 to 32 lowercase letters, digits or hyphens and starts with a letter or digit"

export const BROWSER_LABELS: ReadonlySet<string> = new Set([
  "chrome",
  "brave",
  "edge",
  "arc",
  "chromium",
])

const MAX_INSTALL_ID_LENGTH = 64

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"

export const isBrowserName = (value: unknown): value is string =>
  typeof value === "string" && BROWSER_NAME.test(value)

export const isInstallId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_INSTALL_ID_LENGTH

export const parseExtensionInfo = (value: unknown): ExtensionInfo | undefined => {
  if (!isRecord(value)) {
    return
  }
  return {
    ...(typeof value.version === "string" ? { version: value.version } : {}),
    ...(typeof value.versionName === "string" ? { versionName: value.versionName } : {}),
    ...(typeof value.browser === "string" ? { browser: value.browser } : {}),
    ...(Array.isArray(value.capabilities)
      ? {
          capabilities: value.capabilities.filter(
            (item): item is string => typeof item === "string",
          ),
        }
      : {}),
  }
}

export const FORWARDABLE: ReadonlySet<string> = new Set([
  "tabs.list",
  "tabs.open",
  "tabs.close",
  "tabs.group",
  "tabs.activate",
  "session.close",
  "page.snapshot",
  "page.pointer",
  "page.scroll",
  "page.key",
  "page.upload",
  "page.batch",
  "page.fill",
  "page.text",
  "page.eval",
  "page.viewport",
  "page.navigate",
  "page.screenshot",
  "page.copy",
  "page.dialog",
  "page.console",
  "page.network",
  "page.networkBody",
  "extension.reload",
])

export const SAFE_RETRY_METHODS: ReadonlySet<string> = new Set([
  "tabs.list",
  "page.snapshot",
  "page.text",
  "page.screenshot",
  "page.console",
  "page.network",
  "page.networkBody",
])

export const EXTENSION_CAPABILITIES = [
  "page.text",
  "page.navigate",
  "page.pointer.selector",
  "page.screenshot",
] as const

export const isStaleExtension = (
  extension: ExtensionInfo | undefined,
  diskVersion?: string,
): boolean => {
  if (extension === undefined) {
    return false
  }
  if (EXTENSION_CAPABILITIES.some((cap) => !extension.capabilities?.includes(cap))) {
    return true
  }
  if (diskVersion !== undefined) {
    const loaded = extension.versionName ?? extension.version
    if (loaded !== undefined && loaded !== diskVersion) {
      return true
    }
  }
  return false
}

export const STALE_FAILURE = /unknown method|before initialization/

export const requiredCapability = (method: string, params: unknown): string | undefined => {
  if (method === "page.text") {
    return "page.text"
  }
  if (method === "page.navigate") {
    return "page.navigate"
  }
  if (method === "page.screenshot") {
    return "page.screenshot"
  }
  if (method !== "page.pointer" || !params || typeof params !== "object") {
    return
  }
  if (
    "x" in params &&
    typeof params.x === "number" &&
    "y" in params &&
    typeof params.y === "number"
  ) {
    return
  }
  if ("ref" in params && typeof params.ref === "string") {
    return
  }
  if ("selector" in params && typeof params.selector === "string") {
    return "page.pointer.selector"
  }
}

export const staleExtensionError = (
  capability: string,
  extension: ExtensionInfo | undefined,
): Error => {
  const version = extension?.version ? ` (${extension.version})` : ""
  return new Error(
    `browser bridge: loaded unpacked extension${version} is stale or did not finish its capability handshake; reload Tabsmith Browser Bridge from the extension directory, then reconnect (missing ${capability})`,
  )
}
