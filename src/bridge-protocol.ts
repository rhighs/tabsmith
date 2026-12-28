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
  "vivaldi",
  "opera",
  "dia",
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

const POINTER_BY_SELECTOR = "page.pointer.selector"

const ALWAYS_SENT = "extension.reload"

export const EXTENSION_CAPABILITIES: readonly string[] = [...FORWARDABLE, POINTER_BY_SELECTOR]

export const missingCapability = (
  required: readonly string[],
  extension: ExtensionInfo | undefined,
): string | undefined =>
  required.find((capability) => !extension?.capabilities?.includes(capability))

export const isStaleExtension = (
  extension: ExtensionInfo | undefined,
  diskVersion?: string,
): boolean => {
  if (extension === undefined) {
    return false
  }
  if (missingCapability(EXTENSION_CAPABILITIES, extension) !== undefined) {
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

const pointsBySelector = (params: unknown): boolean => {
  if (!isRecord(params) || typeof params.selector !== "string") {
    return false
  }
  const hasPoint = typeof params.x === "number" && typeof params.y === "number"
  return !hasPoint && typeof params.ref !== "string"
}

export const requiredCapabilities = (method: string, params: unknown): readonly string[] => {
  if (!FORWARDABLE.has(method) || method === ALWAYS_SENT) {
    return []
  }
  if (method === "page.pointer" && pointsBySelector(params)) {
    return [method, POINTER_BY_SELECTOR]
  }
  return [method]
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
