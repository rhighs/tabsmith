import { afterEach, describe, expect, setSystemTime, test } from "bun:test"

type Fields = Record<string, unknown>
type Point = { readonly x: number; readonly y: number }
type OverlayState = {
  readonly op?: string
  readonly path?: readonly Point[]
  readonly click?: boolean
  readonly label?: string
  readonly fadeIn?: number
}
type OverlayMode = "answer" | "reject" | "hang"
type Action = (tab: { readonly id: number }, params: Fields) => Promise<Fields>
type Extension = {
  readonly pointerAction: Action
  readonly keyAction: Action
  readonly runBatch: Action
  readonly runFill: Action
  readonly captureScreenshot: (tabId: number) => Promise<Fields>
  readonly withTabLock: <T>(tabId: number, fn: () => Promise<T>) => Promise<T>
  readonly followScreen: (tabId: number) => void
  readonly ensureAttached: (tabId: number) => Promise<void>
  readonly detachTab: (tabId: number, force?: boolean) => Promise<void>
  readonly detachAllTabs: () => Promise<number>
  readonly onDialogOpening: (tabId: number, params: Fields, send: unknown) => void
}

const EXTENSION = new URL("../extension/", import.meta.url)
const PAGE_ANSWER = {
  x: 40,
  y: 60,
  label: "Name",
  isSelect: false,
  hitTarget: true,
  center: { x: 40, y: 60 },
}
const originalChrome: unknown = Reflect.get(globalThis, "chrome")

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup()
  }
  setSystemTime()
  Reflect.set(globalThis, "chrome", originalChrome)
})

let nextTabId = 9_000

const overlayState = (expression: string): OverlayState =>
  JSON.parse(expression.slice(expression.lastIndexOf(")(") + 2, -1)) as OverlayState

function installChrome({
  overlay = "answer" as OverlayMode,
  session = {} as Fields,
  tabCount = 1,
} = {}) {
  const tabIds = Array.from({ length: tabCount }, (_, i) => nextTabId + i)
  const [tabId = nextTabId] = tabIds
  nextTabId += tabCount
  const calls: string[] = []
  const states: OverlayState[] = []
  const view = { active: true, window: "normal" }
  const listeners = { addListener: () => undefined, removeListener: () => undefined }

  const answer = async (method: string, params: Fields): Promise<unknown> => {
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "top" } } }
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: 7 }
    }
    if (method === "Runtime.evaluate" && params.contextId !== undefined) {
      if (!String(params.expression).includes("attachShadow")) {
        return { result: { value: true } }
      }
      if (overlay === "reject") {
        throw new Error("not drawn")
      }
      if (overlay === "hang") {
        return new Promise(() => undefined)
      }
      const state = overlayState(String(params.expression))
      states.push(state)
      calls.push(`overlay ${state.op ?? "draw"}`)
      return { result: {} }
    }
    calls.push(params.type === undefined ? method : `${method} ${params.type}`)
    if (method === "Page.captureScreenshot") {
      return { data: "cG5n" }
    }
    return { result: { value: PAGE_ANSWER } }
  }

  const fake = {
    runtime: { id: "tabsmith", getURL: (file: string) => new URL(file, EXTENSION).href },
    storage: {
      session: {
        get: async () => ({ ...session }),
        set: async (patch: Fields) => {
          Object.assign(session, patch)
        },
        remove: async (key: string) => {
          Reflect.deleteProperty(session, key)
        },
      },
    },
    tabs: {
      get: async (id: number) => ({
        id,
        windowId: 1,
        active: view.active,
        status: "complete",
        url: "https://a.example/",
      }),
      query: async () => [],
      onCreated: listeners,
      onRemoved: listeners,
      onUpdated: listeners,
      onActivated: listeners,
    },
    webNavigation: { onCreatedNavigationTarget: listeners },
    windows: {
      get: async (id: number) => ({ id, state: view.window }),
      onFocusChanged: listeners,
    },
    debugger: {
      attach: async () => undefined,
      detach: async () => {
        calls.push("detach")
      },
      getTargets: async () => [
        ...tabIds.map((id) => ({ type: "page", attached: true, tabId: id })),
        { type: "page", attached: true, tabId: 1 },
      ],
      sendCommand: (_target: unknown, method: string, params: Fields = {}) =>
        answer(method, params),
      onEvent: listeners,
      onDetach: listeners,
    },
  }
  Reflect.set(globalThis, "chrome", fake)
  cleanups.push(async () => (await loadExtension()).detachAllTabs())
  return { tabId, tabIds, tab: { id: tabId }, calls, states, fake, view }
}

