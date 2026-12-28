import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import {
  formatElementLine,
  formatSnapshot,
  formatText,
  type ScreenshotViewport,
  type SnapshotElement,
  type SnapshotPayload,
  type TextPayload,
  type ToolContentPart,
} from "./format.ts"
import { redactElement, redactSecrets, redactSnapshot, redactTextPayload } from "./redact.ts"
import { requestTimeoutFor, type ToolResult, type ToolState, type WaitForInput } from "./tools.ts"

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const ok = (text: string, metadata: Record<string, unknown> = {}): ToolResult => ({
  content: [{ type: "text", text }],
  metadata,
})

const fail = (text: string, error: unknown): ToolResult => ok(text, { error: describe(error) })

const sessionField = (state: ToolState) =>
  state.sessionId === undefined ? {} : { sessionId: state.sessionId }

type OpenedTab = {
  readonly id?: number
  readonly url?: string
  readonly windowId?: number
  readonly groupId?: number | null
}

type MultiTabEntry<T> =
  | ({ readonly tabId: number; readonly ok: true } & T)
  | { readonly tabId: number; readonly ok: false; readonly error?: string }

export const open = async (
  state: ToolState,
  url: string | undefined,
  options: {
    readonly urls?: readonly string[] | undefined
    readonly active?: boolean | undefined
    readonly keepOpen?: boolean | undefined
    readonly idOnly?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const shared = {
      ...sessionField(state),
      ...(options.active === undefined ? {} : { active: options.active }),
      ...(options.keepOpen === undefined ? {} : { keepOpen: options.keepOpen }),
    }
    const urls = options.urls?.filter((item) => item.trim().length > 0)
    if (urls && urls.length > 0) {
      const response = await state.channel.request<{ tabs?: OpenedTab[] }>("tabs.open", {
        urls,
        ...shared,
      })
      const tabs = response.tabs ?? []
      if (options.idOnly) {
        return ok(tabs.map((tab) => String(tab.id ?? "")).join("\n"), { tabs })
      }
      const lines = tabs.map((tab) => {
        const group = tab.groupId != null ? ` in group ${tab.groupId}` : ""
        return `Opened tab [${tab.id ?? "?"}] ${tab.url ?? "about:blank"}${group}`
      })
      return ok(lines.join("\n"), { tabs })
    }
    const tab = await state.channel.request<OpenedTab>("tabs.open", {
      url,
      ...shared,
    })
    if (options.idOnly) {
      return ok(String(tab.id ?? ""), { tab })
    }
    const group = tab.groupId != null ? ` in group ${tab.groupId}` : ""
    return ok(`Opened tab [${tab.id ?? "?"}] ${tab.url ?? url ?? "about:blank"}${group}`, { tab })
  } catch (error) {
    return fail(`Cannot open a tab: ${describe(error)}`, error)
  }
}

export const close = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly tabIds?: readonly number[] | undefined
    readonly all?: boolean | undefined
    readonly force?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const response = await state.channel.request<{ closed?: number[] }>("tabs.close", {
      ...sessionField(state),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      ...(input.tabIds && input.tabIds.length > 0 ? { tabIds: input.tabIds } : {}),
      ...(input.all === true ? { all: true } : {}),
      ...(input.force === true ? { force: true } : {}),
    })
    const closed = response.closed ?? []
    if (closed.length === 0) {
      return ok("No tabs closed.", { closed: [] })
    }
    const ids = closed.map((id) => `[${id}]`).join(", ")
    return ok(`Closed ${closed.length} tab(s): ${ids}`, { closed })
  } catch (error) {
    return fail(`Cannot close tab(s): ${describe(error)}`, error)
  }
}

