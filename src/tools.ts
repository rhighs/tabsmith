import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { isStaleExtension } from "./bridge.ts"
import type { PromiseBrowserChannel } from "./channel.ts"
import { diskExtensionVersion } from "./config.ts"
import {
  buildObservedContent,
  type DialogPayload,
  formatDialogLine,
  type ObservationPayload,
  type ToolContentPart,
} from "./format.ts"
import { redactDialog, redactObservation, redactSecrets } from "./redact.ts"
import type { DialogActionInput } from "./tools-inspect.ts"
import { validateUploadFiles } from "./upload.ts"

export type ObserveMode = "none" | "snapshot" | "text" | "screenshot"

export type NavigateActionInput = "back" | "forward" | "reload"

export type WaitForStateInput = "attached" | "visible" | "hidden" | "detached"

export {
  type BatchStepInput,
  type BatchTargetInput,
  batch,
  type FillFieldInput,
  fill,
} from "./tools-batch.ts"
export {
  type ConsoleLevelInput,
  consoleLogs,
  type DialogActionInput,
  type DialogPolicyInput,
  dialog,
  networkBody,
  networkLogs,
  type ScrollDirectionInput,
  scroll,
} from "./tools-inspect.ts"
export { close, evalCode, open, screenshot, snapshot, text, viewport } from "./tools-read.ts"

export type WaitForInput =
  | string
  | {
      readonly selector?: string | undefined
      readonly text?: string | undefined
      readonly url?: string | undefined
      readonly state?: WaitForStateInput | undefined
      readonly timeoutMs?: number | undefined
    }

export const requestTimeoutFor = (waitFor?: WaitForInput): number | undefined => {
  if (waitFor === undefined) {
    return undefined
  }
  if (typeof waitFor === "string") {
    return 20_000
  }
  const wait = waitFor.timeoutMs ?? 8_000
  return Math.min(120_000, Math.max(15_000, wait + 10_000))
}

export type ToolState = {
  readonly channel: PromiseBrowserChannel
  readonly sessionId?: string | undefined
}

const sessionField = (state: ToolState) =>
  state.sessionId === undefined ? {} : { sessionId: state.sessionId }

export type ToolResult = {
  readonly content: ToolContentPart[]
  readonly metadata: Record<string, unknown>
}

type TabSummary = {
  readonly id?: number
  readonly windowId?: number
  readonly active?: boolean
  readonly groupId?: number
  readonly title?: string
  readonly url?: string
  readonly agent?: boolean
  readonly owned?: boolean
}

const ok = (text: string, metadata: Record<string, unknown> = {}): ToolResult => ({
  content: [{ type: "text", text }],
  metadata,
})

