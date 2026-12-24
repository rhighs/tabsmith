import { extractTarget, keyAction, pointerAction } from "./actions.js"
import { ensureAttached } from "./cdp.js"
import { scrollAction } from "./controls.js"
import { assertNoPendingDialog, hasPendingDialog, withDialogPolicy } from "./dialogs.js"
import { captureSnapshot, evalAction, observeTab } from "./observe.js"
import { settlePage, waitForCondition, waitForLoad } from "./settle.js"

export const MAX_BATCH_STEPS = 50
export const DEFAULT_BATCH_TIMEOUT_MS = 30_000
export const MAX_BATCH_TIMEOUT_MS = 60_000

function normalizeTargetFields(step, preferInput) {
  const target = step?.target
  if (typeof target === "string" && target.trim().length > 0) {
    return { smartTarget: target.trim(), preferInput }
  }
  if (target && typeof target === "object") {
    return {
      ...(typeof target.ref === "string" ? { ref: target.ref } : {}),
      ...(typeof target.selector === "string" ? { selector: target.selector } : {}),
      ...(typeof target.text === "string" ? { targetText: target.text } : {}),
      preferInput,
    }
  }
  return {
    ...(typeof step?.ref === "string" ? { ref: step.ref } : {}),
    ...(typeof step?.selector === "string" ? { selector: step.selector } : {}),
    ...(typeof step?.targetText === "string"
      ? { targetText: step.targetText }
      : (step?.kind === "click" || step?.kind === "hover") && typeof step?.text === "string"
        ? { targetText: step.text }
        : {}),
    preferInput,
  }
}

function clampWaitFor(raw, remainingMs) {
  if (raw === undefined || raw === null) {
    return undefined
  }
  const budget = Math.max(100, remainingMs)
  if (typeof raw === "string") {
    return { any: raw, timeoutMs: Math.min(8_000, budget) }
  }
  if (typeof raw === "object") {
    const requested = typeof raw.timeoutMs === "number" ? raw.timeoutMs : 8_000
    return { ...raw, timeoutMs: Math.min(requested, budget) }
  }
  return undefined
}