export const snapshot = async (
  state: ToolState,
  tabId: number | undefined,
  options: {
    readonly tabIds?: readonly number[] | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly reveal?: boolean | undefined
    readonly scope?: string | undefined
    readonly filter?: string | undefined
    readonly limit?: number | undefined
    readonly diff?: boolean | undefined
    readonly ax?: boolean | undefined
    readonly boxes?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const params = {
      tabId,
      ...sessionField(state),
      ...(options.tabIds && options.tabIds.length > 0 ? { tabIds: options.tabIds } : {}),
      ...(options.waitFor === undefined ? {} : { waitFor: options.waitFor }),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(options.filter === undefined ? {} : { filter: options.filter }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.diff === true ? { diff: true } : {}),
      ...(options.ax === true ? { ax: true } : {}),
    }
    const fmtOpts = { boxes: options.boxes === true }
    if (options.tabIds && options.tabIds.length > 0) {
      const raw = await state.channel.request<{ results?: MultiTabEntry<SnapshotPayload>[] }>(
        "page.snapshot",
        params,
        requestTimeoutFor(options.waitFor),
      )
      const results = (raw.results ?? []).map((entry) => {
        if (!entry.ok) {
          return entry
        }
        const redacted = options.reveal === true ? entry : redactSnapshot(entry)
        return { ...entry, ...redacted }
      })
      const blocks = results.map((entry) =>
        entry.ok
          ? `=== Tab [${entry.tabId}] ===\n${formatSnapshot(entry, fmtOpts)}`
          : `=== Tab [${entry.tabId}] ===\nerror: ${entry.error ?? "snapshot failed"}`,
      )
      return ok(blocks.join("\n\n"), { results })
    }
    const raw = await state.channel.request<SnapshotPayload>(
      "page.snapshot",
      params,
      requestTimeoutFor(options.waitFor),
    )
    const result = options.reveal === true ? raw : redactSnapshot(raw)
    return ok(formatSnapshot(result, fmtOpts), { ...result })
  } catch (error) {
    return fail(`Cannot snapshot the page: ${describe(error)}`, error)
  }
}

export const text = async (
  state: ToolState,
  tabId: number | undefined,
  options: {
    readonly tabIds?: readonly number[] | undefined
    readonly selector?: string | undefined
    readonly maxChars?: number | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const limit = options.maxChars ?? 6000
    const params = {
      tabId,
      ...sessionField(state),
      ...(options.tabIds && options.tabIds.length > 0 ? { tabIds: options.tabIds } : {}),
      ...(options.selector === undefined ? {} : { selector: options.selector }),
      ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
      ...(options.waitFor === undefined ? {} : { waitFor: options.waitFor }),
    }
    if (options.tabIds && options.tabIds.length > 0) {
      const raw = await state.channel.request<{ results?: MultiTabEntry<TextPayload>[] }>(
        "page.text",
        params,
        requestTimeoutFor(options.waitFor),
      )
      const results = (raw.results ?? []).map((entry) => {
        if (!entry.ok) {
          return entry
        }
        const redacted = options.reveal === true ? entry : redactTextPayload(entry)
        return { ...entry, ...redacted }
      })
      const blocks = results.map((entry) =>
        entry.ok
          ? `=== Tab [${entry.tabId}] ===\n${formatText(entry, limit)}`
          : `=== Tab [${entry.tabId}] ===\nerror: ${entry.error ?? "text read failed"}`,
      )
      return ok(blocks.join("\n\n"), { results })
    }
    const raw = await state.channel.request<TextPayload>(
      "page.text",
      params,
      requestTimeoutFor(options.waitFor),
    )
    const result = options.reveal === true ? raw : redactTextPayload(raw)
    const body = (result.text ?? "").trim()
    return ok(formatText(result, limit), {
      title: result.title,
      url: result.url,
      length: body.length,
    })
  } catch (error) {
    return fail(`Cannot read the page text: ${describe(error)}`, error)
  }
}

export const evalCode = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly expression: string
    readonly out?: string | undefined
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{ tabId?: number; type?: string; value?: string }>(
      "page.eval",
      {
        tabId: input.tabId,
        ...sessionField(state),
        expression: input.expression,
      },
    )
    const textValue = raw.value ?? ""
    if (input.out && input.out.trim().length > 0) {
      const target = path.resolve(input.out.trim())
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, textValue, { mode: 0o600 })
      if (process.platform !== "win32") {
        await bestEffort("tightening eval output file permissions", () => chmod(target, 0o600))
      }
      const bytes = Buffer.byteLength(textValue, "utf8")
      return ok(
        `Evaluated on tab [${raw.tabId ?? "?"}] (${raw.type ?? "unknown"}), wrote ${bytes} byte(s) to ${target} (mode 0600)`,
        { tabId: raw.tabId, type: raw.type, path: target, bytes },
      )
    }
    const safe = input.reveal === true ? textValue : redactSecrets(textValue)
    return ok(safe, { tabId: raw.tabId, type: raw.type, value: safe })
  } catch (error) {
    return fail(`Cannot evaluate expression: ${describe(error)}`, error)
  }
}

