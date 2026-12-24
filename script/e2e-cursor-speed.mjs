const CLICKS_EACH = 21
const TABS_EACH = 3
const PAUSE_MS = 1_200
const MAX_EXTRA_MS = 30
const MOTION_MS = 800

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

export async function checkClickSpeed({
  page,
  front,
  url,
  request,
  openWindow,
  updateWindow,
  setOverlay,
  setOverlayOffIn,
  log,
}) {
  const click = async (tabId, x, y) => {
    const started = performance.now()
    await request("page.pointer", { tabId, x, y, click: true })
    return performance.now() - started
  }

  const compare = (label, times) => {
    const [on, off] = [median(times.on), median(times.off)]
    log(`cursor click median ${label} ${on.toFixed(1)} ms with, ${off.toFixed(1)} ms without`)
    if (on - off > MAX_EXTRA_MS) {
      throw new Error(`cursor: the overlay slows clicks down ${label}: ${on} ms, not ${off} ms`)
    }
  }

  const checkOnScreen = async () => {
    const times = { on: [], off: [] }
    for (let i = 0; i < CLICKS_EACH * 2; i += 1) {
      const on = i % 2 === 0
      await setOverlay(on)
      times[on ? "on" : "off"].push(
        await click(page.id, 330 + ((i * 37) % 200), 60 + ((i * 23) % 90)),
      )
    }
    await setOverlay(true)
    compare("on screen", times)
  }

  const openTab = () => request("tabs.open", { url })

  const leaveTabs = async (tabs) => {
    for (const { id } of tabs) {
      await request("tabs.activate", { tabId: id })
      await click(id, 330, 60)
    }
    await front.activate()
  }

  const minimizeWindows = (tabs) =>
    Promise.all(
      tabs.map(async ({ id, windowId }) => {
        await click(id, 330, 60)
        await Bun.sleep(MOTION_MS)
        await updateWindow(windowId, { state: "minimized" })
      }),
    )

  const checkOffScreen = async () => {
    const ways = [
      { label: "in background tabs", open: openTab, leave: async () => undefined },
      { label: "in tabs that left the screen", open: openTab, leave: leaveTabs },
      { label: "in minimized windows", open: () => openWindow(url), leave: minimizeWindows },
    ]
    const groups = []
    for (const { label, open, leave } of ways) {
      const tabs = await Promise.all(Array.from({ length: TABS_EACH * 2 }, open))
      const ids = tabs.map(({ id }) => id)
      groups.push({ label, leave, tabs, on: ids.slice(TABS_EACH), off: ids.slice(0, TABS_EACH) })
    }
    await setOverlayOffIn(groups.flatMap(({ off }) => off))
    for (const { leave, tabs } of groups) {
      await leave(tabs)
    }
    const timeClicks = async (tabId) => {
      const times = []
      for (let i = 0; i < CLICKS_EACH / TABS_EACH; i += 1) {
        await Bun.sleep(PAUSE_MS)
        times.push(await click(tabId, 330 + i * 20, 60 + i * 10))
      }
      return times
    }
    const timeAll = async (tabIds) => (await Promise.all(tabIds.map(timeClicks))).flat()
    const results = await Promise.all(
      groups.map(async ({ label, on, off }) => {
        const [withOverlay, without] = await Promise.all([timeAll(on), timeAll(off)])
        return { label, times: { on: withOverlay, off: without } }
      }),
    )
    await setOverlay(true)
    await request("tabs.close", { tabIds: groups.flatMap(({ on, off }) => [...on, ...off]) })
    for (const { label, times } of results) {
      compare(label, times)
    }
  }

  await checkOnScreen()
  await checkOffScreen()
  await page.activate()
}
