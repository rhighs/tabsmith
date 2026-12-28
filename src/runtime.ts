import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { bestEffort } from "./best-effort.ts"
import { asPromiseChannel, createBrowserChannel, type ManagedBrowserChannel } from "./channel.ts"
import { bridgePort, EXTENSION_ORIGINS, stateFile, storageFile } from "./config.ts"
import { createFileStorage } from "./storage.ts"

const BROWSERS_KEY = "browsers"

const LEGACY_TOKEN_KEY = "extension-token"

export const logDaemon = (message: string) => console.error(`[tabsmith] ${message}`)

export const createBridgeChannel = async (
  options: {
    readonly proxyOnly?: boolean
    readonly verbose?: boolean
    readonly browser?: string
  } = {},
): Promise<ManagedBrowserChannel> => {
  const storage = createFileStorage(storageFile())
  return asPromiseChannel(
    await Effect.runPromise(
      createBrowserChannel({
        port: bridgePort(),
        extensionOrigins: EXTENSION_ORIGINS,
        stateFile: stateFile(),
        proxyOnly: options.proxyOnly === true,
        location: process.cwd(),
        ...(options.browser === undefined ? {} : { browser: options.browser }),
        log: options.verbose === true ? logDaemon : () => {},
        readExtensionToken: async () => {
          const stored = await storage.get(LEGACY_TOKEN_KEY)
          return typeof stored === "string" && stored.length > 0 ? stored : undefined
        },
        readBrowsers: () => storage.get(BROWSERS_KEY),
        onBrowsers: async (browsers) => {
          await storage.set(BROWSERS_KEY, browsers)
          await storage.remove(LEGACY_TOKEN_KEY)
        },
      }),
    ),
  )
}

export const applyDaemonEnvFile = (file: string): void => {
  const raw = readFileSync(file, "utf8")
  const parsed: unknown = JSON.parse(raw)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (
      key.startsWith("TABSMITH_") &&
      typeof value === "string" &&
      process.env[key] === undefined
    ) {
      process.env[key] = value
    }
  }
}

export async function startDaemon(
  options: { readonly envFile?: string | undefined } = {},
): Promise<void> {
  if (options.envFile !== undefined) {
    applyDaemonEnvFile(options.envFile)
  }
  const channel = await createBridgeChannel({ proxyOnly: false, verbose: true })
  if (channel.mode !== "owner") {
    const current = await channel.status()
    const detail =
      current.mode === "proxy" && current.owner
        ? `bridge already owned by pid ${current.owner.pid} on 127.0.0.1:${current.port}`
        : (current.error ?? `cannot bind 127.0.0.1:${bridgePort()}`)
    logDaemon(`daemon exiting: ${detail}`)
    await bestEffort("releasing the browser bridge", () => channel.stop())
    process.exit(1)
  }
  const current = await channel.status()
  logDaemon(`bridge daemon ready on 127.0.0.1:${current.port}`)

  let closing = false
  const shutdown = async () => {
    if (closing) {
      return
    }
    closing = true
    await bestEffort("stopping the browser bridge", () => channel.stop())
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
}