export const viewport = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly dpr?: number | undefined
    readonly mobile?: boolean | undefined
    readonly colorScheme?: string | undefined
    readonly reset?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const result = await state.channel.request<{
      tabId?: number
      reset?: boolean
      width?: number
      height?: number
      dpr?: number
    }>("page.viewport", { ...input, ...sessionField(state) })
    if (result.reset) {
      return ok(`Reset viewport emulation on tab [${result.tabId ?? "?"}]`, { result })
    }
    return ok(
      `Viewport on tab [${result.tabId ?? "?"}]: ${result.width ?? "?"}x${result.height ?? "?"} @${result.dpr ?? 1}x`,
      { result },
    )
  } catch (error) {
    return fail(`Cannot update viewport: ${describe(error)}`, error)
  }
}

const formatViewportMeta = (vp?: ScreenshotViewport): string =>
  vp?.width && vp?.height ? ` (${vp.width}x${vp.height} @${vp.devicePixelRatio ?? 1}x)` : ""

export const screenshot = async (
  state: ToolState,
  tabId: number | undefined,
  options: {
    readonly tabIds?: readonly number[] | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly annotate?: boolean | undefined
    readonly fullPage?: boolean | undefined
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const params = {
      tabId,
      ...sessionField(state),
      ...(options.tabIds && options.tabIds.length > 0 ? { tabIds: options.tabIds } : {}),
      ...(options.waitFor === undefined ? {} : { waitFor: options.waitFor }),
      ...(options.annotate === true ? { annotate: true } : {}),
      ...(options.fullPage === true ? { fullPage: true } : {}),
      ...(options.format === undefined ? {} : { format: options.format }),
      ...(options.quality === undefined ? {} : { quality: options.quality }),
      ...(options.ref === undefined ? {} : { ref: options.ref }),
      ...(options.selector === undefined ? {} : { selector: options.selector }),
    }
    const mimeFor = (fmt?: string) =>
      fmt === "jpeg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png"

    if (options.tabIds && options.tabIds.length > 0) {
      const raw = await state.channel.request<{
        results?: MultiTabEntry<{
          readonly data?: string
          readonly format?: string
          readonly annotated?: boolean
          readonly viewport?: ScreenshotViewport
        }>[]
      }>("page.screenshot", params, requestTimeoutFor(options.waitFor))
      const results = raw.results ?? []
      const content: ToolContentPart[] = []
      for (const entry of results) {
        if (!entry.ok) {
          content.push({
            type: "text",
            text: `Screenshot of tab [${entry.tabId}] failed: ${entry.error ?? "unknown error"}`,
          })
          continue
        }
        const note = entry.annotated ? " (annotated)" : ""
        content.push({
          type: "text",
          text: `Screenshot of tab [${entry.tabId}]${formatViewportMeta(entry.viewport)}${note}.`,
        })
        if (entry.data) {
          content.push({ type: "image", data: entry.data, mimeType: mimeFor(entry.format) })
        }
      }
      return {
        content:
          content.length > 0 ? content : [{ type: "text", text: "No screenshots captured." }],
        metadata: {
          results: results.map((entry) =>
            entry.ok
              ? {
                  tabId: entry.tabId,
                  ok: true,
                  ...(entry.viewport ? { viewport: entry.viewport } : {}),
                  ...(entry.annotated ? { annotated: true } : {}),
                }
              : entry,
          ),
        },
      }
    }
    const result = await state.channel.request<{
      tabId?: number
      data?: string
      format?: string
      annotated?: boolean
      viewport?: ScreenshotViewport
      elements?: readonly SnapshotElement[]
    }>("page.screenshot", params, requestTimeoutFor(options.waitFor))
    if (!result.data) {
      return ok("Screenshot returned no data.", { tabId: result.tabId })
    }
    const note = result.annotated ? " (annotated)" : ""
    const lines = [
      `Screenshot of tab [${result.tabId ?? "?"}]${formatViewportMeta(result.viewport)}${note}.`,
    ]
    if (result.annotated && result.elements && result.elements.length > 0) {
      const list = options.reveal === true ? result.elements : result.elements.map(redactElement)
      for (const el of list) {
        lines.push(formatElementLine(el, false))
      }
    }
    return {
      content: [
        { type: "text", text: lines.join("\n") },
        { type: "image", data: result.data, mimeType: mimeFor(result.format) },
      ],
      metadata: {
        tabId: result.tabId,
        ...(result.viewport ? { viewport: result.viewport } : {}),
        ...(result.annotated ? { annotated: true } : {}),
      },
    }
  } catch (error) {
    return fail(`Cannot take a screenshot: ${describe(error)}`, error)
  }
}