const fail = (text: string, error: unknown): ToolResult =>
  ok(text, { error: error instanceof Error ? error.message : String(error) })

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const status = async (state: ToolState): Promise<ToolResult> => {
  try {
    const value = await state.channel.status()
    const diskVersion = diskExtensionVersion()
    const loadedVersion = value.extension?.versionName ?? value.extension?.version
    const stale = value.connected && isStaleExtension(value.extension, diskVersion)
    const lines: string[] = []
    if (value.mode === "owner") {
      lines.push(`bridge: listening on 127.0.0.1:${value.port}`)
    }
    if (value.mode === "proxy") {
      const owner = value.owner ? ` (pid ${value.owner.pid})` : ""
      lines.push(`bridge: shared daemon on 127.0.0.1:${value.port}${owner}`)
    }
    if (value.mode === "unavailable") {
      lines.push(`bridge: unavailable (${value.error ?? "no bridge daemon"})`)
      lines.push("hint: start the daemon with tabsmith service start (or tabsmith daemon)")
    }
    if (value.mode !== "unavailable" && value.error) {
      lines.push(`error: ${value.error}`)
    }
    lines.push(`extension: ${value.connected ? "connected" : "not connected"}`)
    lines.push(`paired: ${value.paired ? "yes" : "no"}`)
    if (loadedVersion) {
      lines.push(`extension loaded version: ${loadedVersion}`)
    }
    lines.push(`extension disk version: ${diskVersion}`)
    if (stale) {
      lines.push(
        `extension is stale (loaded ${loadedVersion ?? "unknown"}, on disk ${diskVersion}): run tabsmith extension reload or reload at chrome://extensions`,
      )
    }
    if (value.mode !== "unavailable" && !value.paired) {
      lines.push("hint: run tabsmith pair or click Connect in Tabsmith Browser Bridge")
    } else if (value.mode !== "unavailable" && !value.connected) {
      lines.push("hint: check Chrome is open and click Reconnect in Tabsmith Browser Bridge")
    }
    const recent = value.events.slice(-6)
    if (recent.length > 0) {
      lines.push("", "recent activity:", ...recent)
    }
    return ok(lines.join("\n"), {
      mode: value.mode,
      port: value.port,
      connected: value.connected,
      paired: value.paired,
      diskVersion,
      stale,
      ...(loadedVersion === undefined ? {} : { loadedVersion }),
      ...(value.owner === undefined ? {} : { owner: value.owner }),
      ...(value.error === undefined ? {} : { error: value.error }),
      ...(value.extension === undefined ? {} : { extension: value.extension }),
    })
  } catch (error) {
    return fail(`Cannot read the bridge status: ${describe(error)}`, error)
  }
}

export const pair = async (state: ToolState): Promise<ToolResult> => {
  try {
    const value = await state.channel.status()
    if (value.mode === "unavailable") {
      const message = value.error ?? "the browser bridge is unavailable"
      return ok(`Cannot pair: ${message}`, { error: message })
    }
    const result = await state.channel.pair()
    const seconds = Math.max(0, Math.round((result.expiresAt - Date.now()) / 1000))
    const lines = [
      `Pairing code: ${result.code} (valid for ${seconds}s)`,
      "",
      "Open the Tabsmith Browser Bridge extension in Chrome, paste the code, and click Pair.",
    ]
    if (value.connected) {
      lines.push("An extension is already connected; pairing will replace it.")
    }
    return ok(lines.join("\n"), { code: result.code, expiresAt: result.expiresAt })
  } catch (error) {
    return fail(`Cannot pair: ${describe(error)}`, error)
  }
}

export const tabs = async (
  state: ToolState,
  options: {
    readonly agentOnly?: boolean | undefined
    readonly filter?: string | undefined
    readonly limit?: number | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const rawList = await state.channel.request<TabSummary[]>("tabs.list", sessionField(state))
    const filter = options.filter?.trim().toLowerCase()
    const reveal = options.reveal === true
    let filtered = rawList.filter((tab) => {
      if (options.agentOnly && !tab.agent && !tab.owned) {
        return false
      }
      if (filter) {
        const hay = `${tab.title ?? ""} ${tab.url ?? ""}`.toLowerCase()
        if (!hay.includes(filter)) {
          return false
        }
      }
      return true
    })
    const total = filtered.length
    if (typeof options.limit === "number" && options.limit > 0) {
      filtered = filtered.slice(0, options.limit)
    }
    const list = reveal
      ? filtered
      : filtered.map((tab) => ({
          ...tab,
          ...(tab.title === undefined ? {} : { title: redactSecrets(tab.title) }),
          ...(tab.url === undefined ? {} : { url: redactSecrets(tab.url) }),
        }))
    if (list.length === 0) {
      return ok("No matching open tabs.", { tabs: [], total: 0 })
    }
    const lines = list.map((tab) => {
      const mark = tab.active ? "*" : " "
      const group = tab.groupId !== undefined && tab.groupId !== -1 ? ` {group:${tab.groupId}}` : ""
      const tag = tab.owned ? " [yours]" : tab.agent ? " [agent]" : ""
      return `${mark} [${tab.id ?? "?"}]${group}${tag} ${tab.title ?? "(untitled)"} | ${tab.url ?? "(url hidden)"}`
    })
    const countLabel =
      total > list.length ? `${list.length} of ${total} tab(s)` : `${list.length} tab(s)`
    return ok(`${countLabel} (* = active):\n${lines.join("\n")}`, { tabs: list, total })
  } catch (error) {
    return fail(`Cannot list tabs: ${describe(error)}`, error)
  }
}

