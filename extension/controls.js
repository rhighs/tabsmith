import { cdp, ensureAttached, evaluate, injectedScript, markAction } from "./cdp.js"
import { pointAt } from "./cursor.js"
import { assertNoPendingDialog, currentDialogOutcome, hasPendingDialog } from "./dialogs.js"
import { VISIBLE_CENTER } from "./dom.js"
import { observeTab } from "./observe.js"
import { keepPainting } from "./painting.js"
import { waitForCondition, waitForFrame } from "./settle.js"

const VALID_DIRECTIONS = new Set(["up", "down", "left", "right", "top", "bottom"])

async function resolveExpr(target) {
  const resolver = await injectedScript("resolve")
  return `(${resolver})(${JSON.stringify(target)})`
}

export async function trySelectOption(tabId, target, desiredValue) {
  if (!target || typeof desiredValue !== "string") {
    return { isSelect: false }
  }
  const finderExpr = await resolveExpr(target)
  markAction(tabId)
  const outcome = await evaluate(
    tabId,
    `(() => {
      const found = ${finderExpr}
      const el = found ? found.el : null
      if (!el || el.tagName !== "SELECT") return { isSelect: false }
      const raw = ${JSON.stringify(desiredValue)}
      const wanted = raw.trim().toLowerCase()
      const options = Array.from(el.options || [])
      let match = options.find((opt) => opt.value === raw)
      if (!match) match = options.find((opt) => String(opt.text || "").trim() === raw.trim())
      if (!match) {
        match = options.find(
          (opt) =>
            String(opt.value || "").toLowerCase() === wanted ||
            String(opt.text || "").trim().toLowerCase() === wanted,
        )
      }
      if (!match) {
        const preview = options
          .slice(0, 10)
          .map((opt) => opt.text ? opt.text.trim() + " (" + opt.value + ")" : opt.value)
          .join(", ")
        return { isSelect: true, error: "option not found: " + JSON.stringify(raw) + "; available: " + preview }
      }
      if (match.disabled || (match.parentElement?.tagName === "OPTGROUP" && match.parentElement.disabled)) {
        return { isSelect: true, error: "option is disabled: " + JSON.stringify(raw) }
      }
      if (typeof el.focus === "function") el.focus()
      el.value = match.value
      match.selected = true
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }))
      return {
        isSelect: true,
        value: String(el.value ?? ""),
        label: String(match.text || "").trim(),
      }
    })()`,
  )
  if (outcome?.error) {
    throw new Error(outcome.error)
  }
  return outcome ?? { isSelect: false }
}

