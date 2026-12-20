import {
  buildObservedContent,
  type DialogPayload,
  formatDialogLine,
  type ObservationPayload,
} from "./format.ts"
import { redactDialog, redactObservation, redactSecrets } from "./redact.ts"
import {
  type ObserveMode,
  requestTimeoutFor,
  type ToolResult,
  type ToolState,
  type WaitForInput,
} from "./tools.ts"

export type DialogActionInput = "accept" | "dismiss"

export type DialogPolicyInput = "accept" | "dismiss" | "none"

export type ConsoleLevelInput = "all" | "error" | "warn" | "info" | "log" | "debug"

export type ScrollDirectionInput = "up" | "down" | "left" | "right" | "top" | "bottom"

type ConsoleEntry = {
  readonly level?: string
  readonly text?: string
  readonly url?: string
  readonly line?: number
  readonly timestamp?: number
}

type ConsolePayload = {
  readonly tabId?: number
  readonly entries?: readonly ConsoleEntry[]
  readonly total?: number
  readonly buffered?: number
  readonly truncated?: boolean
}

type NetworkEntry = {
  readonly requestId?: string
  readonly method?: string
  readonly url?: string
  readonly type?: string
  readonly status?: number
  readonly statusText?: string
  readonly mimeType?: string
  readonly durationMs?: number
  readonly bytes?: number
  readonly failed?: boolean
  readonly errorText?: string
  readonly timestamp?: number
}

type NetworkPayload = {
  readonly tabId?: number
  readonly entries?: readonly NetworkEntry[]
  readonly total?: number
  readonly buffered?: number
  readonly truncated?: boolean
}

type MultiTabEntry<T> =
  | ({ readonly tabId: number; readonly ok: true } & T)
  | { readonly tabId: number; readonly ok: false; readonly error?: string }

const MAX_CONSOLE_LINE_CHARS = 300

