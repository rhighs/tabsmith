import { readFile } from "node:fs/promises"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { isStaleExtension } from "./bridge.ts"
import type { ChannelStatus, PromiseBrowserChannel } from "./channel.ts"
import { type ParsedArgs, stringFlag } from "./cli-args.ts"
import { defaultSessionId, diskExtensionVersion } from "./config.ts"
import { createBridgeChannel } from "./runtime.ts"
import type { ToolResult } from "./tools.ts"
import * as browser from "./tools.ts"

export const openChannel = (
  options: { readonly proxyOnly?: boolean; readonly verbose?: boolean } = {},
): Promise<PromiseBrowserChannel> =>
  createBridgeChannel({
    proxyOnly: options.proxyOnly ?? true,
    verbose: options.verbose === true,
  })

export const sessionFromFlags = (flags: ParsedArgs["flags"]): string | undefined =>
  stringFlag(flags, "session") ?? defaultSessionId()

export const textOf = (result: ToolResult): string =>
  result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")

export const errorOf = (result: ToolResult): string | undefined =>
  typeof result.metadata.error === "string" ? result.metadata.error : undefined

export const printResult = (result: ToolResult, json: boolean): number => {
  const error = errorOf(result)
  if (json) {
    console.log(
      JSON.stringify(
        { ok: error === undefined, ...result.metadata, content: result.content },
        null,
        2,
      ),
    )
    return error === undefined ? 0 : 1
  }
  if (error !== undefined) {
    console.error(`error: ${error}`)
    return 1
  }
  console.log(textOf(result))
  return 0
}

export const failCommand = (message: string): number => {
  console.error(`error: ${message}`)
  return 1
}

