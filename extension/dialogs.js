const pendingByTab = new Map()
const persistentPolicyByTab = new Map()
const scopedPolicyByTab = new Map()
const handledByTab = new Map()
const waitersByTab = new Map()

let dialogSequence = 0

export function normalizeDialogPolicy(action, promptText) {
  if (action !== "accept" && action !== "dismiss") {
    return null
  }
  return {
    action,
    ...(typeof promptText === "string" ? { promptText } : {}),
  }
}

export function getPendingDialog(tabId) {
  return pendingByTab.get(tabId) ?? null
}

export function hasPendingDialog(tabId) {
  return pendingByTab.has(tabId)
}

export function getDialogPolicy(tabId) {
  return persistentPolicyByTab.get(tabId) ?? null
}

export function setPersistentDialogPolicy(tabId, policy) {
  if (!policy) {
    persistentPolicyByTab.delete(tabId)
    return null
  }
  persistentPolicyByTab.set(tabId, policy)
  return policy
}

export function consumeHandledDialog(tabId) {
  const list = handledByTab.get(tabId)
  handledByTab.delete(tabId)
  if (!list || list.length === 0) {
    return null
  }
  return list[list.length - 1]
}

export function assertNoPendingDialog(tabId) {
  const pending = pendingByTab.get(tabId)
  if (!pending) {
    return
  }
  throw new Error(
    `a JavaScript ${pending.type} dialog is open on tab ${tabId}: ${JSON.stringify(pending.message)}; run tabsmith dialog --accept or --dismiss`,
  )
}

function notifyWaiters(tabId, dialog) {
  const waiters = waitersByTab.get(tabId)
  if (!waiters || waiters.size === 0) {
    return
  }
  waitersByTab.delete(tabId)
  for (const resolve of waiters) {
    resolve(dialog)
  }
}

export function onDialogOpening(tabId, params, cdpFn) {
  const dialog = {
    seq: ++dialogSequence,
    type: String(params?.type ?? "alert"),
    message: String(params?.message ?? ""),
    url: String(params?.url ?? ""),
    defaultPrompt: typeof params?.defaultPrompt === "string" ? params.defaultPrompt : "",
    openedAt: Date.now(),
  }
  const policy = scopedPolicyByTab.get(tabId) ?? persistentPolicyByTab.get(tabId)
  if (policy) {
    pendingByTab.delete(tabId)
    const handleParams = {
      accept: policy.action === "accept",
      ...(policy.promptText !== undefined ? { promptText: policy.promptText } : {}),
    }
    void cdpFn(tabId, "Page.handleJavaScriptDialog", handleParams)
      .then(() => {
        const list = handledByTab.get(tabId) ?? []
        list.push({
          ...dialog,
          handled: true,
          action: policy.action,
          ...(policy.promptText !== undefined ? { promptText: policy.promptText } : {}),
        })
        handledByTab.set(tabId, list)
      })
      .catch(() => {
        pendingByTab.set(tabId, dialog)
        notifyWaiters(tabId, dialog)
      })
    if (dialog.type === "beforeunload" && policy.action === "dismiss") {
      notifyWaiters(tabId, { ...dialog, handled: true, action: "dismiss" })
    }
    return
  }
  pendingByTab.set(tabId, dialog)
  notifyWaiters(tabId, dialog)
}

export function onDialogClosed(tabId, expectedSeq) {
  if (expectedSeq === undefined) {
    pendingByTab.delete(tabId)
    return
  }
  const current = pendingByTab.get(tabId)
  if (current && current.seq === expectedSeq) {
    pendingByTab.delete(tabId)
  }
}

export function clearDialogState(tabId, keepPolicy = false) {
  pendingByTab.delete(tabId)
  scopedPolicyByTab.delete(tabId)
  handledByTab.delete(tabId)
  waitersByTab.delete(tabId)
  if (!keepPolicy) {
    persistentPolicyByTab.delete(tabId)
  }
}