export const group = async (state: ToolState, tabId: number | undefined): Promise<ToolResult> => {
  try {
    const result = await state.channel.request<{ tabId?: number; groupId?: number | null }>(
      "tabs.group",
      {
        tabId,
        ...sessionField(state),
      },
    )
    if (result.groupId === null || result.groupId === undefined) {
      return ok(
        `Tab [${result.tabId ?? "?"}] was not grouped (tab groups are not supported by this browser)`,
        { result },
      )
    }
    return ok(`Tab [${result.tabId ?? "?"}] is now in the Tabsmith group (${result.groupId})`, {
      result,
    })
  } catch (error) {
    return fail(`Cannot group the tab: ${describe(error)}`, error)
  }
}

export const activate = async (
  state: ToolState,
  tabId: number | undefined,
): Promise<ToolResult> => {
  try {
    const result = await state.channel.request<{ tabId?: number; windowId?: number }>(
      "tabs.activate",
      { tabId, ...sessionField(state) },
    )
    return ok(`Activated tab [${result.tabId ?? "?"}]`, { result })
  } catch (error) {
    return fail(`Cannot activate the tab: ${describe(error)}`, error)
  }
}

export const pointer = async (
  state: ToolState,
  input: {
    tabId?: number | undefined
    ref?: string | undefined
    selector?: string | undefined
    targetText?: string | undefined
    smartTarget?: string | undefined
    x?: number | undefined
    y?: number | undefined
    click?: boolean | undefined
    button?: "left" | "right" | "middle" | undefined
    modifiers?: string | undefined
    clickCount?: number | undefined
    dragTo?:
      | { ref?: string; selector?: string; smartTarget?: string; x?: number; y?: number }
      | undefined
    clipboard?: boolean | undefined
    text?: string | undefined
    replace?: boolean | undefined
    keystrokes?: boolean | undefined
    dialog?: DialogActionInput | undefined
    dialogPrompt?: string | undefined
    waitFor?: WaitForInput | undefined
    observe?: ObserveMode | undefined
    reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const payload = {
      ...input,
      ...sessionField(state),
    }
    const raw = await state.channel.request<{
      tabId?: number
      x?: number
      y?: number
      clicked?: boolean
      dragged?: boolean
      button?: string
      clickCount?: number
      target?: string
      value?: string
      selectedLabel?: string
      urlChanged?: boolean
      url?: string
      openedTabIds?: number[]
      warning?: string
      hitTarget?: boolean
      hitElement?: string
      dialog?: DialogPayload
      observation?: ObservationPayload
    }>("page.pointer", payload, requestTimeoutFor(input.waitFor))
    const reveal = input.reveal === true
    const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
    const result = reveal
      ? raw
      : {
          ...raw,
          ...(raw.target === undefined ? {} : { target: redactSecrets(raw.target) }),
          ...(raw.value === undefined ? {} : { value: redactSecrets(raw.value) }),
          ...(raw.url === undefined ? {} : { url: redactSecrets(raw.url) }),
          ...(raw.selectedLabel === undefined
            ? {}
            : { selectedLabel: redactSecrets(raw.selectedLabel) }),
          ...(raw.hitElement === undefined ? {} : { hitElement: redactSecrets(raw.hitElement) }),
          ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
          ...(raw.observation === undefined
            ? {}
            : { observation: redactObservation(raw.observation) }),
        }
    const action = result.selectedLabel
      ? `Selected ${JSON.stringify(result.selectedLabel)} on`
      : result.dragged
        ? "Dragged from"
        : result.clicked
          ? result.button === "right"
            ? "Right-clicked"
            : result.button === "middle"
              ? "Middle-clicked"
              : result.clickCount === 2
                ? "Double-clicked"
                : result.clickCount === 3
                  ? "Triple-clicked"
                  : "Clicked"
          : "Moved the pointer to"
    const target = result.target ? ` (${result.target})` : ""
    const lines = [`${action} (${result.x}, ${result.y}) on tab [${result.tabId ?? "?"}]${target}`]
    if (result.value !== undefined) {
      lines.push(`value: ${JSON.stringify(result.value)}`)
    }
    if (result.clicked && result.urlChanged) {
      lines.push(`url changed: ${result.url ?? ""}`)
    }
    if (result.openedTabIds && result.openedTabIds.length > 0) {
      lines.push(`opened tab(s): ${result.openedTabIds.map((id) => `[${id}]`).join(", ")}`)
    }
    if (result.warning) {
      lines.push(`warning: ${result.warning}`)
    }
    if (result.clicked && result.hitTarget === false) {
      lines.push(
        `warning: click landed on ${result.hitElement ?? "a different element"} instead of the resolved target`,
      )
    }
    if (result.dialog) {
      lines.push(formatDialogLine(result.dialog))
    }
    return {
      content: buildObservedContent(lines.join("\n"), result.observation),
      metadata: { result },
    }
  } catch (error) {
    return fail(`Cannot run pointer action: ${describe(error)}`, error)
  }
}

