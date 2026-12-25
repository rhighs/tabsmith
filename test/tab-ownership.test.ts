import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { FORWARDABLE } from "../src/bridge-protocol.ts"

type Msg = Record<string, unknown>
type Listener = (...args: unknown[]) => void
type TouchApi = "debugger" | "update" | "group" | "remove"
type Touch = { readonly api: TouchApi; readonly tabId: number }
type FakeTab = {
  readonly id: number
  readonly windowId: number
  readonly status: "complete"
  readonly openerTabId?: number
  active: boolean
  groupId: number
  title: string
  url: string
}
type Reply = { readonly ok: boolean; readonly result?: unknown; readonly error?: string }

const EXTENSION_DIR = fileURLToPath(new URL("../extension/", import.meta.url))
const WORKER_URL = new URL("../extension/background.js", import.meta.url).href
const SESSION_A = "session-a-private-name"
const SESSION_B = "session-b"
const OWN_TITLE = "Quarterly numbers"
const OWN_URL = "https://owner.test/ledger"
const NO_TAB_ID: ReadonlySet<string> = new Set([
  "tabs.list",
  "tabs.open",
  "session.close",
  "extension.reload",
])
const TAB_METHODS = [...FORWARDABLE].filter((method) => !NO_TAB_ID.has(method))
const MULTI_TAB_READS = [
  "page.snapshot",
  "page.text",
  "page.console",
  "page.network",
  "page.screenshot",
]
const ACTION_PARAMS: Msg = {
  url: "https://next.test/",
  expression: "document.title",
  selector: "#go",
  key: "Enter",
  click: true,
  cursor: false,
  settle: false,
  action: "reload",
  width: 800,
  height: 600,
  requestId: "req-1",
  steps: [{ kind: "key", key: "Enter" }],
  fields: [{ target: "#go", value: "x" }],
  files: ["/tmp/a.txt"],
}

const isMsg = (val: unknown): val is Msg => typeof val === "object" && val !== null

const refusal = (tabId: number): string =>
  `tab ${tabId} belongs to another session; open a new tab or use one of your own`

const createEvent = () => {
  const listeners = new Set<Listener>()
  return {
    addListener: (fn: Listener) => void listeners.add(fn),
    removeListener: (fn: Listener) => void listeners.delete(fn),
    emit: (...args: unknown[]) => {
      for (const fn of [...listeners]) {
        fn(...args)
      }
    },
    clear: () => listeners.clear(),
  }
}

const clearExtensionModules = () => {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(EXTENSION_DIR)) {
      delete require.cache[key]
    }
  }
}

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static latest: FakeSocket | null = null
  readyState = FakeSocket.OPEN
  readonly sent: Msg[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => Promise<void>) | null = null

  constructor() {
    FakeSocket.latest = this
  }

  send(data: string): void {
    const parsed: unknown = JSON.parse(data)
    if (isMsg(parsed)) {
      this.sent.push(parsed)
    }
  }

  close(): void {
    this.readyState = 3
  }
}

