import { cdp } from "./cdp.js"

const MAX_ENTRIES = 200
const DEFAULT_LIMIT = 50
const MAX_TEXT_LENGTH = 2000
const MAX_URL_LENGTH = 500
const MAX_BODY_CHARS = 32_000

const consoleByTab = new Map()
const networkByTab = new Map()
const networkIndexByTab = new Map()

function consoleBuffer(tabId) {
  let list = consoleByTab.get(tabId)
  if (!list) {
    list = []
    consoleByTab.set(tabId, list)
  }
  return list
}

function networkBuffers(tabId) {
  let list = networkByTab.get(tabId)
  let index = networkIndexByTab.get(tabId)
  if (!list || !index) {
    list = []
    index = new Map()
    networkByTab.set(tabId, list)
    networkIndexByTab.set(tabId, index)
  }
  return { list, index }
}

function formatPreview(preview) {
  if (!preview || !Array.isArray(preview.properties) || preview.properties.length === 0) {
    return ""
  }
  const items = preview.properties
    .slice(0, 12)
    .map((prop) => `${prop.name}: ${prop.value ?? prop.type ?? ""}`)
  const suffix = preview.overflow ? ", ..." : ""
  return preview.subtype === "array"
    ? `[${items.join(", ")}${suffix}]`
    : `{${items.join(", ")}${suffix}}`
}

function formatRemoteArg(arg) {
  if (!arg || typeof arg !== "object") {
    return ""
  }
  if (arg.value !== undefined) {
    if (typeof arg.value === "string") {
      return arg.value
    }
    try {
      return JSON.stringify(arg.value)
    } catch {
      return String(arg.value)
    }
  }
  const preview = formatPreview(arg.preview)
  if (preview) {
    return preview
  }
  if (typeof arg.description === "string" && arg.description.length > 0) {
    return arg.description
  }
  if (typeof arg.unserializableValue === "string") {
    return arg.unserializableValue
  }
  return String(arg.type ?? "")
}

function pushConsole(tabId, entry) {
  const list = consoleBuffer(tabId)
  list.push(entry)
  if (list.length > MAX_ENTRIES) {
    list.splice(0, list.length - MAX_ENTRIES)
  }
}

export function recordConsoleApi(tabId, params) {
  const rawType = String(params?.type ?? "log").toLowerCase()
  const level = rawType === "warning" ? "warn" : rawType
  const args = Array.isArray(params?.args) ? params.args : []
  const text = args
    .map(formatRemoteArg)
    .filter((part) => part.length > 0)
    .join(" ")
    .slice(0, MAX_TEXT_LENGTH)
  const frame = params?.stackTrace?.callFrames?.[0]
  pushConsole(tabId, {
    level,
    text,
    ...(typeof frame?.url === "string" && frame.url.length > 0
      ? { url: frame.url.slice(0, MAX_URL_LENGTH) }
      : {}),
    ...(typeof frame?.lineNumber === "number" ? { line: frame.lineNumber + 1 } : {}),
    timestamp: Date.now(),
  })
}

export function recordException(tabId, params) {
  const detail = params?.exceptionDetails
  const text = String(detail?.exception?.description ?? detail?.text ?? "Uncaught exception").slice(
    0,
    MAX_TEXT_LENGTH,
  )
  pushConsole(tabId, {
    level: "error",
    text,
    ...(typeof detail?.url === "string" && detail.url.length > 0
      ? { url: detail.url.slice(0, MAX_URL_LENGTH) }
      : {}),
    ...(typeof detail?.lineNumber === "number" ? { line: detail.lineNumber + 1 } : {}),
    timestamp: Date.now(),
  })
}

export function recordLogEntry(tabId, params) {
  const entry = params?.entry
  if (!entry || typeof entry !== "object") {
    return
  }
  const rawLevel = String(entry.level ?? "info").toLowerCase()
  const level = rawLevel === "warning" ? "warn" : rawLevel
  const source = typeof entry.source === "string" ? `[${entry.source}] ` : ""
  const text = `${source}${String(entry.text ?? "")}`.trim().slice(0, MAX_TEXT_LENGTH)
  if (!text) {
    return
  }
  pushConsole(tabId, {
    level,
    text,
    ...(typeof entry.url === "string" && entry.url.length > 0
      ? { url: entry.url.slice(0, MAX_URL_LENGTH) }
      : {}),
    ...(typeof entry.lineNumber === "number" ? { line: entry.lineNumber + 1 } : {}),
    timestamp: Date.now(),
  })
}

export function recordNetworkRequest(tabId, params) {
  const requestId = params?.requestId
  const rawUrl = String(params?.request?.url ?? "")
  if (typeof requestId !== "string" || !rawUrl || rawUrl.startsWith("data:")) {
    return
  }
  const { list, index } = networkBuffers(tabId)
  const existing = index.get(requestId)
  if (existing) {
    if (params?.redirectResponse) {
      const hops = existing.redirects ?? []
      hops.push({
        url: existing.url,
        status: params.redirectResponse.status,
      })
      existing.redirects = hops
    }
    existing.url = rawUrl.slice(0, MAX_URL_LENGTH)
    existing.method = String(params?.request?.method ?? existing.method)
    return
  }
  const now = Date.now()
  const entry = {
    requestId,
    method: String(params?.request?.method ?? "GET"),
    url: rawUrl.slice(0, MAX_URL_LENGTH),
    type: String(params?.type ?? "Other"),
    failed: false,
    startedAt: now,
    timestamp: now,
  }
  list.push(entry)
  index.set(requestId, entry)
  while (list.length > MAX_ENTRIES) {
    const evicted = list.shift()
    if (evicted) {
      index.delete(evicted.requestId)
    }
  }
}

