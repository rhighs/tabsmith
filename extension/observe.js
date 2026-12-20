import { cdp, ensureAttached, evaluate, injectedScript } from "./cdp.js"
import { settlePage, waitForLoad } from "./settle.js"

const lastSnapshotByTab = new Map()

function elementSignature(el) {
  return [
    el.tag ?? "",
    el.role ?? "",
    el.type ?? "",
    el.text ?? "",
    el.value ?? "",
    el.checked ? "chk" : "",
    el.selected ? "sel" : "",
    el.disabled ? "dis" : "",
    el.expanded === undefined ? "" : el.expanded ? "exp" : "col",
    el.href ?? "",
  ].join("|")
}

function computeSnapshotDiff(previous, current) {
  const prevEls = previous?.elements ?? []
  const currEls = current?.elements ?? []
  const prevKeyMap = new Map()
  for (const el of prevEls) {
    const key = `${el.tag ?? ""}|${el.role ?? ""}|${el.text ?? ""}|${el.href ?? ""}`
    prevKeyMap.set(key, el)
  }
  const currKeyMap = new Map()
  const added = []
  const changed = []
  for (const el of currEls) {
    const key = `${el.tag ?? ""}|${el.role ?? ""}|${el.text ?? ""}|${el.href ?? ""}`
    currKeyMap.set(key, el)
    const prior = prevKeyMap.get(key)
    if (!prior) {
      added.push(el)
    } else if (elementSignature(prior) !== elementSignature(el)) {
      changed.push({ before: prior, after: el })
    }
  }
  const removed = []
  for (const el of prevEls) {
    const key = `${el.tag ?? ""}|${el.role ?? ""}|${el.text ?? ""}|${el.href ?? ""}`
    if (!currKeyMap.has(key)) {
      removed.push(el)
    }
  }
  return {
    title: current.title,
    url: current.url,
    urlChanged: previous ? previous.url !== current.url : false,
    previousCount: prevEls.length,
    currentCount: currEls.length,
    added,
    removed,
    changed,
    ...(current.crossOriginFrames ? { crossOriginFrames: current.crossOriginFrames } : {}),
  }
}

export async function captureText(tabId, options = {}) {
  const current = await chrome.tabs.get(tabId).catch(() => null)
  const rawMax =
    typeof options.maxChars === "number" && Number.isFinite(options.maxChars)
      ? Math.round(options.maxChars)
      : 12_000
  const maxChars = Math.max(100, Math.min(200_000, rawMax))
  const selector =
    typeof options.selector === "string" && options.selector.trim().length > 0
      ? options.selector.trim()
      : null
  let found
  if (selector) {
    const resolver = await injectedScript("resolve")
    found = await evaluate(
      tabId,
      `(() => {
        const hit = (${resolver})(${JSON.stringify({ selector })})
        if (!hit || !hit.el) return { error: "selector not found: " + ${JSON.stringify(selector)} }
        const full = String(hit.el.innerText ?? hit.el.textContent ?? "")
        return { text: full.slice(0, ${maxChars}), totalLength: full.length, truncated: full.length > ${maxChars} }
      })()`,
    )
    if (found?.error) {
      throw new Error(found.error)
    }
  } else {
    found = await evaluate(
      tabId,
      `(() => {
        const chunks = []
        const collect = (root) => {
          if (root.body) {
            const t = String(root.body.innerText || "").trim()
            if (t) chunks.push(t)
          }
          const nodes = root.querySelectorAll ? root.querySelectorAll("*") : []
          for (const node of nodes) {
            if (node.shadowRoot) {
              const st = String(node.shadowRoot.textContent || "").trim()
              if (st) chunks.push(st)
            }
            if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
              try {
                if (node.contentDocument) collect(node.contentDocument)
              } catch {
                void 0
              }
            }
          }
        }
        collect(document)
        const full = chunks.join("\\n\\n")
        return { text: full.slice(0, ${maxChars}), totalLength: full.length, truncated: full.length > ${maxChars} }
      })()`,
    )
  }
  return {
    title: current?.title ?? "",
    url: current?.url ?? "",
    text: found?.text ?? "",
    ...(selector ? { selector } : {}),
    ...(typeof found?.totalLength === "number" ? { totalLength: found.totalLength } : {}),
    ...(found?.truncated === true ? { truncated: true } : {}),
  }
}

