import { cdp, delay, evaluate, injectedScript } from "./cdp.js"

const REF_PATTERN = /^e\d{1,5}$/

const cleanLabel = (source) => `String(${source}).split(" ").filter(Boolean).join(" ").slice(0, 60)`

export const FRAME_OFFSET = `(frames) => {
  let x = 0
  let y = 0
  for (const frame of frames) {
    const fr = frame.getBoundingClientRect()
    const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame)
    x += fr.left + (frame.clientLeft || 0) + (Number.parseFloat(st.paddingLeft) || 0)
    y += fr.top + (frame.clientTop || 0) + (Number.parseFloat(st.paddingTop) || 0)
  }
  return { x, y }
}`

export const VISIBLE_CENTER = `(el, frames) => {
  const middle = (start, end, max) => {
    const clamp = (n) => Math.min(Math.max(n, 0), max)
    return Math.round((clamp(start) + clamp(end)) / 2)
  }
  try {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    const offset = (${FRAME_OFFSET})(frames)
    return {
      x: middle(r.left + offset.x, r.right + offset.x, window.innerWidth),
      y: middle(r.top + offset.y, r.bottom + offset.y, window.innerHeight),
    }
  } catch {
    return null
  }
}`

export function extractTarget(params) {
  const preferInput = Boolean(params?.preferInput)
  if (typeof params?.ref === "string") {
    if (!REF_PATTERN.test(params.ref)) {
      throw new Error("invalid ref; take a fresh snapshot")
    }
    return { ref: params.ref, preferInput }
  }
  if (typeof params?.selector === "string") {
    return { selector: params.selector, preferInput }
  }
  if (typeof params?.targetText === "string" && params.targetText.trim().length > 0) {
    return { text: params.targetText, preferInput }
  }
  if (typeof params?.smartTarget === "string" && params.smartTarget.trim().length > 0) {
    return { smart: params.smartTarget, preferInput }
  }
  return null
}

export async function resolveExpression(target) {
  const resolver = await injectedScript("resolve")
  return `(${resolver})(${JSON.stringify(target)})`
}

export async function checkHitAtPoint(tabId, x, y, target) {
  const finderExpr = target ? await resolveExpression(target) : "null"
  const expression = `(() => {
    const deepElementFromPoint = (doc, px, py) => {
      let cur = doc.elementFromPoint(px, py)
      let ox = px
      let oy = py
      let guard = 0
      while (cur && guard < 12) {
        guard += 1
        if (cur.shadowRoot && cur.shadowRoot.elementFromPoint) {
          const inner = cur.shadowRoot.elementFromPoint(ox, oy)
          if (!inner || inner === cur) break
          cur = inner
          continue
        }
        if (cur.tagName === "IFRAME" || cur.tagName === "FRAME") {
          try {
            if (!cur.contentDocument) break
            const r = cur.getBoundingClientRect()
            const st = (cur.ownerDocument?.defaultView || window).getComputedStyle(cur)
            ox = ox - r.left - (cur.clientLeft || 0) - (Number.parseFloat(st.paddingLeft) || 0)
            oy = oy - r.top - (cur.clientTop || 0) - (Number.parseFloat(st.paddingTop) || 0)
            const inner = cur.contentDocument.elementFromPoint(ox, oy)
            if (!inner) break
            cur = inner
            continue
          } catch {
            break
          }
        }
        break
      }
      return cur
    }
    const containsDeep = (root, node) => {
      let cur = node
      let guard = 0
      while (cur && guard < 30) {
        guard += 1
        if (cur === root) return true
        if (cur.parentNode) {
          cur = cur.parentNode
        } else if (cur.host) {
          cur = cur.host
        } else {
          break
        }
      }
      return false
    }
    const hit = deepElementFromPoint(document, ${x}, ${y})
    const describe = (node) => {
      if (!node || node.nodeType !== 1) return null
      const tag = node.tagName.toLowerCase()
      const id = node.id ? "#" + node.id : ""
      const isPassword = tag === "input" && String(node.type || "").toLowerCase() === "password"
      const valueText = isPassword ? "" : node.value
      const label = String(node.innerText || valueText || node.getAttribute("aria-label") || "")
        .trim()
        .split(/\\s+/)
        .join(" ")
        .slice(0, 48)
      return label ? tag + id + ' "' + label + '"' : tag + id
    }
    const hitElement = describe(hit)
    if (!${target ? "true" : "false"}) return { hitElement }
    const found = ${finderExpr}
    const el = found ? found.el : null
    if (!el) return { hitTarget: false, hitElement }
    const closestLabel = hit && typeof hit.closest === "function" ? hit.closest("label") : null
    const matched = Boolean(
      hit &&
        (hit === el ||
          containsDeep(el, hit) ||
          containsDeep(hit, el) ||
          (closestLabel && closestLabel.control === el)),
    )
    const hitRect = hit && hit.nodeType === 1 ? hit.getBoundingClientRect() : null
    const hitFixed =
      hit && hit.nodeType === 1
        ? (() => {
            let cur = hit
            let guard = 0
            while (cur && cur.nodeType === 1 && guard < 12) {
              guard += 1
              const pos = (cur.ownerDocument?.defaultView || window).getComputedStyle(cur).position
              if (pos === "fixed" || pos === "sticky") return true
              cur = cur.parentElement
            }
            return false
          })()
        : false
    return {
      hitTarget: matched,
      hitElement,
      hitFixed,
      hitHeight: hitRect ? Math.round(hitRect.height) : 0,
    }
  })()`
  try {
    return await evaluate(tabId, expression)
  } catch {
    return null
  }
}