async function runSingleStep(tab, step, options) {
  const { remainingMs, navigateTab, sessionId } = options
  const kind = step?.kind
  switch (kind) {
    case "click":
    case "hover": {
      const targetFields = normalizeTargetFields(step, false)
      const hasCoords = typeof step.x === "number" && typeof step.y === "number"
      if (
        !hasCoords &&
        !targetFields.ref &&
        !targetFields.selector &&
        !targetFields.targetText &&
        !targetFields.smartTarget
      ) {
        throw new Error(`${kind} step needs ref, selector, text, target, or x/y`)
      }
      const res = await pointerAction(tab, {
        ...targetFields,
        ...(hasCoords ? { x: step.x, y: step.y } : {}),
        click: kind === "click",
        button: step.button,
        modifiers: step.modifiers,
        clickCount: step.clickCount,
        clipboard: step.clipboard,
        dragTo: step.dragTo,
        dialog: step.dialog,
        dialogPrompt: step.dialogPrompt,
        sessionId,
      })
      return {
        x: res.x,
        y: res.y,
        target: res.target,
        ...(typeof res.urlChanged === "boolean" ? { urlChanged: res.urlChanged } : {}),
        ...(typeof res.hitTarget === "boolean" ? { hitTarget: res.hitTarget } : {}),
        ...(res.hitElement ? { hitElement: res.hitElement } : {}),
        ...(res.openedTabIds ? { openedTabIds: res.openedTabIds } : {}),
        ...(res.dialog ? { dialog: res.dialog } : {}),
      }
    }
    case "type": {
      const text =
        typeof step.value === "string"
          ? step.value
          : typeof step.text === "string"
            ? step.text
            : null
      if (text === null) {
        throw new Error("type step needs value or text")
      }
      const targetFields = normalizeTargetFields(step, true)
      const hasCoords = typeof step.x === "number" && typeof step.y === "number"
      const hasTarget = Boolean(
        hasCoords ||
          targetFields.ref ||
          targetFields.selector ||
          targetFields.targetText ||
          targetFields.smartTarget,
      )
      if (!hasTarget) {
        throw new Error("type step needs ref, selector, targetText, target, or x/y")
      }
      const res = await pointerAction(tab, {
        ...targetFields,
        ...(hasCoords ? { x: step.x, y: step.y } : {}),
        click: step.click !== false,
        text,
        replace: step.replace === true,
        keystrokes: step.keystrokes === true,
        clipboard: step.clipboard,
        dialog: step.dialog,
        dialogPrompt: step.dialogPrompt,
        sessionId,
      })
      return {
        target: res.target,
        ...(typeof res.value === "string" ? { value: res.value } : {}),
        ...(res.selectedLabel ? { selectedLabel: res.selectedLabel } : {}),
        ...(res.dialog ? { dialog: res.dialog } : {}),
      }
    }
    case "key": {
      if (typeof step.key !== "string" || !step.key.trim()) {
        throw new Error("key step needs key")
      }
      const targetFields = normalizeTargetFields(step, false)
      const res = await keyAction(tab, {
        ...targetFields,
        key: step.key,
        repeat: step.repeat,
        dialog: step.dialog,
        dialogPrompt: step.dialogPrompt,
        sessionId,
      })
      return {
        key: res.key,
        repeat: res.repeat,
        urlChanged: res.urlChanged,
        ...(res.openedTabIds ? { openedTabIds: res.openedTabIds } : {}),
        ...(res.dialog ? { dialog: res.dialog } : {}),
      }
    }
    case "waitFor": {
      const spec =
        step.waitFor !== undefined
          ? clampWaitFor(step.waitFor, remainingMs)
          : clampWaitFor(
              {
                selector: step.selector,
                text: step.text,
                url: step.url,
                state: step.state,
                timeoutMs: typeof step.timeoutMs === "number" ? step.timeoutMs : 8000,
              },
              remainingMs,
            )
      const res = await waitForCondition(tab.id, spec)
      return { matched: Boolean(res?.matched), elapsedMs: res?.elapsedMs ?? 0 }
    }
    case "navigate": {
      const hasAction =
        step.action === "back" || step.action === "forward" || step.action === "reload"
      if (!hasAction && (typeof step.url !== "string" || !step.url.trim())) {
        throw new Error("navigate step needs url or action (back, forward, reload)")
      }
      const res = await navigateTab(tab, {
        url: step.url,
        action: step.action,
        waitFor: clampWaitFor(step.waitFor, remainingMs),
        dialog: step.dialog,
        dialogPrompt: step.dialogPrompt,
      })
      return {
        url: res.url,
        loaded: res.loaded,
        settled: res.settled,
        ...(res.dialog ? { dialog: res.dialog } : {}),
      }
    }
    case "scroll": {
      const targetFields = normalizeTargetFields(step, false)
      const target = extractTarget(targetFields)
      const res = await scrollAction(
        tab,
        {
          direction: step.direction,
          amount: step.amount,
          intoView: step.intoView,
          wheel: step.wheel,
          sessionId,
        },
        target,
      )
      return {
        scrollX: res.scrollX,
        scrollY: res.scrollY,
        maxScrollY: res.maxScrollY,
        ...(res.dialog ? { dialog: res.dialog } : {}),
      }
    }
    case "snapshot": {
      await waitForLoad(tab.id)
      await ensureAttached(tab.id)
      await settlePage(tab.id, { maxWaitMs: Math.min(1200, Math.max(150, remainingMs)) })
      const snap = await captureSnapshot(tab.id, {
        scope: step.scope,
        filter: step.filter,
        limit: step.limit,
        diff: step.diff,
        ax: step.ax,
      })
      return { snapshot: snap, count: snap.elements?.length ?? snap.axLines?.length ?? 0 }
    }
    case "eval": {
      const res = await evalAction(tab.id, { expression: step.expression })
      return { value: res.value, type: res.type }
    }
    default:
      throw new Error(`unknown batch step kind: ${String(kind)}`)
  }
}