export async function captureAxTree(tabId, options = {}) {
  const current = await chrome.tabs.get(tabId).catch(() => null)
  await cdp(tabId, "Accessibility.enable", {}).catch(() => false)
  const tree = await cdp(tabId, "Accessibility.getFullAXTree", {})
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes : []
  const byId = new Map()
  for (const node of nodes) {
    byId.set(node.nodeId, node)
  }
  const filter =
    typeof options.filter === "string" && options.filter.trim()
      ? options.filter.trim().toLowerCase()
      : null
  const limit = Math.max(1, Math.min(500, typeof options.limit === "number" ? options.limit : 200))
  const SKIP_ROLES = new Set(["none", "generic", "InlineTextBox", "StaticText", "LineBreak"])
  const lines = []
  const visit = (id, depth) => {
    if (lines.length >= limit) {
      return
    }
    const node = byId.get(id)
    if (!node) {
      return
    }
    const role = String(node.role?.value ?? "")
    const name = String(node.name?.value ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 100)
    const val = node.value?.value !== undefined ? String(node.value.value).slice(0, 80) : ""
    const keep =
      !node.ignored && role && !SKIP_ROLES.has(role) && (name || val || role === "RootWebArea")
    if (keep) {
      const props = []
      for (const p of node.properties ?? []) {
        if (
          (p.name === "checked" ||
            p.name === "selected" ||
            p.name === "disabled" ||
            p.name === "expanded" ||
            p.name === "focused" ||
            p.name === "required" ||
            p.name === "invalid") &&
          p.value?.value === true
        ) {
          props.push(p.name)
        }
      }
      const line = `${"  ".repeat(Math.min(depth, 8))}${role}${name ? ` "${name}"` : ""}${val && val !== name ? ` value="${val}"` : ""}${props.length ? ` [${props.join(",")}]` : ""}`
      if (!filter || line.toLowerCase().includes(filter)) {
        lines.push(line)
      }
    }
    const nextDepth = keep ? depth + 1 : depth
    for (const childId of node.childIds ?? []) {
      visit(childId, nextDepth)
    }
  }
  if (nodes[0]?.nodeId) {
    visit(nodes[0].nodeId, 0)
  }
  return {
    title: current?.title ?? "",
    url: current?.url ?? "",
    axLines: lines,
    total: lines.length,
  }
}

async function mountAnnotations(tabId, elements) {
  const items = elements
    .filter((item) => item.rect && !item.offscreen)
    .map((item) => ({
      ref: item.ref,
      x: item.rect.x,
      y: item.rect.y,
      w: item.rect.width,
      h: item.rect.height,
    }))
  await evaluate(
    tabId,
    `(async () => {
      const existing = document.querySelector("[data-tabsmith-annotate]")
      if (existing) existing.remove()
      const host = document.createElement("div")
      host.setAttribute("data-tabsmith-annotate", "")
      host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none"
      for (const item of ${JSON.stringify(items)}) {
        const box = document.createElement("div")
        box.style.cssText = "position:fixed;border:1.5px solid #ef6642;border-radius:3px;box-sizing:border-box"
        box.style.left = item.x + "px"
        box.style.top = item.y + "px"
        box.style.width = item.w + "px"
        box.style.height = item.h + "px"
        host.appendChild(box)
        const tag = document.createElement("div")
        tag.textContent = item.ref
        tag.style.cssText =
          "position:fixed;background:#ef6642;color:#111;font:700 10px/1 monospace;padding:2px 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.4)"
        tag.style.left = Math.max(0, item.x) + "px"
        tag.style.top = Math.max(0, item.y - 12) + "px"
        host.appendChild(tag)
      }
      document.documentElement.appendChild(host)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })()`,
    true,
  )
}

async function clearAnnotations(tabId) {
  await evaluate(
    tabId,
    `(() => { const existing = document.querySelector("[data-tabsmith-annotate]"); if (existing) existing.remove() })()`,
  ).catch(() => false)
}

