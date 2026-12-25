import { cdp } from "./cdp.js"
import { keepPainting } from "./painting.js"

const DRAG_STEPS = 6

const mouse = (tabId, type, { x, y }, fields = {}) =>
  cdp(tabId, "Input.dispatchMouseEvent", { type, x, y, ...fields })

export function moveMouse(tabId, point, modifiers) {
  keepPainting(tabId)
  return mouse(tabId, "mouseMoved", point, { modifiers })
}

export async function clickMouse(tabId, point, { button, modifiers, clickCount }) {
  keepPainting(tabId)
  for (let step = 1; step <= clickCount; step += 1) {
    const press = { button, clickCount: step, modifiers }
    await Promise.all([
      ...(step === 1 ? [mouse(tabId, "mouseMoved", point, { modifiers })] : []),
      mouse(tabId, "mousePressed", point, press),
      mouse(tabId, "mouseReleased", point, press),
    ])
  }
}

export async function dragMouse(tabId, from, to, modifiers) {
  const press = { button: "left", clickCount: 1, modifiers }
  await moveMouse(tabId, from, modifiers)
  await mouse(tabId, "mousePressed", from, press)
  for (let step = 1; step <= DRAG_STEPS; step += 1) {
    const between = (start, end) => Math.round(start + ((end - start) * step) / DRAG_STEPS)
    const point = { x: between(from.x, to.x), y: between(from.y, to.y) }
    await mouse(tabId, "mouseMoved", point, { buttons: 1, modifiers })
  }
  await mouse(tabId, "mouseReleased", to, press)
}