export async function runBatch(tab, params, navigateTab) {
  const steps = Array.isArray(params?.steps) ? params.steps : null
  if (!steps || steps.length === 0) {
    throw new Error("batch needs a non-empty steps array")
  }
  if (steps.length > MAX_BATCH_STEPS) {
    throw new Error(`batch step count ${steps.length} exceeds limit of ${MAX_BATCH_STEPS}`)
  }
  const requestedTimeout =
    typeof params?.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? Math.round(params.timeoutMs)
      : DEFAULT_BATCH_TIMEOUT_MS
  const timeoutMs = Math.min(requestedTimeout, MAX_BATCH_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs

  return withDialogPolicy(tab.id, params?.dialog, params?.dialogPrompt, async () => {
    await ensureAttached(tab.id)
    assertNoPendingDialog(tab.id)

    const results = []
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        const reason = `batch timed out after ${timeoutMs}ms before step ${index}`
        results.push({ index, kind: String(step?.kind ?? "unknown"), ok: false, error: reason })
        const failMode = params?.observe && params.observe !== "none" ? params.observe : "snapshot"
        const observation = hasPendingDialog(tab.id)
          ? undefined
          : await observeTab(tab.id, failMode, { settle: false }).catch(() => undefined)
        return {
          tabId: tab.id,
          ok: false,
          completed: index,
          total: steps.length,
          failedIndex: index,
          error: reason,
          steps: results,
          ...(observation ? { observation } : {}),
        }
      }
      try {
        const outcome = await runSingleStep(tab, step, {
          remainingMs,
          navigateTab,
          sessionId: params?.sessionId,
        })
        results.push({ index, kind: step.kind, ok: true, ...outcome })
        if (outcome.dialog?.pending) {
          if (index < steps.length - 1) {
            const reason = `a JavaScript ${outcome.dialog.type} dialog opened at step ${index}: ${JSON.stringify(outcome.dialog.message)}; pass --dialog accept|dismiss or run tabsmith dialog`
            return {
              tabId: tab.id,
              ok: false,
              completed: index + 1,
              total: steps.length,
              failedIndex: index + 1,
              error: reason,
              dialog: outcome.dialog,
              steps: results,
            }
          }
          return {
            tabId: tab.id,
            ok: true,
            completed: steps.length,
            total: steps.length,
            dialog: outcome.dialog,
            steps: results,
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        results.push({ index, kind: String(step?.kind ?? "unknown"), ok: false, error: reason })
        const failMode = params?.observe && params.observe !== "none" ? params.observe : "snapshot"
        const observation = hasPendingDialog(tab.id)
          ? undefined
          : await observeTab(tab.id, failMode, { settle: false }).catch(() => undefined)
        return {
          tabId: tab.id,
          ok: false,
          completed: index,
          total: steps.length,
          failedIndex: index,
          error: reason,
          steps: results,
          ...(observation ? { observation } : {}),
        }
      }
    }

    const observation = hasPendingDialog(tab.id)
      ? undefined
      : await observeTab(tab.id, params?.observe)
    return {
      tabId: tab.id,
      ok: true,
      completed: steps.length,
      total: steps.length,
      steps: results,
      ...(observation ? { observation } : {}),
    }
  })
}

export async function runFill(tab, params, navigateTab) {
  const fields = Array.isArray(params?.fields) ? params.fields : null
  if (!fields || fields.length === 0) {
    throw new Error("fill needs a non-empty fields array")
  }
  const steps = fields.map((field) => ({
    kind: "type",
    target: field?.target,
    ref: field?.ref,
    selector: field?.selector,
    targetText: field?.targetText,
    value: String(field?.value ?? ""),
    replace: field?.replace !== false,
  }))
  if (params?.submit === true) {
    steps.push({ kind: "key", key: "Enter" })
  } else if (typeof params?.submit === "string" && params.submit.trim().length > 0) {
    steps.push({ kind: "click", target: params.submit.trim() })
  } else if (params?.submit && typeof params.submit === "object") {
    steps.push({ kind: "click", target: params.submit })
  }
  return runBatch(tab, { ...params, steps }, navigateTab)
}