export async function captureScreenshot(tabId, options = {}) {
  const viewport = await evaluate(
    tabId,
    `({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 })`,
  ).catch(() => undefined)
  const format = options.format === "jpeg" || options.format === "webp" ? options.format : "png"
  const cdpParams = {
    format,
    ...(format !== "png" && typeof options.quality === "number"
      ? { quality: Math.max(1, Math.min(100, Math.round(options.quality))) }
      : {}),
    ...(options.fullPage === true ? { captureBeyondViewport: true } : {}),
  }

  if (options.ref || options.selector) {
    const resolver = await injectedScript("resolve")
    const target = options.ref ? { ref: options.ref } : { selector: options.selector }
    const box = await evaluate(
      tabId,
      `(() => {
        const found = (${resolver})(${JSON.stringify(target)})
        if (!found || !found.el) return null
        found.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        const frames = found.frames || []
        let ox = 0
        let oy = 0
        for (const frame of frames) {
          const fr = frame.getBoundingClientRect()
          const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame)
          ox += fr.left + (frame.clientLeft || 0) + (Number.parseFloat(st.paddingLeft) || 0)
          oy += fr.top + (frame.clientTop || 0) + (Number.parseFloat(st.paddingTop) || 0)
        }
        const r = found.el.getBoundingClientRect()
        return {
          x: Math.max(0, r.left + ox + (window.scrollX || 0)),
          y: Math.max(0, r.top + oy + (window.scrollY || 0)),
          width: Math.max(1, r.width),
          height: Math.max(1, r.height),
          scale: 1,
        }
      })()`,
    )
    if (!box) {
      throw new Error("screenshot target not found; take a fresh snapshot")
    }
    cdpParams.clip = box
    cdpParams.captureBeyondViewport = true
  }

  if (options.annotate === true) {
    const snap = await captureSnapshot(tabId, {})
    try {
      await mountAnnotations(tabId, snap.elements ?? [])
      const shot = await cdp(tabId, "Page.captureScreenshot", cdpParams)
      return {
        tabId,
        data: shot.data,
        format,
        annotated: true,
        elements: snap.elements ?? [],
        ...(viewport ? { viewport } : {}),
      }
    } finally {
      await clearAnnotations(tabId)
    }
  }
  const shot = await cdp(tabId, "Page.captureScreenshot", cdpParams)
  return { tabId, data: shot.data, format, ...(viewport ? { viewport } : {}) }
}

export async function captureSnapshot(tabId, options = {}) {
  if (options.ax === true) {
    return captureAxTree(tabId, options)
  }
  const script = await injectedScript("snapshot")
  const payload = {
    ...(typeof options.scope === "string" ? { scope: options.scope } : {}),
    ...(typeof options.filter === "string" ? { filter: options.filter } : {}),
    ...(typeof options.limit === "number" ? { limit: options.limit } : {}),
  }
  const snap = await evaluate(tabId, `(${script})(${JSON.stringify(payload)})`)
  const previous = lastSnapshotByTab.get(tabId)
  if (!options.scope && !options.filter) {
    lastSnapshotByTab.set(tabId, snap)
  }
  if (options.diff === true) {
    return {
      diff: true,
      ...computeSnapshotDiff(previous, snap),
    }
  }
  return snap
}

export async function evalAction(tabId, params = {}) {
  const expr = typeof params.expression === "string" ? params.expression.trim() : ""
  if (!expr) {
    throw new Error("eval needs a JavaScript expression")
  }
  const wrapped = `(async () => {
    const __res = await (async () => (${expr}))()
    if (__res === undefined) return { type: "undefined", value: null }
    try {
      return { type: typeof __res, json: JSON.stringify(__res) }
    } catch {
      return { type: typeof __res, text: String(__res) }
    }
  })()`
  const evaluated = await evaluate(tabId, wrapped, true)
  const raw =
    typeof evaluated?.json === "string"
      ? evaluated.json
      : typeof evaluated?.text === "string"
        ? evaluated.text
        : "undefined"
  return {
    tabId,
    type: evaluated?.type ?? "undefined",
    value: raw,
  }
}

export async function observeTab(tabId, mode, options = {}) {
  if (!mode || mode === "none") {
    return undefined
  }
  if (mode !== "snapshot" && mode !== "text" && mode !== "screenshot") {
    throw new Error(`invalid observe mode: ${mode}`)
  }
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  if (options.settle !== false) {
    await settlePage(tabId, { maxWaitMs: options.maxWaitMs ?? 2000 })
  }
  if (mode === "snapshot") {
    return { kind: "snapshot", ...(await captureSnapshot(tabId, options)) }
  }
  if (mode === "text") {
    return { kind: "text", ...(await captureText(tabId)) }
  }
  return { kind: "screenshot", ...(await captureScreenshot(tabId, options)) }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  lastSnapshotByTab.delete(tabId)
})
