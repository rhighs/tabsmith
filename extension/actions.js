import { cdp, delay, ensureAttached, evaluate, withClipboardLock } from "./cdp.js"
import { trySelectOption } from "./controls.js"
import { pointAt } from "./cursor.js"
import {
  assertNoPendingDialog,
  currentDialogOutcome,
  hasPendingDialog,
  raceWithPendingDialog,
  withDialogPolicy,
} from "./dialogs.js"
import {
  checkHitAtPoint,
  dispatchDrag,
  extractTarget,
  focusTarget,
  nudgeAroundStickyOverlay,
  readFieldValue,
  resolveExpression,
  resolvePoint,
  selectElementContents,
} from "./dom.js"
import { dispatchKeyChord, dispatchTextKeystrokes, parseModifierMask } from "./keys.js"
import { observeTab } from "./observe.js"
import { waitForCondition, waitForLoad } from "./settle.js"
import { drainOpenedTabs } from "./tabs.js"

export { extractTarget, resolvePoint } from "./dom.js"

const VALID_BUTTONS = new Set(["left", "right", "middle"])

async function runWithScopedClipboard(tabId, useClipboard, action) {
  if (!useClipboard) {
    return action()
  }
  return withClipboardLock(async () => {
    const currentTab = await chrome.tabs.get(tabId).catch(() => null)
    const [previousActive] = await chrome.tabs.query({
      active: true,
      windowId: currentTab?.windowId,
    })
    const switched = Boolean(previousActive && previousActive.id !== tabId)
    if (switched) {
      await chrome.tabs.update(tabId, { active: true })
      await delay(30)
    }
    try {
      return await action()
    } finally {
      if (switched && previousActive?.id !== undefined) {
        const [stillActive] = await chrome.tabs.query({
          active: true,
          windowId: currentTab?.windowId,
        })
        if (stillActive?.id === tabId) {
          await chrome.tabs.update(previousActive.id, { active: true }).catch(() => false)
        }
      }
    }
  })
}