const createBrowser = () => {
  const tabs = new Map<number, FakeTab>()
  const touches: Touch[] = []
  const sessionStore: Msg = {}
  const events = {
    message: createEvent(),
    tabCreated: createEvent(),
    tabRemoved: createEvent(),
    tabUpdated: createEvent(),
    navigationTarget: createEvent(),
    debuggerEvent: createEvent(),
    debuggerDetach: createEvent(),
  }
  let nextTabId = 100
  let nextReqId = 1
  let ownershipRead = Promise.resolve()

  const touch = (api: TouchApi, tabId: number) => void touches.push({ api, tabId })

  const addTab = (props: Partial<FakeTab> = {}): FakeTab => {
    nextTabId += 1
    const tab: FakeTab = {
      windowId: 1,
      status: "complete",
      active: false,
      groupId: -1,
      title: "Untitled",
      url: "https://person.test/",
      ...props,
      id: nextTabId,
    }
    tabs.set(tab.id, tab)
    events.tabCreated.emit(tab)
    return tab
  }

  const openFrom = (sourceTabId: number): number => {
    const active = [...tabs.values()].find((tab) => tab.active)
    const child = addTab({
      url: "https://owner.test/child",
      ...(active ? { openerTabId: active.id } : {}),
    })
    events.navigationTarget.emit({ sourceTabId, tabId: child.id })
    return child.id
  }

  const getTab = async (id: number): Promise<FakeTab> => {
    const tab = tabs.get(id)
    if (!tab) {
      throw new Error(`No tab with id: ${id}.`)
    }
    return { ...tab }
  }

  const pageCommand = (method: string): Msg => {
    if (method === "Page.captureScreenshot") {
      return { data: "cGl4ZWxz" }
    }
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "top" } } }
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: 1 }
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: { text: "page text", elements: [], x: 5, y: 5, ok: true } } }
    }
    return {}
  }

  const chrome = {
    storage: {
      local: {
        get: async () => ({ token: "stored-token", port: 1 }),
        set: async () => undefined,
        remove: async () => undefined,
      },
      session: {
        get: async (keys: string | string[]) => {
          const wanted = Array.isArray(keys) ? keys : [keys]
          const found = structuredClone(
            Object.fromEntries(
              wanted.filter((key) => key in sessionStore).map((key) => [key, sessionStore[key]]),
            ),
          )
          if (wanted.includes("tabsmithSessionTabs")) {
            await ownershipRead
          }
          return found
        },
        set: async (patch: Msg) => void Object.assign(sessionStore, structuredClone(patch)),
        remove: async (key: string) => void Reflect.deleteProperty(sessionStore, key),
      },
    },
    runtime: {
      id: "extension-id",
      getManifest: () => ({ version: "0.0.1" }),
      getURL: (file: string) => new URL(`../extension/${file}`, import.meta.url).href,
      reload: () => undefined,
      onStartup: createEvent(),
      onInstalled: createEvent(),
      onMessage: events.message,
    },
    tabs: {
      get: getTab,
      query: async (filter: { active?: boolean }) =>
        [...tabs.values()].filter((tab) => !filter.active || tab.active).map((tab) => ({ ...tab })),
      create: async (props: { url: string; active: boolean }) =>
        addTab({ url: props.url, active: props.active, title: OWN_TITLE }),
      update: async (id: number, props: { url?: string; active?: boolean }) => {
        touch("update", id)
        Object.assign(await getTab(id), props)
        events.tabUpdated.emit(id, { status: "complete" })
      },
      reload: async (id: number) => {
        touch("update", id)
        events.tabUpdated.emit(id, { status: "complete" })
      },
      group: async (props: { tabIds: number[] }) => {
        for (const id of props.tabIds) {
          touch("group", id)
        }
        return 7
      },
      remove: async (id: number) => {
        touch("remove", id)
        await getTab(id)
        tabs.delete(id)
        events.tabRemoved.emit(id)
      },
      onCreated: events.tabCreated,
      onRemoved: events.tabRemoved,
      onUpdated: events.tabUpdated,
      onActivated: createEvent(),
    },
    webNavigation: { onCreatedNavigationTarget: events.navigationTarget },
    tabGroups: { query: async () => [], update: async () => undefined },
    windows: { update: async () => undefined, onFocusChanged: createEvent() },
    debugger: {
      attach: async (target: { tabId: number }) => touch("debugger", target.tabId),
      detach: async (target: { tabId: number }) => touch("debugger", target.tabId),
      sendCommand: async (target: { tabId: number }, method: string) => {
        touch("debugger", target.tabId)
        return pageCommand(method)
      },
      onEvent: events.debuggerEvent,
      onDetach: events.debuggerDetach,
    },
    alarms: { create: () => undefined, onAlarm: createEvent() },
    action: {
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
      setBadgeTextColor: async () => undefined,
      setTitle: async () => undefined,
    },
  }

  const startWorker = async () => {
    for (const event of Object.values(events)) {
      event.clear()
    }
    FakeSocket.latest = null
    clearExtensionModules()
    Reflect.set(globalThis, "chrome", chrome)
    Reflect.set(globalThis, "WebSocket", FakeSocket)
    await import(WORKER_URL)
  }

  const bridgeSocket = async (): Promise<FakeSocket> => {
    for (let i = 0; i < 100; i += 1) {
      if (FakeSocket.latest?.onmessage) {
        return FakeSocket.latest
      }
      await Bun.sleep(1)
    }
    throw new Error("the worker did not open its bridge socket")
  }

  const request = async (method: string, params: Msg): Promise<Reply> => {
    const socket = await bridgeSocket()
    const id = nextReqId
    nextReqId += 1
    await socket.onmessage?.({ data: JSON.stringify({ t: "req", id, method, params }) })
    const res = socket.sent.find((msg) => msg.t === "res" && msg.id === id)
    if (!res) {
      throw new Error(`no response to ${method}`)
    }
    return {
      ok: res.ok === true,
      result: res.result,
      ...(typeof res.error === "string" ? { error: res.error } : {}),
    }
  }

  const popup = (msg: Msg): Promise<unknown> =>
    new Promise((resolve) => events.message.emit(msg, {}, resolve))

  const openAs = async (sessionId: string, props: Msg = {}): Promise<number> => {
    const res = await request("tabs.open", { url: OWN_URL, attach: false, sessionId, ...props })
    if (!isMsg(res.result) || typeof res.result.id !== "number") {
      throw new Error(`tabs.open failed: ${JSON.stringify(res)}`)
    }
    return res.result.id
  }

  const touchesOf = (tabId: number) => touches.filter((item) => item.tabId === tabId)

  const holdOwnershipRead = (): (() => void) => {
    const gate = Promise.withResolvers<void>()
    ownershipRead = gate.promise
    return gate.resolve
  }

  return {
    tabs,
    touches,
    sessionStore,
    addTab,
    openFrom,
    startWorker,
    request,
    popup,
    openAs,
    touchesOf,
    holdOwnershipRead,
  }
}