export async function resolvePoint(tabId, params) {
  if (typeof params?.x === "number" && typeof params?.y === "number") {
    return { x: Math.round(params.x), y: Math.round(params.y), label: "coordinates", target: null }
  }
  const target = extractTarget(params)
  if (!target) {
    throw new Error("pointer needs x/y, --ref, --selector, or --target")
  }
  const finderExpr = await resolveExpression(target)

  const point = await evaluate(
    tabId,
    `(async () => {
      const found = ${finderExpr}
      if (!found || !found.el) return null
      const el = found.el
      const frames = found.frames || []
      const box = () => {
        let ox = 0
        let oy = 0
        let clip = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
        for (const frame of frames) {
          const fr = frame.getBoundingClientRect()
          const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame)
          const pl = Number.parseFloat(st.paddingLeft) || 0
          const pt = Number.parseFloat(st.paddingTop) || 0
          const pr = Number.parseFloat(st.paddingRight) || 0
          const pb = Number.parseFloat(st.paddingBottom) || 0
          ox += fr.left + (frame.clientLeft || 0) + pl
          oy += fr.top + (frame.clientTop || 0) + pt
          clip = {
            left: Math.max(clip.left, ox),
            top: Math.max(clip.top, oy),
            right: Math.min(clip.right, ox + fr.width - (frame.clientLeft || 0) * 2 - pl - pr),
            bottom: Math.min(clip.bottom, oy + fr.height - (frame.clientTop || 0) * 2 - pt - pb),
          }
        }
        const r = el.getBoundingClientRect()
        return {
          left: r.left + ox,
          top: r.top + oy,
          right: r.right + ox,
          bottom: r.bottom + oy,
          width: r.width,
          height: r.height,
          clip,
        }
      }
      let rect = box()
      if (rect.width <= 0 || rect.height <= 0) {
        return { collapsed: true }
      }
      const inView =
        rect.top >= rect.clip.top &&
        rect.left >= rect.clip.left &&
        rect.bottom <= rect.clip.bottom &&
        rect.right <= rect.clip.right
      if (!inView) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        for (const frame of frames) {
          frame.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        }
        await new Promise((r) => requestAnimationFrame(() => r()))
        rect = box()
      }
      if (rect.width <= 0 || rect.height <= 0) {
        return { collapsed: true }
      }
      const isPassword =
        el.tagName === "INPUT" && String(el.type || el.getAttribute("type") || "").toLowerCase() === "password"
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        label: ${cleanLabel('el.innerText || (isPassword ? "" : el.value) || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.tagName || ""')},
      }
    })()`,
    true,
  )
  if (!point) {
    throw new Error("target not found; take a fresh snapshot")
  }
  if (point.collapsed) {
    throw new Error("target element has zero size and cannot be clicked")
  }
  return { ...point, target }
}