export const key = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly key: string
    readonly repeat?: number | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
    readonly dialog?: DialogActionInput | undefined
    readonly dialogPrompt?: string | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{
      tabId?: number
      key?: string
      code?: string
      repeat?: number
      urlChanged?: boolean
      url?: string
      openedTabIds?: number[]
      dialog?: DialogPayload
      observation?: ObservationPayload
    }>("page.key", { ...input, ...sessionField(state) }, requestTimeoutFor(input.waitFor))
    const reveal = input.reveal === true
    const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
    const redactedObs = reveal ? raw.observation : redactObservation(raw.observation)
    const result = {
      ...raw,
      ...(reveal || raw.url === undefined ? {} : { url: redactSecrets(raw.url) }),
      ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
      ...(redactedObs === undefined ? {} : { observation: redactedObs }),
    }
    const repeatSuffix = (result.repeat ?? 1) > 1 ? ` x${result.repeat}` : ""
    const lines = [
      `Pressed ${result.key ?? input.key}${repeatSuffix} on tab [${result.tabId ?? "?"}]`,
    ]
    if (result.urlChanged) {
      lines.push(`url changed: ${result.url ?? ""}`)
    }
    if (result.openedTabIds && result.openedTabIds.length > 0) {
      lines.push(`opened tab(s): ${result.openedTabIds.map((id) => `[${id}]`).join(", ")}`)
    }
    if (result.dialog) {
      lines.push(formatDialogLine(result.dialog))
    }
    return {
      content: buildObservedContent(lines.join("\n"), result.observation),
      metadata: { result },
    }
  } catch (error) {
    return fail(`Cannot press key: ${describe(error)}`, error)
  }
}

export const upload = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
    readonly files: readonly string[]
    readonly waitFor?: WaitForInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  try {
    const files = await validateUploadFiles(input.files)
    const raw = await state.channel.request<{
      tabId?: number
      files?: string[]
      count?: number
      observation?: ObservationPayload
    }>(
      "page.upload",
      {
        tabId: input.tabId,
        ...sessionField(state),
        ref: input.ref,
        selector: input.selector,
        files,
        ...(input.waitFor === undefined ? {} : { waitFor: input.waitFor }),
        ...(input.observe === undefined ? {} : { observe: input.observe }),
      },
      requestTimeoutFor(input.waitFor),
    )
    const result =
      input.reveal === true || raw.observation === undefined
        ? raw
        : { ...raw, observation: redactObservation(raw.observation) }
    const names = (result.files ?? []).join(", ")
    const summary = `Uploaded ${result.count ?? files.length} file(s) (${names}) on tab [${result.tabId ?? "?"}]`
    return {
      content: buildObservedContent(summary, result.observation),
      metadata: { result },
    }
  } catch (error) {
    return fail(`Cannot upload file(s): ${describe(error)}`, error)
  }
}