const startBrowser = async () => {
  const browser = createBrowser()
  await browser.startWorker()
  return browser
}

const withSession = (sessionId: string | undefined): Msg =>
  sessionId === undefined ? {} : { sessionId }

const multiResults = (res: Reply): Msg[] => {
  if (!isMsg(res.result) || !Array.isArray(res.result.results)) {
    return []
  }
  return res.result.results.filter(isMsg)
}

const listedTabs = (res: Reply): Msg[] =>
  Array.isArray(res.result) ? res.result.filter(isMsg) : []

const originalChrome: unknown = Reflect.get(globalThis, "chrome")
const originalWebSocket: unknown = Reflect.get(globalThis, "WebSocket")

afterEach(() => Bun.sleep(5))

afterAll(() => {
  clearExtensionModules()
  Reflect.set(globalThis, "WebSocket", originalWebSocket)
  if (originalChrome === undefined) {
    Reflect.deleteProperty(globalThis, "chrome")
    return
  }
  Reflect.set(globalThis, "chrome", originalChrome)
})

describe("tab ownership across sessions", () => {
  test.each(TAB_METHODS)("%s is refused on another session's tab", async (method) => {
    const browser = await startBrowser()
    const owned = await browser.openAs(SESSION_A, { active: true })
    browser.touches.length = 0

    for (const caller of [SESSION_B, "", undefined]) {
      const byId = await browser.request(method, {
        ...ACTION_PARAMS,
        ...withSession(caller),
        tabId: owned,
      })
      expect(byId).toEqual({ ok: false, result: undefined, error: refusal(owned) })

      const byIds = await browser.request(method, {
        ...ACTION_PARAMS,
        ...withSession(caller),
        tabIds: [owned],
      })
      const errors = byIds.ok ? multiResults(byIds) : [{ tabId: owned, ...byIds }]
      expect(errors).toMatchObject([{ tabId: owned, ok: false, error: refusal(owned) }])
    }

    expect(browser.touchesOf(owned)).toEqual([])
    expect(browser.tabs.get(owned)?.url).toBe(OWN_URL)
  })

  test.each(TAB_METHODS)("%s reaches an own tab and an unowned tab", async (method) => {
    for (const caller of [SESSION_A, SESSION_B, undefined]) {
      const browser = await startBrowser()
      const unowned = browser.addTab().id
      await browser.request(method, { ...ACTION_PARAMS, ...withSession(caller), tabId: unowned })
      expect(browser.touchesOf(unowned)).not.toEqual([])
    }
    for (const target of ["by id", "by default"]) {
      const browser = await startBrowser()
      const owned = await browser.openAs(SESSION_A)
      browser.touches.length = 0
      await browser.request(method, {
        ...ACTION_PARAMS,
        sessionId: SESSION_A,
        ...(target === "by id" ? { tabId: owned } : {}),
      })
      expect(browser.touchesOf(owned)).not.toEqual([])
    }
  })

  test("the active tab fallback stops at another session's tab and still works on an unowned one", async () => {
    const browser = await startBrowser()
    const owned = await browser.openAs(SESSION_A, { active: true })
    browser.touches.length = 0
    for (const caller of [SESSION_B, undefined]) {
      const res = await browser.request("page.text", { ...withSession(caller), settle: false })
      expect(res.error).toBe(refusal(owned))
    }
    expect(browser.touchesOf(owned)).toEqual([])

    browser.tabs.delete(owned)
    const person = browser.addTab({ active: true })
    for (const caller of [SESSION_B, undefined]) {
      const res = await browser.request("tabs.activate", withSession(caller))
      expect(res.result).toMatchObject({ tabId: person.id })
    }
  })

  test.each(MULTI_TAB_READS)("%s fails only for the foreign tab", async (method) => {
    const browser = await startBrowser()
    const foreign = await browser.openAs(SESSION_A)
    const own = await browser.openAs(SESSION_B)
    browser.touches.length = 0
    const res = await browser.request(method, {
      sessionId: SESSION_B,
      tabIds: [foreign, own],
      settle: false,
    })
    expect(res.ok).toBe(true)
    expect(multiResults(res)).toEqual([
      { tabId: foreign, ok: false, error: refusal(foreign) },
      expect.objectContaining({ tabId: own, ok: true }),
    ])
    expect(browser.touchesOf(foreign)).toEqual([])
    expect(browser.touchesOf(own)).not.toEqual([])
  })

  test("close with one own and one foreign tab closes neither", async () => {
    const browser = await startBrowser()
    const foreign = await browser.openAs(SESSION_A)
    const own = await browser.openAs(SESSION_B)
    browser.touches.length = 0
    const res = await browser.request("tabs.close", {
      sessionId: SESSION_B,
      tabIds: [own, foreign],
      force: true,
    })
    expect(res).toEqual({ ok: false, result: undefined, error: refusal(foreign) })
    expect(browser.touches).toEqual([])
    expect([...browser.tabs.keys()]).toEqual([foreign, own])
  })

  test("tabs.list leaves out other sessions' tabs only when a session is given", async () => {
    const browser = await startBrowser()
    const person = browser.addTab().id
    const foreign = await browser.openAs(SESSION_A)
    const own = await browser.openAs(SESSION_B)
    const forB = listedTabs(await browser.request("tabs.list", { sessionId: SESSION_B }))
    expect(forB.map((tab) => [tab.id, tab.owned])).toEqual([
      [person, false],
      [own, true],
    ])
    const forAll = listedTabs(await browser.request("tabs.list", {}))
    expect(forAll.map((tab) => tab.id)).toEqual([person, foreign, own])
  })

  test.each(["session a's tab", "session b's tab", "the person's tab"])(
    "a tab opened from session a's tab belongs to session a while %s is active",
    async (active) => {
      const browser = await startBrowser()
      browser.addTab({ active: active === "the person's tab" })
      const owned = await browser.openAs(SESSION_A, { active: active === "session a's tab" })
      await browser.openAs(SESSION_B, { active: active === "session b's tab" })
      const params = { tabId: browser.openFrom(owned), settle: false }
      for (const caller of [SESSION_B, undefined]) {
        const refused = await browser.request("page.text", { ...params, ...withSession(caller) })
        expect(refused.error).toBe(refusal(params.tabId))
      }
      const allowed = await browser.request("page.text", { ...params, sessionId: SESSION_A })
      expect(allowed.ok).toBe(true)
    },
  )

  test("a tab opened from the person's tab has no owner while a session's tab is active", async () => {
    const browser = await startBrowser()
    const person = browser.addTab().id
    await browser.openAs(SESSION_A, { active: true })
    const child = browser.openFrom(person)
    for (const caller of [SESSION_A, SESSION_B, undefined]) {
      const params = { ...withSession(caller), tabId: child, settle: false }
      expect(await browser.request("page.text", params)).toMatchObject({ ok: true })
    }
  })
})