export function recordNetworkResponse(tabId, params) {
  const entry = networkIndexByTab.get(tabId)?.get(params?.requestId)
  if (!entry) {
    return
  }
  const status = typeof params?.response?.status === "number" ? params.response.status : undefined
  if (status !== undefined) {
    entry.status = status
    if (status >= 400) {
      entry.failed = true
    }
  }
  if (typeof params?.response?.statusText === "string" && params.response.statusText.length > 0) {
    entry.statusText = params.response.statusText
  }
  if (typeof params?.response?.mimeType === "string" && params.response.mimeType.length > 0) {
    entry.mimeType = params.response.mimeType
  }
}

export function recordNetworkFinished(tabId, params) {
  const entry = networkIndexByTab.get(tabId)?.get(params?.requestId)
  if (!entry) {
    return
  }
  entry.durationMs = Math.max(0, Date.now() - entry.startedAt)
  if (typeof params?.encodedDataLength === "number" && params.encodedDataLength >= 0) {
    entry.bytes = Math.round(params.encodedDataLength)
  }
}

export function recordNetworkFailed(tabId, params) {
  const entry = networkIndexByTab.get(tabId)?.get(params?.requestId)
  if (!entry) {
    return
  }
  entry.failed = true
  entry.durationMs = Math.max(0, Date.now() - entry.startedAt)
  entry.errorText = String(params?.errorText ?? "network error")
}

export function clearTelemetry(tabId) {
  consoleByTab.delete(tabId)
  networkByTab.delete(tabId)
  networkIndexByTab.delete(tabId)
}

function clampLimit(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_LIMIT
  }
  return Math.max(1, Math.min(MAX_ENTRIES, Math.round(raw)))
}

export function readConsole(tabId, options = {}) {
  const all = consoleByTab.get(tabId) ?? []
  const buffered = all.length
  const levelFilter =
    typeof options.level === "string" && options.level.trim().length > 0
      ? options.level.trim().toLowerCase()
      : null
  const normalizedLevel = levelFilter === "warning" ? "warn" : levelFilter
  const textFilter =
    typeof options.filter === "string" && options.filter.trim().length > 0
      ? options.filter.trim().toLowerCase()
      : null
  const matched = all.filter((entry) => {
    if (normalizedLevel && normalizedLevel !== "all" && entry.level !== normalizedLevel) {
      return false
    }
    if (textFilter) {
      const hay = `${entry.text} ${entry.url ?? ""}`.toLowerCase()
      if (!hay.includes(textFilter)) {
        return false
      }
    }
    return true
  })
  const limit = clampLimit(options.limit)
  const truncated = matched.length > limit
  const entries = truncated ? matched.slice(matched.length - limit) : matched.slice()
  if (options.clear === true) {
    consoleByTab.delete(tabId)
  }
  return {
    tabId,
    entries,
    total: matched.length,
    buffered,
    ...(truncated ? { truncated: true } : {}),
  }
}

export function readNetwork(tabId, options = {}) {
  const all = networkByTab.get(tabId) ?? []
  const buffered = all.length
  const failedOnly = options.failedOnly === true
  const statusMin =
    typeof options.statusMin === "number" && Number.isFinite(options.statusMin)
      ? options.statusMin
      : null
  const types =
    typeof options.type === "string" && options.type.trim().length > 0
      ? new Set(
          options.type
            .split(",")
            .map((item) => item.trim().toLowerCase())
            .filter((item) => item.length > 0),
        )
      : null
  const urlFilter =
    typeof options.urlFilter === "string" && options.urlFilter.trim().length > 0
      ? options.urlFilter.trim().toLowerCase()
      : null
  const matched = all.filter((entry) => {
    if (failedOnly && !entry.failed) {
      return false
    }
    if (statusMin !== null && (typeof entry.status !== "number" || entry.status < statusMin)) {
      return false
    }
    if (types && !types.has(entry.type.toLowerCase())) {
      return false
    }
    if (urlFilter && !entry.url.toLowerCase().includes(urlFilter)) {
      return false
    }
    return true
  })
  const limit = clampLimit(options.limit)
  const truncated = matched.length > limit
  const slice = truncated ? matched.slice(matched.length - limit) : matched
  const entries = slice.map(({ startedAt: _startedAt, ...publicEntry }) => publicEntry)
  if (options.clear === true) {
    networkByTab.delete(tabId)
    networkIndexByTab.delete(tabId)
  }
  return {
    tabId,
    entries,
    total: matched.length,
    buffered,
    ...(truncated ? { truncated: true } : {}),
  }
}

export async function readNetworkBody(tabId, requestId) {
  if (typeof requestId !== "string" || !requestId.trim()) {
    throw new Error("network body needs a requestId")
  }
  const entry = networkIndexByTab.get(tabId)?.get(requestId.trim())
  const response = await cdp(tabId, "Network.getResponseBody", { requestId: requestId.trim() })
  const raw = String(response?.body ?? "")
  const truncated = raw.length > MAX_BODY_CHARS
  return {
    tabId,
    requestId: requestId.trim(),
    ...(entry ? { url: entry.url, status: entry.status, mimeType: entry.mimeType } : {}),
    base64Encoded: Boolean(response?.base64Encoded),
    body: truncated ? raw.slice(0, MAX_BODY_CHARS) : raw,
    totalLength: raw.length,
    ...(truncated ? { truncated: true } : {}),
  }
}
