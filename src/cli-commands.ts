import { readFile } from "node:fs/promises"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { type BrowserStatus, type ExtensionInfo, isStaleExtension } from "./bridge.ts"
import { BROWSER_NAME_RULE, isBrowserName } from "./bridge-protocol.ts"
import { type ChannelStatus, type ManagedBrowserChannel, oldDaemonMessage } from "./channel.ts"
import { type ParsedArgs, stringFlag } from "./cli-args.ts"
import { defaultBrowser, defaultSessionId, diskExtensionVersion } from "./config.ts"
import { createBridgeChannel } from "./runtime.ts"
import type { ToolResult } from "./tools.ts"
import * as browser from "./tools.ts"

const validName = (name: string | undefined): string | undefined => {
  if (name !== undefined && !isBrowserName(name)) {
    throw new Error(`invalid browser name "${name}": ${BROWSER_NAME_RULE}`)
  }
  return name
}

export const browserFromFlags = (flags: ParsedArgs["flags"]): string | undefined =>
  validName(stringFlag(flags, "browser") ?? defaultBrowser())

export const openChannel = async (
  flags: ParsedArgs["flags"],
  options: { readonly proxyOnly?: boolean } = {},
): Promise<ManagedBrowserChannel> => {
  const name = browserFromFlags(flags)
  return createBridgeChannel({
    proxyOnly: options.proxyOnly ?? true,
    verbose: flags.verbose === true,
    ...(name === undefined ? {} : { browser: name }),
  })
}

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

export const failWith = (message: string, json: boolean): number => {
  if (!json) {
    return failCommand(message)
  }
  console.log(JSON.stringify({ ok: false, error: message }, null, 2))
  return 1
}

