const WORLD_NAME = "tabsmith"
const frameByTab = new Map()
const contextByTab = new Map()

const send = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params)

export const mainFrameOf = (tabId) => frameByTab.get(tabId)

async function openWorld(tabId) {
  if (!frameByTab.has(tabId)) {
    const { frameTree } = await send(tabId, "Page.getFrameTree")
    frameByTab.set(tabId, frameTree.frame.id)
  }
  const { executionContextId } = await send(tabId, "Page.createIsolatedWorld", {
    frameId: frameByTab.get(tabId),
    worldName: WORLD_NAME,
  })
  return contextByTab.get(tabId) ?? { contextId: executionContextId }
}

export async function evaluateInWorld(tabId, expression, awaitPromise = false) {
  const context = contextByTab.get(tabId) ?? (await openWorld(tabId))
  const { result, exceptionDetails } = await send(tabId, "Runtime.evaluate", {
    ...context,
    expression,
    awaitPromise,
    returnByValue: true,
  })
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  }
  return result?.value
}

export async function watchWorld(tabId, source) {
  await Promise.all([
    send(tabId, "Page.getFrameTree").then(({ frameTree }) => {
      frameByTab.set(tabId, frameTree.frame.id)
    }),
    send(tabId, "Page.addScriptToEvaluateOnNewDocument", {
      source,
      worldName: WORLD_NAME,
      runImmediately: true,
    }),
  ])
}

export function trackWorld(tabId, method, params) {
  if (method === "Runtime.executionContextsCleared") {
    contextByTab.delete(tabId)
    return
  }
  if (method === "Page.frameNavigated" && !params.frame.parentId) {
    frameByTab.set(tabId, params.frame.id)
    return
  }
  if (method !== "Runtime.executionContextCreated") {
    return
  }
  const { name, uniqueId, auxData } = params.context
  if (name === WORLD_NAME && auxData?.frameId === frameByTab.get(tabId)) {
    contextByTab.set(tabId, { uniqueContextId: uniqueId })
  }
}

export function forgetWorld(tabId) {
  frameByTab.delete(tabId)
  contextByTab.delete(tabId)
}
