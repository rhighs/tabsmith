import { Effect } from "effect"
import { bestEffort } from "./best-effort.ts"
import { asPromiseChannel, createBrowserChannel, type PromiseBrowserChannel } from "./channel.ts"
import { bridgePort, EXTENSION_ORIGIN, stateFile, storageFile } from "./config.ts"
import { createFileStorage } from "./storage.ts"

const TOKEN_KEY = "extension-token"

export const logDaemon = (message: string) => console.error(`[tabsmith] ${message}`)

export const createBridgeChannel = async (
  options: { readonly proxyOnly?: boolean; readonly verbose?: boolean } = {},
): Promise<PromiseBrowserChannel> => {
  const storage = createFileStorage(storageFile())
  return asPromiseChannel(
    await Effect.runPromise(
      createBrowserChannel({
        port: bridgePort(),
        extensionOrigin: EXTENSION_ORIGIN,
        stateFile: stateFile(),
        proxyOnly: options.proxyOnly === true,
        location: process.cwd(),
        log: options.verbose === true ? logDaemon : () => {},
        readExtensionToken: async () => {
          const stored = await storage.get(TOKEN_KEY)
          return typeof stored === "string" && stored.length > 0 ? stored : undefined
        },
        onToken: async (value) => {
          await storage.set(TOKEN_KEY, value)
        },
      }),
    ),
  )
}

export async function startDaemon(): Promise<void> {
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