async function resolveActiveElement(target) {
  const finderExpr = target ? await resolveExpression(target) : "null"
  return `(() => {
    const found = ${finderExpr}
    if (found && found.el) return found.el
    let active = document.activeElement
    let guard = 0
    while (active && guard < 12) {
      guard += 1
      if (active.shadowRoot && active.shadowRoot.activeElement) {
        active = active.shadowRoot.activeElement
        continue
      }
      if (active.tagName === "IFRAME" || active.tagName === "FRAME") {
        try {
          if (active.contentDocument && active.contentDocument.activeElement) {
            active = active.contentDocument.activeElement
            continue
          }
        } catch {
          break
        }
      }
      break
    }
    return active
  })()`
}

export async function focusTarget(tabId, target) {
  const finderExpr = await resolveExpression(target)
  return evaluate(
    tabId,
    `(() => {
      const found = ${finderExpr}
      if (!found || !found.el) return null
      if (typeof found.el.focus === "function") found.el.focus()
      return { center: (${VISIBLE_CENTER})(found.el, found.frames || []) }
    })()`,
  )
}

export async function selectElementContents(tabId, target) {
  const activeExpr = await resolveActiveElement(target)
  const expression = `(() => {
    const el = ${activeExpr}
    if (!el || el === document.body) return false
    if (typeof el.focus === "function") el.focus()
    const tag = el.tagName ? el.tagName.toLowerCase() : ""
    if (tag === "input" || tag === "textarea") {
      if (typeof el.select === "function") {
        el.select()
      } else if (typeof el.setSelectionRange === "function") {
        el.setSelectionRange(0, String(el.value ?? "").length)
      }
      return true
    }
    if (el.isContentEditable) {
      const doc = el.ownerDocument || document
      const range = doc.createRange()
      range.selectNodeContents(el)
      const sel = (doc.defaultView || window).getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(range)
      }
      return true
    }
    return false
  })()`
  return Boolean(await evaluate(tabId, expression))
}

export async function readFieldValue(tabId, target) {
  const activeExpr = await resolveActiveElement(target)
  const expression = `(() => {
    const el = ${activeExpr}
    if (!el) return null
    const tag = el.tagName ? el.tagName.toLowerCase() : ""
    if (tag === "input") {
      const type = String(el.type || el.getAttribute("type") || "").toLowerCase()
      if (type === "password") return null
      return String(el.value ?? "")
    }
    if (tag === "textarea" || tag === "select") return String(el.value ?? "")
    if (el.isContentEditable) return String(el.innerText ?? el.textContent ?? "")
    return null
  })()`
  try {
    return await evaluate(tabId, expression)
  } catch {
    return null
  }
}

export async function nudgeAroundStickyOverlay(tabId, point, hitInfo) {
  const nudge = Math.max(80, (hitInfo?.hitHeight || 80) + 40)
  const delta = point.y < 240 ? -nudge : nudge
  await evaluate(tabId, `window.scrollBy({ top: ${delta}, behavior: "instant" })`).catch(
    () => false,
  )
  await delay(25)
  return resolvePoint(tabId, {
    ...(point.target?.ref ? { ref: point.target.ref } : {}),
    ...(point.target?.selector ? { selector: point.target.selector } : {}),
    ...(point.target?.text ? { targetText: point.target.text } : {}),
    ...(point.target?.smart ? { smartTarget: point.target.smart } : {}),
  })
}

export async function dispatchDrag(tabId, from, dest, modifiers) {
  await cdp(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: from.x,
    y: from.y,
    button: "left",
    clickCount: 1,
    modifiers,
  })
  const steps = 6
  for (let i = 1; i <= steps; i += 1) {
    const curX = Math.round(from.x + ((dest.x - from.x) * i) / steps)
    const curY = Math.round(from.y + ((dest.y - from.y) * i) / steps)
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: curX,
      y: curY,
      buttons: 1,
      modifiers,
    })
    await delay(15)
  }
  await cdp(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: dest.x,
    y: dest.y,
    button: "left",
    clickCount: 1,
    modifiers,
  })
}