export async function scrollAction(tab, params, target) {
  const tabId = tab.id
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)

  const direction =
    typeof params?.direction === "string" && params.direction.trim().length > 0
      ? params.direction.trim().toLowerCase()
      : null
  if (direction && !VALID_DIRECTIONS.has(direction)) {
    throw new Error(
      `invalid scroll direction: ${direction} (use up, down, left, right, top, or bottom)`,
    )
  }
  const intoView = params?.intoView === true || (Boolean(target) && !direction)
  const amount =
    typeof params?.amount === "number" && Number.isFinite(params.amount) && params.amount > 0
      ? Math.round(params.amount)
      : 600
  const finderExpr = target ? await resolveExpr(target) : "null"
  markAction(tabId)
  keepPainting(tabId)

  if (params?.wheel === true && direction && direction !== "top" && direction !== "bottom") {
    const center = await evaluate(
      tabId,
      `(() => {
        const hasTarget = ${target ? "true" : "false"}
        if (hasTarget) {
          const found = ${finderExpr}
          if (!found || !found.el) return { error: "scroll target not found; take a fresh snapshot" }
          const r = found.el.getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        }
        return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) }
      })()`,
    )
    if (center?.error) {
      throw new Error(center.error)
    }
    const deltaX = direction === "right" ? amount : direction === "left" ? -amount : 0
    const deltaY = direction === "down" ? amount : direction === "up" ? -amount : 0
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: center.x,
      y: center.y,
      deltaX,
      deltaY,
    })
    await waitForFrame(tabId)
  }

  const { center, ...metrics } = await evaluate(
    tabId,
    `(() => {
      const direction = ${JSON.stringify(direction)}
      const amount = ${amount}
      const intoView = ${intoView ? "true" : "false"}
      const wheel = ${params?.wheel === true ? "true" : "false"}
      const hasTarget = ${target ? "true" : "false"}
      let el = null
      let frames = []
      if (hasTarget) {
        const found = ${finderExpr}
        if (!found || !found.el) return { error: "scroll target not found; take a fresh snapshot" }
        el = found.el
        frames = found.frames || []
      }
      if (intoView && el) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        for (const frame of frames) {
          frame.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        }
      }
      const centerOfTarget = () => (el ? (${VISIBLE_CENTER})(el, frames) : null)
      const isScrollable = (node) =>
        Boolean(node) &&
        (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)
      if (direction && !wheel) {
        if (el && isScrollable(el)) {
          if (direction === "down") el.scrollBy({ top: amount, behavior: "instant" })
          else if (direction === "up") el.scrollBy({ top: -amount, behavior: "instant" })
          else if (direction === "right") el.scrollBy({ left: amount, behavior: "instant" })
          else if (direction === "left") el.scrollBy({ left: -amount, behavior: "instant" })
          else if (direction === "top") el.scrollTo({ top: 0, behavior: "instant" })
          else if (direction === "bottom") el.scrollTo({ top: el.scrollHeight, behavior: "instant" })
          return {
            center: centerOfTarget(),
            container: el.tagName.toLowerCase() + (el.id ? "#" + el.id : ""),
            scrollX: Math.round(el.scrollLeft),
            scrollY: Math.round(el.scrollTop),
            maxScrollX: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
            maxScrollY: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
            viewportWidth: Math.round(el.clientWidth),
            viewportHeight: Math.round(el.clientHeight),
          }
        }
        const doc = document.scrollingElement || document.documentElement || document.body
        if (direction === "down") window.scrollBy({ top: amount, behavior: "instant" })
        else if (direction === "up") window.scrollBy({ top: -amount, behavior: "instant" })
        else if (direction === "right") window.scrollBy({ left: amount, behavior: "instant" })
        else if (direction === "left") window.scrollBy({ left: -amount, behavior: "instant" })
        else if (direction === "top") window.scrollTo({ top: 0, behavior: "instant" })
        else if (direction === "bottom") window.scrollTo({ top: doc ? doc.scrollHeight : 999999, behavior: "instant" })
      }
      const doc = document.scrollingElement || document.documentElement || document.body
      return {
        center: centerOfTarget(),
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
        maxScrollX: Math.max(0, Math.round((doc ? doc.scrollWidth : 0) - window.innerWidth)),
        maxScrollY: Math.max(0, Math.round((doc ? doc.scrollHeight : 0) - window.innerHeight)),
        viewportWidth: Math.round(window.innerWidth),
        viewportHeight: Math.round(window.innerHeight),
      }
    })()`,
  )
  if (metrics.error) {
    throw new Error(metrics.error)
  }
  if (center) {
    pointAt(tabId, [center], { sessionId: params?.sessionId })
  }
  await waitForFrame(tabId)
  if (params?.waitFor && !hasPendingDialog(tabId)) {
    await waitForCondition(tabId, params.waitFor)
  }
  const dialog = currentDialogOutcome(tabId)
  const observation = dialog?.pending ? undefined : await observeTab(tabId, params?.observe)
  return {
    tabId,
    ...(direction ? { direction } : {}),
    ...(intoView ? { intoView: true } : {}),
    ...metrics,
    ...(dialog ? { dialog } : {}),
    ...(observation ? { observation } : {}),
  }
}