describe("the person's own controls", () => {
  test("popup focus and close-all, and close --all --force, reach session tabs", async () => {
    const browser = await startBrowser()
    const first = await browser.openAs(SESSION_A)
    expect(await browser.popup({ type: "focus-tab", tabId: first })).toEqual({ ok: true })
    expect(browser.touchesOf(first)).toContainEqual({ api: "update", tabId: first })
    expect(await browser.popup({ type: "close-agent-tabs" })).toEqual({ ok: true, closed: 1 })

    const second = await browser.openAs(SESSION_A)
    const res = await browser.request("tabs.close", { all: true, force: true })
    expect(res.result).toEqual({ closed: [second] })
    expect(browser.tabs.size).toBe(0)
  })

  test.each([
    { msg: "focus-tab", api: "update" },
    { msg: "close-tab", api: "remove" },
    { msg: "close-agent-tabs", api: "remove" },
  ] as const)("popup $msg works as the first call after a restart", async ({ msg, api }) => {
    const browser = await startBrowser()
    const owned = await browser.openAs(SESSION_A)
    browser.touches.length = 0
    const release = browser.holdOwnershipRead()
    await browser.startWorker()
    const reply = browser.popup({ type: msg, tabId: owned })
    await Bun.sleep(5)
    release()
    expect(await reply).toMatchObject({ ok: true })
    expect(browser.touchesOf(owned)).toContainEqual({ api, tabId: owned })
  })
})

