const SMALLEST_FRAME = { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 }
const painting = new Set()

const send = (tabId, method, params = {}) =>
  chrome.debugger.sendCommand({ tabId }, method, params).catch(() => undefined)

export function keepPainting(tabId) {
  if (!painting.has(tabId)) {
    painting.add(tabId)
    void send(tabId, "Page.startScreencast", SMALLEST_FRAME)
  }
}

export function stopPainting(tabId) {
  if (painting.delete(tabId)) {
    void send(tabId, "Page.stopScreencast")
  }
}

export const forgetPainting = (tabId) => painting.delete(tabId)