export const withTool = async (
  flags: ParsedArgs["flags"],
  action: (state: browser.ToolState) => Promise<ToolResult>,
): Promise<number> => {
  const json = flags.json === true
  const verbose = flags.verbose === true
  const sessionId = sessionFromFlags(flags)
  const channel = await openChannel({ proxyOnly: true, verbose })
  try {
    return printResult(await action({ channel, sessionId }), json)
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

const extensionForMime = (mimeType: string): string =>
  mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png"

const writeOptionalImages = async (
  result: ToolResult,
  flags: ParsedArgs["flags"],
  tabId: number | undefined,
): Promise<string[]> => {
  const images = result.content.filter((part) => part.type === "image")
  if (images.length === 0) {
    return []
  }
  const out = stringFlag(flags, "out")
  if (out === "-") {
    if (images.length > 1) {
      throw new Error("--out - cannot be used with multiple screenshots")
    }
    if (images[0]) {
      process.stdout.write(Buffer.from(images[0].data, "base64"))
      return ["-"]
    }
  }
  const metaTabId = typeof result.metadata.tabId === "number" ? result.metadata.tabId : tabId
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-").replace("T", "-")
  const written: string[] = []
  for (let i = 0; i < images.length; i += 1) {
    const image = images[i]
    if (!image) {
      continue
    }
    const ext = extensionForMime(image.mimeType)
    const fallback =
      images.length === 1
        ? `tabsmith-${metaTabId ?? "tab"}-${stamp}.${ext}`
        : `tabsmith-${i + 1}-${stamp}.${ext}`
    const target =
      out !== undefined && images.length > 1
        ? path.resolve(out.replace(/(\.(?:png|jpe?g|webp))?$/i, `-${i + 1}.${ext}`))
        : path.resolve(out ?? fallback)
    await Bun.write(target, Buffer.from(image.data, "base64"))
    written.push(target)
  }
  return written
}

export const withObservedTool = async (
  flags: ParsedArgs["flags"],
  tabId: number | undefined,
  action: (state: browser.ToolState) => Promise<ToolResult>,
): Promise<number> => {
  const json = flags.json === true
  const verbose = flags.verbose === true
  const sessionId = sessionFromFlags(flags)
  const channel = await openChannel({ proxyOnly: true, verbose })
  try {
    const result = await action({ channel, sessionId })
    if (json) {
      return printResult(result, true)
    }
    const error = errorOf(result)
    if (error !== undefined) {
      return printResult(result, false)
    }
    const written = await writeOptionalImages(result, flags, tabId)
    if (written.length === 1 && written[0] === "-") {
      return 0
    }
    const suffix = written.map((file) => `wrote ${file}`).join("\n")
    console.log(suffix ? `${textOf(result)}\n${suffix}` : textOf(result))
    return 0
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const formatStatusLines = (value: ChannelStatus, diskVersion: string): string[] => {
  const loadedVersion = value.extension?.versionName ?? value.extension?.version
  const stale =
    value.mode !== "unavailable" &&
    value.connected &&
    isStaleExtension(value.extension, diskVersion)
  const lines: string[] = [`mode: ${value.mode}`, `port: ${value.port}`]
  if (value.owner) {
    lines.push(`daemon pid: ${value.owner.pid}`)
  }
  if (value.mode === "unavailable") {
    lines.push("extension: unknown (daemon not running)")
  } else {
    lines.push(`extension: ${value.connected ? "connected" : "not connected"}`)
    lines.push(`paired: ${value.paired ? "yes" : "no"}`)
  }
  if (loadedVersion) {
    lines.push(`extension loaded version: ${loadedVersion}`)
  }
  lines.push(`extension disk version: ${diskVersion}`)
  if (stale) {
    lines.push(
      `stale: loaded ${loadedVersion ?? "unknown"} != disk ${diskVersion}; run tabsmith extension reload or reload at chrome://extensions`,
    )
  }
  if (value.mode === "unavailable") {
    lines.push("hint: start the daemon with tabsmith service start (or tabsmith daemon)")
  } else if (!value.paired) {
    lines.push("hint: run tabsmith pair or click Connect in Tabsmith Browser Bridge")
  } else if (!value.connected) {
    lines.push("hint: check Chrome is open and click Reconnect in Tabsmith Browser Bridge")
  }
  if (value.error) {
    lines.push(`error: ${value.error}`)
  }
  for (const event of value.events.slice(-6)) {
    lines.push(`event: ${event}`)
  }
  return lines
}

export const printStatus = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const channel = await openChannel({ proxyOnly: true, verbose: flags.verbose === true })
  try {
    const value = await channel.status()
    const diskVersion = diskExtensionVersion()
    const loadedVersion = value.extension?.versionName ?? value.extension?.version
    const stale =
      value.mode !== "unavailable" &&
      value.connected &&
      isStaleExtension(value.extension, diskVersion)
    if (json) {
      console.log(
        JSON.stringify(
          {
            ...value,
            diskVersion,
            stale,
            ...(loadedVersion === undefined ? {} : { loadedVersion }),
          },
          null,
          2,
        ),
      )
      return value.connected ? 0 : 1
    }
    for (const line of formatStatusLines(value, diskVersion)) {
      console.log(line)
    }
    return value.connected ? 0 : 1
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const runPair = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const channel = await openChannel({ proxyOnly: false, verbose: flags.verbose === true })
  try {
    const before = await channel.status()
    const initialGen = before.pairGeneration ?? 0
    const { code, expiresAt } = await channel.pair()
    const seconds = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
    console.log(`Pairing code: ${code}`)
    console.log(
      `Valid for ${seconds}s. Open the Tabsmith Browser Bridge extension, paste it, and click Pair.`,
    )
    for (let i = 0; i < seconds; i += 1) {
      const value = await channel.status()
      const currentGen = value.pairGeneration ?? 0
      if (value.connected && value.paired && currentGen > initialGen) {
        console.log("Paired. The extension is connected.")
        return 0
      }
      await Bun.sleep(1000)
    }
    console.error("error: pairing code expired before the extension connected")
    return 1
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const runCopy = async (
  flags: ParsedArgs["flags"],
  tabId: number | undefined,
): Promise<number> => {
  const ref = stringFlag(flags, "ref")
  const selector = stringFlag(flags, "selector")
  if (ref === undefined && selector === undefined) {
    return failCommand("copy needs --ref or --selector")
  }
  const out = stringFlag(flags, "out")
  if (out === undefined) {
    return failCommand("copy needs --out <file> (or explicit --out - for stdout)")
  }
  if (out !== "-") {
    return withTool(flags, (state) => browser.copy(state, { tabId, ref, selector, out }))
  }
  const sessionId = sessionFromFlags(flags)
  const channel = await openChannel({ proxyOnly: true, verbose: flags.verbose === true })
  try {
    const fetched = await browser.copyRaw({ channel, sessionId }, { tabId, ref, selector })
    process.stdout.write(fetched.value)
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`error: cannot copy value: ${message}`)
    return 1
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const reloadExtension = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const channel = await openChannel({ proxyOnly: true, verbose: flags.verbose === true })
  try {
    await channel.request("extension.reload")
    let sawDrop = false
    let reconnected = false
    const deadline = Date.now() + 6_000
    while (Date.now() < deadline) {
      await Bun.sleep(150)
      const current = await channel.status()
      if (!current.connected) {
        sawDrop = true
      } else if (sawDrop) {
        reconnected = true
        break
      }
    }
    if (!reconnected) {
      reconnected = (await channel.status()).connected
    }
    if (json) {
      console.log(JSON.stringify({ ok: true, reconnected }, null, 2))
    } else {
      console.log(
        reconnected
          ? "Reloaded Tabsmith Browser Bridge and reconnected."
          : "Triggered Tabsmith Browser Bridge reload (reconnecting in background).",
      )
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2))
    } else {
      console.error(`error: cannot reload the extension: ${message}`)
    }
    return 1
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const parseJsonSteps = async (
  flags: ParsedArgs["flags"],
): Promise<browser.BatchStepInput[]> => {
  const file = stringFlag(flags, "file")
  const raw =
    file !== undefined
      ? file === "-"
        ? await new Response(Bun.stdin.stream()).text()
        : await readFile(path.resolve(file), "utf8")
      : stringFlag(flags, "steps")
  if (raw === undefined) {
    throw new Error("batch needs --steps <json> or --file <path|->")
  }
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) {
    throw new Error("batch steps must be a JSON array")
  }
  return parsed as browser.BatchStepInput[]
}

export const parseFillFields = (
  flags: ParsedArgs["flags"],
  positionals: readonly string[],
): browser.FillFieldInput[] => {
  const raw = stringFlag(flags, "fields")
  if (raw !== undefined) {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      throw new Error("fill --fields must be a JSON array")
    }
    return parsed as browser.FillFieldInput[]
  }
  if (positionals.length === 0) {
    throw new Error("fill needs --fields <json> or target=value pairs")
  }
  return positionals.map((entry) => {
    const idx = entry.indexOf("=")
    if (idx <= 0) {
      throw new Error(`fill argument must be target=value: ${entry}`)
    }
    return { target: entry.slice(0, idx), value: entry.slice(idx + 1) }
  })
}