async function loadExtension(): Promise<Extension> {
  const files = [
    "actions.js",
    "batch.js",
    "observe.js",
    "tabs.js",
    "cdp.js",
    "cursor.js",
    "dialogs.js",
  ]
  const modules: Fields[] = await Promise.all(
    files.map((file) => import(new URL(file, EXTENSION).href)),
  )
  return Object.assign({}, ...modules) as Extension
}

const drawn = (states: readonly OverlayState[]) =>
  states.filter((state) => (state.path?.length ?? 0) > 0)

describe("agent cursor", () => {
  test("click, typing, key, batch and detach finish with the same result when the overlay rejects or never answers", async () => {
    const runs: unknown[] = []
    for (const overlay of ["answer", "reject", "hang"] as const) {
      const { tab, tabId, calls } = installChrome({ overlay })
      const ext = await loadExtension()
      const results = await ext.withTabLock(tabId, async () => [
        await ext.pointerAction(tab, { selector: "#go", click: true }),
        await ext.pointerAction(tab, { selector: "#name", text: "Ada" }),
        await ext.keyAction(tab, { selector: "#name", key: "Enter" }),
        await ext.runBatch(tab, { steps: [{ kind: "click", selector: "#go" }] }),
      ])
      await ext.detachTab(tabId)
      runs.push([
        JSON.stringify(results).replaceAll(String(tabId), "tab"),
        calls.filter((call) => call.startsWith("Input.") || call === "detach"),
      ])
      expect(calls).toContain("Input.dispatchMouseEvent mousePressed")
      expect(calls).toContain("Input.dispatchMouseEvent mouseReleased")
      expect(calls.at(-1)).toBe("detach")
    }
    expect(runs[1]).toEqual(runs[0])
    expect(runs[2]).toEqual(runs[0])
  })

  test("only a click ripples, a drag has two stops, and the last point is drawn again when work ends", async () => {
    const { tab, tabId, states } = installChrome()
    const ext = await loadExtension()
    await ext.withTabLock(tabId, () => ext.pointerAction(tab, { x: 10, y: 20 }))
    await ext.pointerAction(tab, { x: 10, y: 20, dragTo: { x: 90, y: 80 } })
    await Bun.sleep(5)
    expect(states.some((state) => state.click)).toBe(false)
    expect(states.at(-1)?.path).toEqual([
      { x: 10, y: 20 },
      { x: 90, y: 80 },
    ])

    states.length = 0
    await ext.withTabLock(tabId, () => ext.pointerAction(tab, { x: 30, y: 40, click: true }))
    await Bun.sleep(5)
    expect(states.filter((state) => state.click)).toHaveLength(1)
    expect(states.at(-1)?.path).toEqual([{ x: 30, y: 40 }])
  })

  for (const [name, hidden] of [
    ["in a background tab", { active: false, window: "normal" }],
    ["in a minimized window", { active: true, window: "minimized" }],
  ] as const) {
    test(`${name} the overlay is removed once, nothing is drawn, and it returns to the last point`, async () => {
      const { tab, tabId, states, view } = installChrome()
      const ext = await loadExtension()
      const start = Date.now()
      setSystemTime(start)
      const changeScreen = () => {
        ext.followScreen(tabId)
        return Bun.sleep(5)
      }
      await ext.withTabLock(tabId, () => ext.pointerAction(tab, { x: 10, y: 20 }))
      await Bun.sleep(5)

      states.length = 0
      Object.assign(view, hidden)
      await changeScreen()
      expect(states).toEqual([{ op: "remove" }])
      for (const x of [30, 50]) {
        await ext.withTabLock(tabId, () => ext.pointerAction(tab, { x, y: 40, click: true }))
      }
      await changeScreen()
      expect(states).toEqual([{ op: "remove" }])

      states.length = 0
      Object.assign(view, { active: true, window: "normal" })
      setSystemTime(start + 15_000)
      await changeScreen()
      await changeScreen()
      expect(states).toEqual([{ path: [{ x: 50, y: 40 }], fadeIn: 5_000 }])

      Object.assign(view, hidden)
      await changeScreen()
      states.length = 0
      Object.assign(view, { active: true, window: "normal" })
      setSystemTime(start + 20_000)
      await changeScreen()
      expect(states).toEqual([])
    })
  }

  test("key points at the place its target had before the key, and stays put when it has none", async () => {
    const { tab, states, fake } = installChrome()
    const ext = await loadExtension()
    const send = fake.debugger.sendCommand
    let center: Point | null = { x: 70, y: 80 }
    fake.debugger.sendCommand = async (target, method, params) => {
      const res = await send(target, method, params)
      if (method === "Input.dispatchKeyEvent") {
        center = null
      }
      const reads = method === "Runtime.evaluate" && params?.contextId === undefined
      return reads ? { result: { value: { ...PAGE_ANSWER, center } } } : res
    }
    await ext.keyAction(tab, { selector: "#name", key: "Enter" })
    await Bun.sleep(5)
    expect(drawn(states).map((state) => state.path)).toEqual([[{ x: 70, y: 80 }]])

    states.length = 0
    await ext.keyAction(tab, { selector: "#name", key: "Enter" })
    await Bun.sleep(5)
    expect(drawn(states)).toEqual([])
  })

  test("batch and fill show the session name and an unnamed call clears it", async () => {
    const { tab, states } = installChrome()
    const ext = await loadExtension()
    const steps = [
      { kind: "hover", selector: "#go" },
      { kind: "type", selector: "#name", value: "Ada" },
      { kind: "key", selector: "#name", key: "Enter" },
      { kind: "scroll", selector: "#list", direction: "down" },
    ]
    await ext.runBatch(tab, { sessionId: "research", steps })
    await ext.runFill(tab, { sessionId: "research", fields: [{ target: "#name", value: "Ada" }] })
    await Bun.sleep(5)
    expect(drawn(states).length).toBeGreaterThan(steps.length)
    expect(new Set(drawn(states).map((state) => state.label))).toEqual(new Set(["research"]))

    await ext.pointerAction(tab, { x: 10, y: 20 })
    await Bun.sleep(5)
    expect(states.at(-1)?.label).toBeUndefined()
  })

  test("a screenshot hides the overlay first and shows it again, also when the capture fails", async () => {
    const { tabId, calls, fake } = installChrome()
    const ext = await loadExtension()
    const order = () =>
      calls.filter((call) => call.startsWith("overlay") || call === "Page.captureScreenshot")
    const expected = ["overlay hide", "Page.captureScreenshot", "overlay show"]
    await ext.captureScreenshot(tabId)
    await Bun.sleep(5)
    expect(order()).toEqual(expected)

    calls.length = 0
    const send = fake.debugger.sendCommand
    fake.debugger.sendCommand = async (target, method, params) => {
      const res = await send(target, method, params)
      if (method === "Page.captureScreenshot") {
        throw new Error("capture failed")
      }
      return res
    }
    await expect(ext.captureScreenshot(tabId)).rejects.toThrow("capture failed")
    await Bun.sleep(5)
    expect(order()).toEqual(expected)
  })

  test("detach removes the overlay first, skips it behind a dialog, and does not wait for a hung page", async () => {
    const open = installChrome()
    const ext = await loadExtension()
    await ext.pointerAction(open.tab, { x: 10, y: 20 })
    await ext.detachTab(open.tabId)
    expect(open.calls.indexOf("overlay remove")).toBeGreaterThan(-1)
    expect(open.calls.indexOf("overlay remove")).toBeLessThan(open.calls.indexOf("detach"))

    const blocked = installChrome()
    await ext.pointerAction(blocked.tab, { x: 10, y: 20 })
    ext.onDialogOpening(blocked.tabId, { type: "alert", message: "Hi" }, undefined)
    await ext.detachTab(blocked.tabId)
    expect(blocked.calls).not.toContain("overlay remove")
    expect(blocked.calls.at(-1)).toBe("detach")

    const hung = installChrome({ overlay: "hang" })
    await ext.pointerAction(hung.tab, { x: 10, y: 20 })
    const started = performance.now()
    await ext.detachTab(hung.tabId)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(hung.calls.at(-1)).toBe("detach")
  })

  test("after a worker restart, tabs on record are cleaned and detached and other debugged tabs are left alone", async () => {
    const session: Fields = {}
    const { tabId, calls } = installChrome({ session })
    session[`tabsmithAttachedAt:${tabId}`] = Date.now()
    const ext = await loadExtension()
    expect(await ext.detachAllTabs()).toBe(1)
    expect(calls.filter((call) => call === "overlay remove" || call === "detach")).toEqual([
      "overlay remove",
      "detach",
    ])
    expect(session).toEqual({})
  })

  test("tabs attached at the same time are all found again after a worker restart", async () => {
    const session: Fields = {}
    const { tabIds, calls } = installChrome({ session, tabCount: 5 })
    const ext = await loadExtension()
    await Promise.all(tabIds.map((id) => ext.ensureAttached(id)))
    await Bun.sleep(5)
    const restarted: Extension = await import(new URL("cdp.js?restarted", EXTENSION).href)
    expect(await restarted.detachAllTabs()).toBe(5)
    expect(calls.filter((call) => call === "detach")).toHaveLength(5)
    expect(session).toEqual({})
  })

  test("the injected script parses and avoids markup and style tags that strict pages block", async () => {
    const source = await Bun.file(new URL("injected/cursor.js", EXTENSION)).text()
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(source)).not.toThrow()
    expect(source).toContain('mode: "closed"')
    expect(source).not.toMatch(/innerHTML|createElement\("style"\)|"style",/)
  })
})