export const withTool = async (
  flags: ParsedArgs["flags"],
  action: (state: browser.ToolState) => Promise<ToolResult>,
): Promise<number> => {
  const json = flags.json === true
  const sessionId = sessionFromFlags(flags)
  const channel = await openChannel(flags)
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
  const sessionId = sessionFromFlags(flags)
  const channel = await openChannel(flags)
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

export const loadedVersionOf = (extension: ExtensionInfo | undefined): string | undefined =>
  extension?.versionName ?? extension?.version

export const staleDetail = (loadedVersion: string | undefined, diskVersion: string): string =>
  loadedVersion === diskVersion
    ? `loaded an older build of ${diskVersion}`
    : `loaded ${loadedVersion ?? "unknown"}, disk ${diskVersion}`

const isStale = (
  entry: { readonly connected: boolean; readonly extension?: ExtensionInfo | undefined },
  diskVersion: string,
): boolean => entry.connected && isStaleExtension(entry.extension, diskVersion)

export const hasSeveralBrowsers = (status: ChannelStatus): boolean =>
  (status.browsers?.length ?? 0) > 1

export const shownBrowsers = (
  status: ChannelStatus,
  name: string | undefined,
): readonly BrowserStatus[] =>
  (status.browsers ?? []).filter((entry) => name === undefined || entry.name === name)

export const unknownBrowser = (
  status: ChannelStatus,
  name: string | undefined,
): string | undefined => {
  if (name === undefined || status.mode === "unavailable") {
    return
  }
  if (status.browsers === undefined) {
    return oldDaemonMessage(status.port)
  }
  if (shownBrowsers(status, name).length > 0) {
    return
  }
  const known = status.browsers.map((entry) => entry.name).join(", ")
  return `no paired browser is named ${name}; ${known ? `paired browsers: ${known}` : "run tabsmith pair to pair one"}`
}

export const browserHealth = (
  entry: BrowserStatus,
  diskVersion: string,
): { readonly ok: boolean; readonly detail: string } => {
  if (!entry.connected) {
    return {
      ok: false,
      detail: `paired but not connected; open ${entry.name} and click Reconnect in Tabsmith Browser Bridge`,
    }
  }
  const loadedVersion = loadedVersionOf(entry.extension)
  if (isStale(entry, diskVersion)) {
    return {
      ok: false,
      detail: `stale extension (${staleDetail(loadedVersion, diskVersion)}); run tabsmith extension reload --browser ${entry.name}`,
    }
  }
  return {
    ok: true,
    detail: `connected (${loadedVersion === undefined ? "version unknown" : `v${loadedVersion}`})`,
  }
}

const extensionLines = (value: ChannelStatus, diskVersion: string): string[] => {
  const loadedVersion = loadedVersionOf(value.extension)
  const lines: string[] = []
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
  if (isStale(value, diskVersion)) {
    lines.push(
      `stale: ${staleDetail(loadedVersion, diskVersion)}; run tabsmith extension reload or reload at chrome://extensions`,
    )
  }
  if (value.mode === "unavailable") {
    lines.push("hint: start the daemon with tabsmith service start (or tabsmith daemon)")
  } else if (!value.paired) {
    lines.push("hint: run tabsmith pair or click Connect in Tabsmith Browser Bridge")
  } else if (!value.connected) {
    lines.push("hint: check Chrome is open and click Reconnect in Tabsmith Browser Bridge")
  }
  return lines
}

export const formatStatusLines = (
  value: ChannelStatus,
  diskVersion: string,
  name?: string,
): string[] => {
  const lines: string[] = [`mode: ${value.mode}`, `port: ${value.port}`]
  if (value.owner) {
    lines.push(`daemon pid: ${value.owner.pid}`)
  }
  if (hasSeveralBrowsers(value)) {
    lines.push(`extension disk version: ${diskVersion}`)
    for (const entry of shownBrowsers(value, name)) {
      lines.push(`browser ${entry.name}: ${browserHealth(entry, diskVersion).detail}`)
    }
  } else {
    lines.push(...extensionLines(value, diskVersion))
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
  const name = browserFromFlags(flags)
  const channel = await openChannel(flags)
  try {
    const value = await channel.status()
    const diskVersion = diskExtensionVersion()
    const unknown = unknownBrowser(value, name)
    if (unknown !== undefined) {
      return failWith(unknown, json)
    }
    const named = name === undefined ? undefined : shownBrowsers(value, name)[0]
    const shown = named
      ? { ...value, connected: named.connected, extension: named.extension, browsers: [named] }
      : value
    if (json) {
      const browsers = shown.browsers?.map((entry) => ({
        ...entry,
        stale: isStale(entry, diskVersion),
      }))
      console.log(
        JSON.stringify(
          {
            ...shown,
            browsers,
            diskVersion,
            stale: browsers?.some((entry) => entry.stale) ?? isStale(shown, diskVersion),
            loadedVersion: loadedVersionOf(shown.extension),
          },
          null,
          2,
        ),
      )
      return shown.connected ? 0 : 1
    }
    for (const line of formatStatusLines(value, diskVersion, name)) {
      console.log(line)
    }
    return shown.connected ? 0 : 1
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

const describeBrowser = (entry: BrowserStatus, diskVersion: string) => ({
  name: entry.name,
  connected: entry.connected,
  pairedAt: entry.pairedAt,
  browser: entry.extension?.browser,
  loadedVersion: loadedVersionOf(entry.extension),
  stale: isStale(entry, diskVersion),
})

export const listBrowsers = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const channel = await openChannel(flags)
  try {
    const value = await channel.status()
    if (value.mode === "unavailable") {
      return failWith(
        `${value.error ?? "no running bridge daemon"}; start it with tabsmith service start or tabsmith daemon`,
        json,
      )
    }
    if (value.browsers === undefined) {
      return failWith(value.error ?? oldDaemonMessage(value.port), json)
    }
    const diskVersion = diskExtensionVersion()
    const rows = value.browsers.map((entry) => describeBrowser(entry, diskVersion))
    if (json) {
      console.log(JSON.stringify({ ok: true, browsers: rows }, null, 2))
      return 0
    }
    if (rows.length === 0) {
      console.log("No browser is paired. Run tabsmith pair to pair one.")
    }
    for (const row of rows) {
      const version = row.loadedVersion === undefined ? [] : [`v${row.loadedVersion}`]
      const stale = row.stale ? [`stale (${staleDetail(row.loadedVersion, diskVersion)})`] : []
      const parts = [row.connected ? "connected" : "not connected", ...version, ...stale]
      console.log(`${row.name}: ${[...parts, ...(row.browser ? [row.browser] : [])].join(", ")}`)
    }
    return 0
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

export const removeBrowser = async (flags: ParsedArgs["flags"], name: string): Promise<number> => {
  const json = flags.json === true
  const channel = await openChannel(flags)
  try {
    await channel.unpair(name)
    console.log(json ? JSON.stringify({ ok: true, browser: name }, null, 2) : `Unpaired ${name}.`)
    return 0
  } catch (error) {
    return failWith(error instanceof Error ? error.message : String(error), json)
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

const isNewPairing = (
  before: ChannelStatus,
  now: ChannelStatus,
  name: string | undefined,
): boolean => {
  if (before.browsers === undefined) {
    return now.connected && (now.pairGeneration ?? 0) > (before.pairGeneration ?? 0)
  }
  const pairedAt = new Map(before.browsers.map((entry) => [entry.name, entry.pairedAt]))
  return shownBrowsers(now, name).some(
    (entry) => entry.connected && entry.pairedAt !== pairedAt.get(entry.name),
  )
}

export const runPair = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const name = validName(stringFlag(flags, "name"))
  const channel = await openChannel(flags, { proxyOnly: false })
  try {
    const before = await channel.status()
    if (before.mode === "unavailable") {
      return failCommand(before.error ?? "the browser bridge is unavailable")
    }
    const { code, expiresAt } = await channel.pair(name)
    const seconds = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
    console.log(`Pairing code: ${code}`)
    console.log(
      `Valid for ${seconds}s. Open the Tabsmith Browser Bridge extension, paste it, and click Pair.`,
    )
    for (let i = 0; i < seconds; i += 1) {
      if (isNewPairing(before, await channel.status(), name)) {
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
  const channel = await openChannel(flags)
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

const RELOAD_POLL_MS = 150

export const isBrowserConnected = async (
  channel: ManagedBrowserChannel,
  name: string | undefined,
): Promise<boolean> => {
  const current = await channel.status()
  return name === undefined
    ? current.connected
    : shownBrowsers(current, name).some((entry) => entry.connected)
}

export const reloadBrowser = async (
  channel: ManagedBrowserChannel,
  name: string | undefined,
): Promise<boolean> => {
  await channel.request("extension.reload")
  let sawDrop = false
  const deadline = Date.now() + 6_000
  while (Date.now() < deadline) {
    await Bun.sleep(RELOAD_POLL_MS)
    if (!(await isBrowserConnected(channel, name))) {
      sawDrop = true
    } else if (sawDrop) {
      return true
    }
  }
  return isBrowserConnected(channel, name)
}

export const reloadExtension = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const name = browserFromFlags(flags)
  const channel = await openChannel(flags)
  try {
    const { browsers = [] } = await channel.status()
    const target = name ?? (browsers.find((entry) => entry.connected) ?? browsers[0])?.name
    const reconnected = await reloadBrowser(channel, target)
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
    return failWith(json ? message : `cannot reload the extension: ${message}`, json)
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