const MAX_NETWORK_URL_CHARS = 180

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max)}...` : value

const sessionField = (state: ToolState) =>
  state.sessionId === undefined ? {} : { sessionId: state.sessionId }

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const dialog = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly action?: DialogActionInput | undefined
    readonly promptText?: string | undefined
    readonly policy?: DialogPolicyInput | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{
      tabId?: number
      handled?: boolean
      pending?: boolean
      action?: string
      promptText?: string
      dialog?: DialogPayload
      nextDialog?: DialogPayload
      policy?: { readonly action?: string; readonly promptText?: string } | null
      observation?: ObservationPayload
    }>("page.dialog", { ...input, ...sessionField(state) }, requestTimeoutFor(input.waitFor))
    const reveal = input.reveal === true
    const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
    const redactedNext = reveal ? raw.nextDialog : redactDialog(raw.nextDialog)
    const redactedObs = reveal ? raw.observation : redactObservation(raw.observation)
    const result = {
      ...raw,
      ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
      ...(redactedNext === undefined ? {} : { nextDialog: redactedNext }),
      ...(redactedObs === undefined ? {} : { observation: redactedObs }),
    }
    const lines: string[] = []
    if (result.handled) {
      const verb = result.action === "dismiss" ? "Dismissed" : "Accepted"
      const promptPart =
        result.promptText !== undefined ? ` with prompt ${JSON.stringify(result.promptText)}` : ""
      lines.push(`${verb} JavaScript dialog on tab [${result.tabId ?? "?"}]${promptPart}`)
      if (result.dialog) {
        lines.push(formatDialogLine(result.dialog))
      }
      if (result.nextDialog) {
        lines.push(`next ${formatDialogLine(result.nextDialog)}`)
      }
    } else if (result.pending && result.dialog) {
      lines.push(`Tab [${result.tabId ?? "?"}] has a pending dialog:`)
      lines.push(formatDialogLine(result.dialog))
    } else {
      lines.push(`No pending JavaScript dialog on tab [${result.tabId ?? "?"}]`)
    }
    if (result.policy?.action) {
      lines.push(`auto-handle policy: ${result.policy.action}`)
    } else if (input.policy === "none") {
      lines.push("auto-handle policy: cleared")
    }
    return {
      content: buildObservedContent(lines.join("\n"), result.observation),
      metadata: { result },
    }
  } catch (error) {
    return {
      content: [{ type: "text", text: `Cannot handle dialog: ${describe(error)}` }],
      metadata: { error: describe(error) },
    }
  }
}

const redactConsoleEntry = (entry: ConsoleEntry): ConsoleEntry => ({
  ...entry,
  ...(entry.text === undefined ? {} : { text: redactSecrets(entry.text) }),
  ...(entry.url === undefined ? {} : { url: redactSecrets(entry.url) }),
})

const redactNetworkEntry = (entry: NetworkEntry): NetworkEntry => ({
  ...entry,
  ...(entry.url === undefined ? {} : { url: redactSecrets(entry.url) }),
  ...(entry.errorText === undefined ? {} : { errorText: redactSecrets(entry.errorText) }),
})

const formatConsolePayload = (payload: ConsolePayload): string => {
  const entries = payload.entries ?? []
  if (entries.length === 0) {
    return `No matching console entries on tab [${payload.tabId ?? "?"}] (${payload.buffered ?? 0} buffered).`
  }
  const header = payload.truncated
    ? `${entries.length} of ${payload.total ?? entries.length} console entry(s) on tab [${payload.tabId ?? "?"}] (latest shown):`
    : `${entries.length} console entry(s) on tab [${payload.tabId ?? "?"}]:`
  const lines = entries.map((entry) => {
    const level = String(entry.level ?? "log").toUpperCase()
    const loc = entry.url
      ? ` (${clip(entry.url, MAX_NETWORK_URL_CHARS)}${entry.line ? `:${entry.line}` : ""})`
      : ""
    return `[${level}] ${clip(entry.text ?? "", MAX_CONSOLE_LINE_CHARS)}${loc}`
  })
  return [header, ...lines].join("\n")
}

const formatNetworkPayload = (payload: NetworkPayload): string => {
  const entries = payload.entries ?? []
  if (entries.length === 0) {
    return `No matching network requests on tab [${payload.tabId ?? "?"}] (${payload.buffered ?? 0} buffered).`
  }
  const header = payload.truncated
    ? `${entries.length} of ${payload.total ?? entries.length} network request(s) on tab [${payload.tabId ?? "?"}] (latest shown):`
    : `${entries.length} network request(s) on tab [${payload.tabId ?? "?"}]:`
  const lines = entries.map((entry) => {
    const status =
      typeof entry.status === "number"
        ? String(entry.status)
        : entry.failed
          ? `ERR(${entry.errorText ?? "failed"})`
          : "PENDING"
    const ms = typeof entry.durationMs === "number" ? ` ${entry.durationMs}ms` : ""
    const kind = entry.type ? ` [${entry.type}]` : ""
    const reqId = entry.requestId ? ` id=${entry.requestId}` : ""
    const mark = entry.failed ? "!" : " "
    return `${mark} ${status} ${entry.method ?? "GET"} ${clip(entry.url ?? "", MAX_NETWORK_URL_CHARS)}${kind}${ms}${reqId}`
  })
  return [header, ...lines].join("\n")
}

export const consoleLogs = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly tabIds?: readonly number[] | undefined
    readonly level?: ConsoleLevelInput | undefined
    readonly filter?: string | undefined
    readonly limit?: number | undefined
    readonly clear?: boolean | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const params = {
      ...sessionField(state),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      ...(input.tabIds && input.tabIds.length > 0 ? { tabIds: input.tabIds } : {}),
      ...(input.level === undefined ? {} : { level: input.level }),
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.clear === true ? { clear: true } : {}),
    }
    const reveal = input.reveal === true
    if (input.tabIds && input.tabIds.length > 0) {
      const raw = await state.channel.request<{ results?: MultiTabEntry<ConsolePayload>[] }>(
        "page.console",
        params,
      )
      const results = (raw.results ?? []).map((entry) =>
        entry.ok && !reveal && entry.entries
          ? { ...entry, entries: entry.entries.map(redactConsoleEntry) }
          : entry,
      )
      const blocks = results.map((entry) =>
        entry.ok
          ? `=== Tab [${entry.tabId}] ===\n${formatConsolePayload(entry)}`
          : `=== Tab [${entry.tabId}] ===\nerror: ${entry.error ?? "console read failed"}`,
      )
      return { content: [{ type: "text", text: blocks.join("\n\n") }], metadata: { results } }
    }
    const raw = await state.channel.request<ConsolePayload>("page.console", params)
    const result: ConsolePayload =
      reveal || !raw.entries ? raw : { ...raw, entries: raw.entries.map(redactConsoleEntry) }
    return {
      content: [{ type: "text", text: formatConsolePayload(result) }],
      metadata: { ...result },
    }
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot read console logs: ${message}` }],
      metadata: { error: message },
    }
  }
}