export async function pointerAction(tab, params) {
  const tabId = tab.id
  return withDialogPolicy(tabId, params?.dialog, params?.dialogPrompt, async () => {
    await ensureAttached(tabId)
    assertNoPendingDialog(tabId)
    const sessionId = params?.sessionId
    let point = await resolvePoint(tabId, params)
    pointAt(tabId, [point], { sessionId })
    const urlBefore = (await chrome.tabs.get(tabId).catch(() => tab))?.url ?? ""
    drainOpenedTabs(tabId)

    const button = VALID_BUTTONS.has(params?.button) ? params.button : "left"
    const modifiers = parseModifierMask(params?.modifiers)
    const rawClickCount = typeof params?.clickCount === "number" ? Math.round(params.clickCount) : 1
    const clickCount = Math.max(1, Math.min(3, rawClickCount))
    const shouldClick = Boolean(params?.click) || clickCount > 1 || button !== "left"
    const hasText = typeof params?.text === "string"
    const dragTo = params?.dragTo

    if (hasText && point.target) {
      const selectOutcome = await trySelectOption(tabId, point.target, params.text)
      if (selectOutcome.isSelect) {
        if (params?.waitFor && !hasPendingDialog(tabId)) {
          await waitForCondition(tabId, params.waitFor)
        }
        const dialog = currentDialogOutcome(tabId)
        const observation = dialog?.pending ? undefined : await observeTab(tabId, params?.observe)
        return {
          tabId,
          x: point.x,
          y: point.y,
          clicked: false,
          target: point.label,
          value: selectOutcome.value,
          selectedLabel: selectOutcome.label,
          ...(dialog ? { dialog } : {}),
          ...(observation ? { observation } : {}),
        }
      }
    }

    let clicked = false
    let dragged = false
    let hitInfo = null
    let dialogInterrupted = false
    let value

    await runWithScopedClipboard(tabId, params?.clipboard === true, async () => {
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        modifiers,
      })

      if (dragTo && typeof dragTo === "object") {
        const dest = await resolvePoint(tabId, dragTo)
        pointAt(tabId, [point, dest], { sessionId })
        await dispatchDrag(tabId, point, dest, modifiers)
        dragged = true
        return
      }

      if (shouldClick) {
        hitInfo = await checkHitAtPoint(tabId, point.x, point.y, point.target)
        if (hitInfo && hitInfo.hitTarget === false && hitInfo.hitFixed && point.target) {
          point = await nudgeAroundStickyOverlay(tabId, point, hitInfo)
          hitInfo = await checkHitAtPoint(tabId, point.x, point.y, point.target)
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: point.x,
            y: point.y,
            modifiers,
          })
        }
        pointAt(tabId, [point], { click: true, sessionId })
        for (let step = 1; step <= clickCount; step += 1) {
          const down = await raceWithPendingDialog(
            tabId,
            cdp(tabId, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: point.x,
              y: point.y,
              button,
              clickCount: step,
              modifiers,
            }),
          )
          if (down.interrupted) {
            dialogInterrupted = true
            break
          }
          await delay(15)
          const up = await raceWithPendingDialog(
            tabId,
            cdp(tabId, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: point.x,
              y: point.y,
              button,
              clickCount: step,
              modifiers,
            }),
          )
          if (up.interrupted) {
            dialogInterrupted = true
            break
          }
          if (step < clickCount) {
            await delay(25)
          }
        }
        clicked = true
      }

      if (dialogInterrupted || hasPendingDialog(tabId)) {
        return
      }

      const typeText = async (text) => {
        if (params?.keystrokes === true) {
          await dispatchTextKeystrokes(tabId, text)
        } else {
          await cdp(tabId, "Input.insertText", { text })
        }
      }

      if (params?.replace === true) {
        if (!clicked && point.target) {
          await focusTarget(tabId, point.target)
        }
        const selected = await selectElementContents(tabId, point.target)
        if (selected) {
          await dispatchKeyChord(tabId, "Backspace")
        }
        if (hasText && params.text.length > 0) {
          await typeText(params.text)
        }
        value = await readFieldValue(tabId, point.target)
      } else if (hasText && params.text.length > 0) {
        if (!clicked && point.target) {
          await focusTarget(tabId, point.target)
        }
        await typeText(params.text)
        value = await readFieldValue(tabId, point.target)
      }
    })

    if (clicked && !dialogInterrupted) {
      await delay(40)
      if (!hasPendingDialog(tabId)) {
        await waitForLoad(tabId)
      }
    }

    if (dialogInterrupted || hasPendingDialog(tabId)) {
      const dialog = currentDialogOutcome(tabId)
      return {
        tabId,
        x: point.x,
        y: point.y,
        clicked,
        ...(clicked && clickCount > 1 ? { clickCount } : {}),
        ...(button !== "left" ? { button } : {}),
        target: point.label,
        ...(hitInfo && typeof hitInfo.hitTarget === "boolean"
          ? { hitTarget: hitInfo.hitTarget }
          : {}),
        ...(hitInfo?.hitElement ? { hitElement: hitInfo.hitElement } : {}),
        ...(dialog ? { dialog } : {}),
      }
    }

    if (params?.waitFor && !hasPendingDialog(tabId)) {
      await waitForCondition(tabId, params.waitFor)
    }

    const dialog = currentDialogOutcome(tabId)
    const observation = dialog?.pending ? undefined : await observeTab(tabId, params?.observe)
    const urlAfter = (await chrome.tabs.get(tabId).catch(() => tab))?.url ?? urlBefore
    const urlChanged = clicked ? urlAfter !== urlBefore : undefined
    const openedTabIds = drainOpenedTabs(tabId)
    const warning =
      hasText && !clicked && !point.target
        ? "typed into currently focused element (pass --click with --x/--y to focus coordinates first)"
        : undefined

    return {
      tabId,
      x: point.x,
      y: point.y,
      clicked,
      ...(dragged ? { dragged: true } : {}),
      ...(clicked && clickCount > 1 ? { clickCount } : {}),
      ...(button !== "left" ? { button } : {}),
      target: point.label,
      ...(typeof value === "string" ? { value } : {}),
      ...(clicked ? { urlChanged, url: urlAfter } : {}),
      ...(openedTabIds.length > 0 ? { openedTabIds } : {}),
      ...(warning ? { warning } : {}),
      ...(hitInfo && typeof hitInfo.hitTarget === "boolean"
        ? { hitTarget: hitInfo.hitTarget }
        : {}),
      ...(hitInfo?.hitElement ? { hitElement: hitInfo.hitElement } : {}),
      ...(dialog ? { dialog } : {}),
      ...(observation ? { observation } : {}),
    }
  })
}