describe("ownership after a worker restart", () => {
  test("still refuses other sessions and still serves the owner", async () => {
    const browser = await startBrowser()
    const owned = await browser.openAs(SESSION_A)
    browser.touches.length = 0
    await browser.startWorker()

    for (const caller of [SESSION_B, undefined]) {
      const res = await browser.request("page.text", { ...withSession(caller), tabId: owned })
      expect(res.error).toBe(refusal(owned))
    }
    expect(browser.touchesOf(owned)).toEqual([])
    const read = await browser.request("page.text", { sessionId: SESSION_A, settle: false })
    expect(read.result).toMatchObject({ text: "page text", url: OWN_URL })
  })

  test("a popup close as the first call keeps the ownership of the other tabs", async () => {
    const browser = await startBrowser()
    const closing = await browser.openAs(SESSION_A)
    const kept = await browser.openAs(SESSION_A)
    const release = browser.holdOwnershipRead()
    await browser.startWorker()
    const reply = browser.popup({ type: "close-tab", tabId: closing })
    await Bun.sleep(5)
    expect(browser.sessionStore.tabsmithSessionTabs).toEqual({ [SESSION_A]: [closing, kept] })
    release()
    expect(await reply).toEqual({ ok: true, closed: 1 })
    expect(browser.sessionStore.tabsmithSessionTabs).toEqual({ [SESSION_A]: [kept] })

    await browser.startWorker()
    const res = await browser.request("page.text", { sessionId: SESSION_B, tabId: kept })
    expect(res.error).toBe(refusal(kept))
  })
})