export const networkLogs = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly tabIds?: readonly number[] | undefined
    readonly failedOnly?: boolean | undefined
    readonly statusMin?: number | undefined
    readonly type?: string | undefined
    readonly urlFilter?: string | undefined
    readonly limit?: number | undefined
    readonly clear?: boolean | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const params = {
      ...sessionField(state),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      ...(input.tabIds && input.tabIds.length > 0 ? { tabIds: input.tabIds } : {}),
      ...(input.failedOnly === true ? { failedOnly: true } : {}),
      ...(input.statusMin === undefined ? {} : { statusMin: input.statusMin }),
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.urlFilter === undefined ? {} : { urlFilter: input.urlFilter }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.clear === true ? { clear: true } : {}),
    }
    const reveal = input.reveal === true
    if (input.tabIds && input.tabIds.length > 0) {
      const raw = await state.channel.request<{ results?: MultiTabEntry<NetworkPayload>[] }>(
        "page.network",
        params,
      )
      const results = (raw.results ?? []).map((entry) =>
        entry.ok && !reveal && entry.entries
          ? { ...entry, entries: entry.entries.map(redactNetworkEntry) }
          : entry,
      )
      const blocks = results.map((entry) =>
        entry.ok
          ? `=== Tab [${entry.tabId}] ===\n${formatNetworkPayload(entry)}`
          : `=== Tab [${entry.tabId}] ===\nerror: ${entry.error ?? "network read failed"}`,
      )
      return { content: [{ type: "text", text: blocks.join("\n\n") }], metadata: { results } }
    }
    const raw = await state.channel.request<NetworkPayload>("page.network", params)
    const result: NetworkPayload =
      reveal || !raw.entries ? raw : { ...raw, entries: raw.entries.map(redactNetworkEntry) }
    return {
      content: [{ type: "text", text: formatNetworkPayload(result) }],
      metadata: { ...result },
    }
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot read network requests: ${message}` }],
      metadata: { error: message },
    }
  }
}

export const networkBody = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly requestId: string
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{
      tabId?: number
      requestId?: string
      url?: string
      status?: number
      mimeType?: string
      base64Encoded?: boolean
      body?: string
      truncated?: boolean
    }>("page.networkBody", {
      ...sessionField(state),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      requestId: input.requestId,
    })
    const reveal = input.reveal === true
    const url = raw.url && !reveal ? redactSecrets(raw.url) : raw.url
    const body = raw.body && !reveal ? redactSecrets(raw.body) : (raw.body ?? "")
    const header = [
      `Response body for ${raw.requestId ?? input.requestId}`,
      raw.status ? `(${raw.status})` : "",
      url ?? "",
      raw.truncated ? "[truncated]" : "",
    ]
      .filter(Boolean)
      .join(" ")
    return {
      content: [{ type: "text", text: `${header}\n\n${body}` }],
      metadata: { ...raw, ...(url ? { url } : {}), body },
    }
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot read network body: ${message}` }],
      metadata: { error: message },
    }
  }
}

export const scroll = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly direction?: ScrollDirectionInput | undefined
    readonly amount?: number | undefined
    readonly wheel?: boolean | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
    readonly intoView?: boolean | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{
      tabId?: number
      direction?: string
      intoView?: boolean
      container?: string
      scrollX?: number
      scrollY?: number
      maxScrollX?: number
      maxScrollY?: number
      viewportWidth?: number
      viewportHeight?: number
      dialog?: DialogPayload
      observation?: ObservationPayload
    }>("page.scroll", { ...input, ...sessionField(state) }, requestTimeoutFor(input.waitFor))
    const reveal = input.reveal === true
    const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
    const redactedObs = reveal ? raw.observation : redactObservation(raw.observation)
    const result = {
      ...raw,
      ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
      ...(redactedObs === undefined ? {} : { observation: redactedObs }),
    }
    const targetDesc = result.container ? ` (${result.container})` : ""
    const dirDesc = result.direction ? ` ${result.direction}` : result.intoView ? " into view" : ""
    const lines = [
      `Scrolled${dirDesc}${targetDesc} on tab [${result.tabId ?? "?"}] to (${result.scrollX ?? 0}, ${result.scrollY ?? 0}) / max (${result.maxScrollX ?? 0}, ${result.maxScrollY ?? 0})`,
    ]
    if (result.dialog) {
      lines.push(formatDialogLine(result.dialog))
    }
    return {
      content: buildObservedContent(lines.join("\n"), result.observation),
      metadata: { result },
    }
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot scroll: ${message}` }],
      metadata: { error: message },
    }
  }
}