export async function keyAction(tab, params) {
  const tabId = tab.id
  return withDialogPolicy(tabId, params?.dialog, params?.dialogPrompt, async () => {
    await ensureAttached(tabId)
    assertNoPendingDialog(tabId)
    const target = extractTarget(params)
    if (target) {
      const focused = await focusTarget(tabId, target)
      if (!focused) {
        throw new Error("target not found; take a fresh snapshot")
      }
      if (focused.center) {
        pointAt(tabId, [focused.center], { sessionId: params?.sessionId })
      }
    }
    const urlBefore = (await chrome.tabs.get(tabId).catch(() => tab))?.url ?? ""
    drainOpenedTabs(tabId)
    const repeat = typeof params?.repeat === "number" ? params.repeat : 1
    const dispatched = await raceWithPendingDialog(
      tabId,
      dispatchKeyChord(tabId, params?.key, repeat),
    )
    if (dispatched.interrupted || hasPendingDialog(tabId)) {
      const dialog = currentDialogOutcome(tabId)
      return {
        tabId,
        key: params?.key,
        repeat: Math.max(1, Math.min(20, Math.round(repeat || 1))),
        urlChanged: false,
        url: urlBefore,
        ...(dialog ? { dialog } : {}),
      }
    }
    const parsed = dispatched.value
    await delay(40)
    if (!hasPendingDialog(tabId)) {
      await waitForLoad(tabId)
    }
    if (params?.waitFor && !hasPendingDialog(tabId)) {
      await waitForCondition(tabId, params.waitFor)
    }
    const dialog = currentDialogOutcome(tabId)
    const observation = dialog?.pending ? undefined : await observeTab(tabId, params?.observe)
    const urlAfter = (await chrome.tabs.get(tabId).catch(() => tab))?.url ?? urlBefore
    const openedTabIds = drainOpenedTabs(tabId)
    return {
      tabId,
      key: params?.key,
      code: parsed.code,
      modifiers: parsed.modifiers,
      repeat: Math.max(1, Math.min(20, Math.round(repeat || 1))),
      urlChanged: urlAfter !== urlBefore,
      url: urlAfter,
      ...(openedTabIds.length > 0 ? { openedTabIds } : {}),
      ...(dialog ? { dialog } : {}),
      ...(observation ? { observation } : {}),
    }
  })
}

export async function uploadAction(tab, params) {
  const tabId = tab.id
  const files = Array.isArray(params?.files)
    ? params.files.filter((f) => typeof f === "string")
    : []
  if (files.length === 0) {
    throw new Error("upload needs at least one file path")
  }
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)
  const target = extractTarget(params) ?? { selector: 'input[type="file"]' }
  const finderExpr = await resolveExpression(target)

  const evaluated = await cdp(tabId, "Runtime.evaluate", {
    expression: `(() => {
      const found = ${finderExpr}
      const el = found ? found.el : null
      if (!el) return null
      if (el.tagName === "INPUT" && String(el.type).toLowerCase() === "file") return el
      if (el.tagName === "LABEL" && el.control && el.control.type === "file") return el.control
      const nested = el.querySelector && el.querySelector('input[type="file"]')
      return nested || null
    })()`,
    returnByValue: false,
  })
  const objectId = evaluated.result?.objectId
  if (!objectId) {
    throw new Error("file input not found; take a fresh snapshot or pass --selector")
  }

  try {
    await cdp(tabId, "DOM.setFileInputFiles", { objectId, files })
  } finally {
    await cdp(tabId, "Runtime.releaseObject", { objectId }).catch(() => false)
  }

  await delay(30)
  if (params?.waitFor) {
    await waitForCondition(tabId, params.waitFor)
  }
  const observation = await observeTab(tabId, params?.observe)
  return {
    tabId,
    files: files.map((file) => file.split("/").pop() ?? file),
    count: files.length,
    ...(observation ? { observation } : {}),
  }
}

export async function copyElementValue(tab, params) {
  const tabId = tab.id
  await waitForLoad(tabId)
  await ensureAttached(tabId)
  assertNoPendingDialog(tabId)
  const target = extractTarget(params)
  if (!target) {
    throw new Error("copy needs --ref or --selector")
  }
  const finderExpr = await resolveExpression(target)
  const found = await evaluate(
    tabId,
    `(() => {
      const hit = ${finderExpr}
      const el = hit ? hit.el : null
      if (!el) return null
      const tag = el.tagName.toLowerCase()
      if (tag === "input" && String(el.type || el.getAttribute("type") || "").toLowerCase() === "password") {
        return { error: "refusing to copy value from password input" }
      }
      if (tag === "input" || tag === "textarea" || tag === "select") {
        return { value: String(el.value ?? "") }
      }
      const clip = el.getAttribute("data-clipboard-text")
      if (clip !== null) return { value: String(clip) }
      const text = String(el.innerText ?? el.textContent ?? "")
      if (text.length > 0) return { value: text }
      const attr = el.getAttribute("value") ?? el.getAttribute("aria-label") ?? ""
      return { value: String(attr) }
    })()`,
  )
  if (!found) {
    throw new Error("target not found; take a fresh snapshot")
  }
  if (found.error) {
    throw new Error(found.error)
  }
  return { tabId, value: found.value }
}