export async function withDialogPolicy(tabId, action, promptText, fn) {
  const previous = scopedPolicyByTab.get(tabId)
  const policy = normalizeDialogPolicy(action, promptText)
  handledByTab.delete(tabId)
  if (policy) {
    scopedPolicyByTab.set(tabId, policy)
  }
  try {
    return await fn()
  } finally {
    if (previous === undefined) {
      scopedPolicyByTab.delete(tabId)
    } else {
      scopedPolicyByTab.set(tabId, previous)
    }
  }
}

export async function raceWithPendingDialog(tabId, promise) {
  const existing = pendingByTab.get(tabId)
  if (existing) {
    void promise.catch(() => false)
    return { interrupted: true, dialog: existing }
  }
  let onDialog
  const dialogPromise = new Promise((resolve) => {
    onDialog = (dialog) => resolve({ interrupted: true, dialog })
    let waiters = waitersByTab.get(tabId)
    if (!waiters) {
      waiters = new Set()
      waitersByTab.set(tabId, waiters)
    }
    waiters.add(onDialog)
  })
  const cleanup = () => {
    const waiters = waitersByTab.get(tabId)
    if (!waiters || !onDialog) {
      return
    }
    waiters.delete(onDialog)
    if (waiters.size === 0) {
      waitersByTab.delete(tabId)
    }
  }
  const wrapped = promise.then(
    (value) => ({ interrupted: false, value }),
    (error) => ({ interrupted: false, rejected: true, error }),
  )
  const winner = await Promise.race([wrapped, dialogPromise])
  cleanup()
  if (winner.interrupted) {
    void promise.catch(() => false)
    return winner
  }
  if (winner.rejected) {
    throw winner.error
  }
  return winner
}

export function currentDialogOutcome(tabId) {
  const pending = pendingByTab.get(tabId)
  if (pending) {
    return { ...pending, pending: true }
  }
  const handled = consumeHandledDialog(tabId)
  if (handled) {
    return handled
  }
  return null
}

export async function runDialogAction(tab, params, deps) {
  const tabId = tab.id
  await deps.ensureAttached(tabId)
  const policyInput = typeof params?.policy === "string" ? params.policy.trim().toLowerCase() : ""
  if (policyInput === "none" || policyInput === "clear") {
    setPersistentDialogPolicy(tabId, null)
  } else if (policyInput === "accept" || policyInput === "dismiss") {
    setPersistentDialogPolicy(tabId, normalizeDialogPolicy(policyInput, params?.promptText))
  } else if (policyInput.length > 0) {
    throw new Error(`invalid dialog policy: ${policyInput} (use accept, dismiss, or none)`)
  }

  const pending = getPendingDialog(tabId)
  const actionInput = typeof params?.action === "string" ? params.action.trim().toLowerCase() : ""
  if (actionInput === "accept" || actionInput === "dismiss") {
    const handledSeq = pending?.seq
    const handleParams = {
      accept: actionInput === "accept",
      ...(typeof params?.promptText === "string" ? { promptText: params.promptText } : {}),
    }
    await deps.cdp(tabId, "Page.handleJavaScriptDialog", handleParams)
    onDialogClosed(tabId, handledSeq)
    await deps.delay(30)
    const chained = getPendingDialog(tabId)
    if (!chained) {
      await deps.waitForLoad(tabId)
      if (params?.waitFor && !getPendingDialog(tabId)) {
        await deps.waitForCondition(tabId, params.waitFor)
      }
    }
    const stillPending = getPendingDialog(tabId)
    const observation = stillPending ? undefined : await deps.observeTab(tabId, params?.observe)
    return {
      tabId,
      handled: true,
      action: actionInput,
      ...(typeof params?.promptText === "string" ? { promptText: params.promptText } : {}),
      ...(pending ? { dialog: { ...pending, handled: true, action: actionInput } } : {}),
      ...(stillPending ? { nextDialog: { ...stillPending, pending: true } } : {}),
      policy: getDialogPolicy(tabId),
      ...(observation ? { observation } : {}),
    }
  }
  if (actionInput.length > 0) {
    throw new Error(`invalid dialog action: ${actionInput} (use accept or dismiss)`)
  }

  return {
    tabId,
    handled: false,
    pending: Boolean(pending),
    ...(pending ? { dialog: { ...pending, pending: true } } : {}),
    policy: getDialogPolicy(tabId),
  }
}
