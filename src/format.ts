export type ToolContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export type SnapshotElement = {
  readonly ref?: string
  readonly tag?: string
  readonly role?: string
  readonly type?: string
  readonly text?: string
  readonly value?: string
  readonly href?: string
  readonly offscreen?: boolean
  readonly checked?: boolean
  readonly selected?: boolean
  readonly disabled?: boolean
  readonly expanded?: boolean
  readonly required?: boolean
  readonly invalid?: boolean
  readonly focused?: boolean
  readonly rect?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

export type CrossOriginFrame = {
  readonly src?: string
  readonly rect?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

export type WebMcpTool = {
  readonly name?: string
  readonly description?: string
}

export type SnapshotPayload = {
  readonly title?: string
  readonly url?: string
  readonly elements?: readonly SnapshotElement[]
  readonly truncated?: boolean
  readonly total?: number
  readonly crossOriginFrames?: readonly CrossOriginFrame[]
  readonly webmcpTools?: readonly WebMcpTool[]
  readonly diff?: boolean
  readonly urlChanged?: boolean
  readonly previousCount?: number
  readonly currentCount?: number
  readonly added?: readonly SnapshotElement[]
  readonly removed?: readonly SnapshotElement[]
  readonly changed?: readonly {
    readonly before: SnapshotElement
    readonly after: SnapshotElement
  }[]
  readonly axLines?: readonly string[]
}

export type TextPayload = {
  readonly title?: string
  readonly url?: string
  readonly text?: string
}

export type DialogPayload = {
  readonly type?: string
  readonly message?: string
  readonly url?: string
  readonly defaultPrompt?: string
  readonly pending?: boolean
  readonly handled?: boolean
  readonly action?: string
  readonly promptText?: string
}

export type ScreenshotViewport = {
  readonly width?: number
  readonly height?: number
  readonly devicePixelRatio?: number
}

export type ObservationPayload =
  | ({ readonly kind: "snapshot" } & SnapshotPayload)
  | ({ readonly kind: "text" } & TextPayload)
  | {
      readonly kind: "screenshot"
      readonly tabId?: number
      readonly data?: string
      readonly format?: string
      readonly viewport?: ScreenshotViewport
    }

const MAX_HREF_LENGTH = 120

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max)}...` : value

export const formatElementLine = (element: SnapshotElement, boxes = false): string => {
  const parts = [`[${element.ref ?? "?"}]`, element.tag ?? "?"]
  if (element.role) {
    parts.push(`role=${element.role}`)
  }
  if (element.type) {
    parts.push(`(${element.type})`)
  }
  if (element.text) {
    parts.push(`"${element.text}"`)
  }
  if (element.value !== undefined && element.value !== "" && element.value !== element.text) {
    parts.push(`value="${element.value}"`)
  }
  const flags: string[] = []
  if (element.checked) {
    flags.push("checked")
  }
  if (element.selected) {
    flags.push("selected")
  }
  if (element.disabled) {
    flags.push("disabled")
  }
  if (element.expanded !== undefined) {
    flags.push(element.expanded ? "expanded" : "collapsed")
  }
  if (element.required) {
    flags.push("required")
  }
  if (element.invalid) {
    flags.push("invalid")
  }
  if (element.focused) {
    flags.push("focused")
  }
  if (flags.length > 0) {
    parts.push(`[${flags.join(",")}]`)
  }
  if (element.href) {
    parts.push(`-> ${clip(element.href, MAX_HREF_LENGTH)}`)
  }
  if (boxes && element.rect) {
    parts.push(`@${element.rect.x},${element.rect.y} ${element.rect.width}x${element.rect.height}`)
  }
  if (element.offscreen) {
    parts.push("(offscreen)")
  }
  return parts.join(" ")
}

export const formatSnapshot = (
  result: SnapshotPayload,
  options: { readonly boxes?: boolean } = {},
): string => {
  const header = `${result.title ?? "(untitled)"} | ${result.url ?? ""}`
  if (Array.isArray(result.axLines)) {
    return [header, `${result.axLines.length} ax node(s):`, ...result.axLines].join("\n")
  }
  if (result.diff === true) {
    const added = result.added ?? []
    const removed = result.removed ?? []
    const changed = result.changed ?? []
    const lines = [
      header,
      `diff: +${added.length} -${removed.length} ~${changed.length} (${result.previousCount ?? 0} -> ${result.currentCount ?? 0} elements${result.urlChanged ? ", url changed" : ""})`,
    ]
    for (const el of added) {
      lines.push(`+ ${formatElementLine(el, options.boxes)}`)
    }
    for (const el of removed) {
      lines.push(`- ${formatElementLine(el, options.boxes)}`)
    }
    for (const item of changed) {
      lines.push(`~ ${formatElementLine(item.after, options.boxes)}`)
    }
    return lines.join("\n")
  }

  const elements = result.elements ?? []
  const lines = elements.map((element) => formatElementLine(element, options.boxes))
  const countLine =
    result.truncated && typeof result.total === "number"
      ? `${elements.length} of ${result.total} element(s) (truncated; use --scope or --filter):`
      : `${elements.length} element(s):`
  const extra: string[] = []
  for (const frame of result.crossOriginFrames ?? []) {
    const box = frame.rect
      ? ` @${frame.rect.x},${frame.rect.y} ${frame.rect.width}x${frame.rect.height}`
      : ""
    extra.push(`cross-origin iframe: ${frame.src ?? "(unknown)"}${box}`)
  }
  for (const tool of result.webmcpTools ?? []) {
    extra.push(
      `webmcp tool: ${tool.name ?? "?"}${tool.description ? ` - ${tool.description}` : ""}`,
    )
  }
  return [header, countLine, ...lines, ...extra].join("\n")
}

export const formatText = (result: TextPayload, limit = 6000): string => {
  const body = (result.text ?? "").trim()
  const clipped =
    body.length > limit
      ? `${body.slice(0, limit)}\n...(${body.length - limit} more characters)`
      : body
  return [`${result.title ?? "(untitled)"} | ${result.url ?? ""}`, "", clipped || "(no text)"].join(
    "\n",
  )
}

export const formatDialogLine = (dialog: DialogPayload): string => {
  const kind = dialog.type ?? "dialog"
  const state = dialog.pending
    ? "pending; run tabsmith dialog --accept or --dismiss"
    : dialog.handled
      ? `${dialog.action ?? "handled"}`
      : "open"
  const promptPart =
    dialog.promptText !== undefined
      ? ` prompt=${JSON.stringify(dialog.promptText)}`
      : dialog.defaultPrompt
        ? ` default=${JSON.stringify(dialog.defaultPrompt)}`
        : ""
  return `dialog (${kind}, ${state}): ${JSON.stringify(dialog.message ?? "")}${promptPart}`
}

export const buildObservedContent = (
  summary: string,
  observation: ObservationPayload | undefined,
): ToolContentPart[] => {
  if (!observation) {
    return [{ type: "text", text: summary }]
  }
  if (observation.kind === "snapshot") {
    return [{ type: "text", text: `${summary}\n\n${formatSnapshot(observation)}` }]
  }
  if (observation.kind === "text") {
    return [{ type: "text", text: `${summary}\n\n${formatText(observation)}` }]
  }
  const parts: ToolContentPart[] = [{ type: "text", text: summary }]
  if (observation.data) {
    const mimeType =
      observation.format === "jpeg"
        ? "image/jpeg"
        : observation.format === "webp"
          ? "image/webp"
          : "image/png"
    parts.push({ type: "image", data: observation.data, mimeType })
  }
  return parts
}