export const navigate = async (
  state: ToolState,
  tabId: number | undefined,
  url: string | undefined,
  options: {
    readonly action?: NavigateActionInput | undefined
    readonly dialog?: DialogActionInput | undefined
    readonly dialogPrompt?: string | undefined
    readonly waitFor?: WaitForInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly reveal?: boolean | undefined
  } = {},
): Promise<ToolResult> => {
  try {
    const raw = await state.channel.request<{
      tabId?: number
      url?: string
      action?: string
      loaded?: boolean
      settled?: boolean
      dialog?: DialogPayload
      observation?: ObservationPayload
    }>(
      "page.navigate",
      {
        tabId,
        ...sessionField(state),
        ...(url === undefined ? {} : { url }),
        ...(options.action === undefined ? {} : { action: options.action }),
        ...(options.dialog === undefined ? {} : { dialog: options.dialog }),
        ...(options.dialogPrompt === undefined ? {} : { dialogPrompt: options.dialogPrompt }),
        ...(options.waitFor === undefined ? {} : { waitFor: options.waitFor }),
        ...(options.observe === undefined ? {} : { observe: options.observe }),
      },
      requestTimeoutFor(options.waitFor),
    )
    const reveal = options.reveal === true
    const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
    const redactedObs = reveal ? raw.observation : redactObservation(raw.observation)
    const result = {
      ...raw,
      ...(reveal || raw.url === undefined ? {} : { url: redactSecrets(raw.url) }),
      ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
      ...(redactedObs === undefined ? {} : { observation: redactedObs }),
    }
    const suffix = result.loaded === false ? " (still loading)" : ""
    const actionLabel = result.action ?? options.action
    const summary = actionLabel
      ? `Navigated (${actionLabel}) tab [${result.tabId ?? "?"}] -> ${result.url ?? "?"}${suffix}`
      : `Navigated tab [${result.tabId ?? "?"}] to ${result.url ?? url ?? "?"}${suffix}`
    const lines = [summary]
    if (result.dialog) {
      lines.push(formatDialogLine(result.dialog))
    }
    return {
      content: buildObservedContent(lines.join("\n"), result.observation),
      metadata: { result },
    }
  } catch (error) {
    return fail(`Cannot navigate: ${describe(error)}`, error)
  }
}

export const copyRaw = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
  },
): Promise<{ readonly tabId?: number; readonly value: string }> => {
  const result = await state.channel.request<{ tabId?: number; value?: string }>("page.copy", {
    ...input,
    ...sessionField(state),
  })
  return {
    ...(result.tabId === undefined ? {} : { tabId: result.tabId }),
    value: result.value ?? "",
  }
}

export const copy = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly ref?: string | undefined
    readonly selector?: string | undefined
    readonly out: string
  },
): Promise<ToolResult> => {
  try {
    const trimmed = input.out.trim()
    if (!trimmed) {
      return ok("Cannot copy value: destination file path is required.", {
        error: "destination file path is required",
      })
    }
    const fetched = await copyRaw(state, {
      tabId: input.tabId,
      ref: input.ref,
      selector: input.selector,
    })
    const target = path.resolve(trimmed)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, fetched.value, { mode: 0o600 })
    if (process.platform !== "win32") {
      await bestEffort("tightening copied secret file permissions", () => chmod(target, 0o600))
    }
    const bytes = Buffer.byteLength(fetched.value, "utf8")
    const length = fetched.value.length
    return ok(
      `Copied ${bytes} byte(s) (${length} char(s)) from tab [${fetched.tabId ?? "?"}] to ${target} (mode 0600)`,
      { tabId: fetched.tabId, path: target, length, bytes },
    )
  } catch (error) {
    return fail(`Cannot copy value: ${describe(error)}`, error)
  }
}
