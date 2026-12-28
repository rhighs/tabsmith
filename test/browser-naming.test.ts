import { afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { derivePopupModel, type PopupStatusInput } from "../extension/popup-state.js"
import {
  type Bridge,
  type BridgeOptions,
  type BrowserRecord,
  createBridge,
  EXTENSION_CAPABILITIES,
  isStaleExtension,
} from "../src/bridge.ts"
import { FORWARDABLE } from "../src/bridge-protocol.ts"
import { EXTENSION_ORIGIN } from "../src/config.ts"

type Message = Record<string, unknown>

type Listener = (msg: unknown, sender: unknown, reply: (res: unknown) => void) => boolean

type Worker = {
  readonly store: Message
  readonly openedUrls: string[]
  readonly reloads: () => number
  ask(msg: Message): Promise<Message>
  status(): Promise<Message>
  restart(): Promise<void>
}

type Identity = {
  readInstallId(): Promise<string>
  browserLabel(nav: unknown): string
}

const RealWebSocket = WebSocket

const BETA: BrowserRecord = {
  name: "beta",
  token: "beta-token",
  pairedAt: 1,
  installId: "install-beta",
}

const EXTENSION_DIR = fileURLToPath(new URL("../extension/", import.meta.url))

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const isMessage = (val: unknown): val is Message => val !== null && typeof val === "object"

const isIdentity = (val: unknown): val is Identity =>
  isMessage(val) &&
  typeof val.readInstallId === "function" &&
  typeof val.browserLabel === "function"

const until = async (check: () => unknown, label: string) => {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) {
      return
    }
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const failureOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  )

const openSocket = (url: string) =>
  Reflect.construct(RealWebSocket, [url, { headers: { origin: EXTENSION_ORIGIN } }]) as WebSocket

const start = async (opts: Partial<BridgeOptions> = {}): Promise<Bridge> => {
  const bridge = createBridge({ port: 0, extensionOrigin: EXTENSION_ORIGIN, ...opts })
  cleanups.push(() => bridge.stop())
  await bridge.start()
  return bridge
}

const names = (bridge: Bridge) => bridge.browsers.map(({ name }) => name)

const connect = async (port: number, first: Message) => {
  const socket = openSocket(`ws://127.0.0.1:${port}/ws`)
  cleanups.push(() => socket.close())
  const received: Message[] = []
  socket.addEventListener("message", (event) => {
    const parsed: unknown = JSON.parse(String(event.data))
    if (isMessage(parsed)) {
      received.push(parsed)
    }
  })
  await new Promise((resolve) => socket.addEventListener("open", resolve))
  const send = (payload: Message) => socket.send(JSON.stringify(payload))
  const waitFor = async (type: string) => {
    await until(() => received.some((msg) => msg.t === type), type)
    return received.find((msg) => msg.t === type) ?? {}
  }
  send(first)
  return { socket, received, send, waitFor }
}

const requestPairing = async (bridge: Bridge, identity: Message) => {
  const fake = await connect(bridge.port, { t: "pair-request", ...identity })
  return { fake, url: String((await fake.waitFor("pair-url")).url) }
}

const readPage = async (url: string) => (await fetch(url)).text()

const submit = async (url: string, decision: string, name?: string) => {
  const token = new URL(url).searchParams.get("token") ?? ""
  const res = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({ token, decision, ...(name === undefined ? {} : { name }) }),
  })
  return { status: res.status, html: await res.text() }
}

const chromeArea = (known: Message = {}) =>
  new Proxy(known, {
    get: (area, key) =>
      Reflect.get(area, key) ??
      (String(key).startsWith("on") ? { addListener: () => undefined } : async () => undefined),
  })

const storageArea = (store: Message) => ({
  get: async (keys: string | readonly string[]) => {
    const found = [keys].flat().flatMap((key) => (key in store ? [[key, store[key]]] : []))
    await Bun.sleep(1)
    return Object.fromEntries(found)
  },
  set: async (patch: Message) => {
    Object.assign(store, patch)
  },
  remove: async (keys: string | readonly string[]) => {
    for (const key of [keys].flat()) {
      delete store[key]
    }
  },
})

const swapGlobal = (key: string, val: unknown) => {
  const prev: unknown = Reflect.get(globalThis, key)
  Reflect.set(globalThis, key, val)
  cleanups.push(() => Reflect.set(globalThis, key, prev))
}

const installChrome = (local: Message = {}, overrides: Message = {}) => {
  const listeners: Listener[] = []
  const openedUrls: string[] = []
  let reloads = 0
  const areas: Message = {
    storage: { local: storageArea(local), session: storageArea({}) },
    runtime: chromeArea({
      getManifest: () => ({ version: "0.4.2" }),
      reload: () => {
        reloads += 1
      },
      onMessage: { addListener: (listener: Listener) => listeners.push(listener) },
    }),
    tabs: chromeArea({
      query: async () => [],
      create: async ({ url }: { readonly url?: string }) => {
        openedUrls.push(String(url))
        return { id: 9, windowId: 1 }
      },
    }),
    tabGroups: chromeArea({ query: async () => [] }),
    ...overrides,
  }
  swapGlobal(
    "chrome",
    new Proxy(areas, {
      get: (known, key) => (key in known ? Reflect.get(known, key) : chromeArea()),
    }),
  )
  swapGlobal(
    "WebSocket",
    Object.assign(
      function OriginWebSocket(url: string) {
        return openSocket(url)
      },
      { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
    ),
  )
  return { listeners, openedUrls, reloads: () => reloads }
}

const forgetExtensionModules = () => {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(EXTENSION_DIR)) {
      delete require.cache[key]
    }
  }
}

const startWorker = async (local: Message): Promise<Worker> => {
  const { listeners, openedUrls, reloads } = installChrome(local)
  const ask = (msg: Message) =>
    new Promise<Message>((resolve) => {
      listeners.at(-1)?.(msg, {}, (res) => resolve(isMessage(res) ? res : {}))
    })
  const restart = async () => {
    forgetExtensionModules()
    await import(`${EXTENSION_DIR}background.js`)
  }
  cleanups.push(forgetExtensionModules)
  await restart()
  cleanups.push(() => ask({ type: "disconnect" }))
  return { store: local, openedUrls, reloads, ask, restart, status: () => ask({ type: "status" }) }
}

const untilPhase = (worker: Worker, phase: string) =>
  until(async () => (await worker.status()).phase === phase, `the ${phase} state`)

const pairWorker = async (worker: Worker, name: string) => {
  const opened = worker.openedUrls.length
  await worker.ask({ type: "pair-request" })
  await until(() => worker.openedUrls.length > opened, "the approval page")
  const url = worker.openedUrls.at(-1) ?? ""
  const page = await readPage(url)
  expect((await submit(url, "allow", name)).status).toBe(200)
  await untilPhase(worker, "connected")
  return page
}

const statusOf = async (worker: Worker) =>
  derivePopupModel((await worker.status()) as PopupStatusInput).statusLabel

const loadIdentity = async (): Promise<Identity> => {
  const mod: unknown = await import(`${EXTENSION_DIR}identity.js`)
  if (!isIdentity(mod)) {
    throw new Error("identity.js did not export its helpers")
  }
  return mod
}

describe("extension capabilities", () => {
  test("a call the loaded build does not advertise fails with the reload hint and is not sent", async () => {
    const bridge = await start({ browsers: [BETA] })
    const fake = await connect(bridge.port, { t: "auth", token: BETA.token })
    await fake.waitFor("auth-ok")
    const advertise = async (capabilities: readonly string[]) => {
      fake.received.length = 0
      fake.send({ t: "hello", version: "0.4.2", capabilities })
      fake.send({ t: "ping" })
      await fake.waitFor("pong")
    }
    const calls = [
      ...[...FORWARDABLE].map((method) => ({ method, params: {}, missing: method })),
      {
        method: "page.pointer",
        params: { selector: "button" },
        missing: "page.pointer.selector",
      },
    ]

    await advertise(EXTENSION_CAPABILITIES)
    expect(isStaleExtension(bridge.extension, "0.4.2")).toBe(false)

    for (const { method, params, missing } of calls) {
      await advertise(EXTENSION_CAPABILITIES.filter((item) => item !== missing))
      expect(isStaleExtension(bridge.extension, "0.4.2")).toBe(true)
      if (method === "extension.reload") {
        const reloading = bridge.request(method, params)
        const { id } = await fake.waitFor("req")
        fake.send({ t: "res", id, ok: true, result: "reloading" })
        expect(await reloading).toBe("reloading")
        continue
      }
      const failure = await failureOf(bridge.request(method, params))
      expect(failure).toContain("reload Tabsmith Browser Bridge")
      expect(failure).toContain(`missing ${missing}`)
      expect(fake.received.filter((msg) => msg.t === "req")).toEqual([])
    }
  })

  test("the worker advertises and answers every forwardable method", async () => {
    const bridge = await start({ browsers: [BETA] })
    const worker = await startWorker({ token: BETA.token, port: bridge.port })
    await until(() => bridge.extension, "the hello message")

    const advertised = bridge.extension?.capabilities ?? []
    expect([...FORWARDABLE].filter((method) => !advertised.includes(method))).toEqual([])
    expect(isStaleExtension(bridge.extension)).toBe(false)

    for (const method of FORWARDABLE) {
      const outcome = await failureOf(bridge.request(method, {}, 1_000))
      expect(outcome).not.toContain("unknown method")
      expect(outcome).not.toContain("timed out")
    }
    await until(() => worker.reloads() === 1, "the reload")
  })
})

describe("install identity", () => {
  test("two starts at once create one install id", async () => {
    const store: Message = {}
    installChrome(store)
    const { readInstallId } = await loadIdentity()
    const [first, second] = await Promise.all([readInstallId(), readInstallId()])
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(second).toBe(first)
    expect(store.installId).toBe(first)
  })

  test("the install id and the name outlive a pause and a restart, and the id outlives an unpair", async () => {
    let saved: readonly BrowserRecord[] = []
    const bridge = await start({
      onBrowsers: (list) => {
        saved = list
      },
    })
    const worker = await startWorker({ port: bridge.port })
    expect(await pairWorker(worker, "rm")).toContain('value="chromium"')
    const { installId } = worker.store
    expect(installId).toMatch(/^[0-9a-f-]{36}$/)
    expect(saved).toMatchObject([{ name: "rm", installId }])
    expect((await worker.status()).browserName).toBe("rm")

    await worker.ask({ type: "disconnect" })
    expect(await worker.status()).toMatchObject({ phase: "paused", browserName: "rm" })
    await worker.restart()
    expect(await worker.status()).toMatchObject({ phase: "paused", browserName: "rm" })
    await worker.ask({ type: "reconnect" })
    await untilPhase(worker, "connected")
    expect(await worker.status()).toMatchObject({ browserName: "rm" })
    expect(worker.store.installId).toBe(installId)

    expect(await worker.ask({ type: "forget" })).toEqual({ ok: true, removed: true })
    expect(worker.store.installId).toBe(installId)
    await pairWorker(worker, "again")
    expect(saved).toMatchObject([{ name: "again", installId }])
  })

  test("the label names the product and falls back to chromium", async () => {
    const { browserLabel } = await loadIdentity()
    const branded = (...brands: string[]) => ({
      userAgentData: { brands: ["Not_A Brand", ...brands].map((brand) => ({ brand })) },
    })
    expect(browserLabel(branded("Chromium", "Google Chrome"))).toBe("chrome")
    expect(browserLabel(branded("Chromium", "Brave"))).toBe("brave")
    expect(browserLabel({ brave: {}, ...branded("Chromium", "Google Chrome") })).toBe("brave")
    expect(browserLabel(branded("Chromium", "Microsoft Edge"))).toBe("edge")
    expect(browserLabel(branded("Chromium", "Vivaldi"))).toBe("vivaldi")
    expect(
      browserLabel({
        userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Vivaldi/7.0",
        ...branded("Chromium", "Google Chrome"),
      }),
    ).toBe("vivaldi")
    expect(browserLabel(branded("Chromium", "Opera"))).toBe("opera")
    expect(browserLabel(branded("Chromium", "Opera GX"))).toBe("opera")
    expect(
      browserLabel({
        userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 OPR/114.0",
        ...branded("Chromium", "Google Chrome"),
      }),
    ).toBe("opera")
    expect(browserLabel(branded("Chromium", "Dia"))).toBe("dia")
    expect(
      browserLabel({
        userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Dia/1.0",
        ...branded("Chromium"),
      }),
    ).toBe("dia")
    expect(browserLabel(branded("Chromium", "Arc"))).toBe("arc")
    expect(browserLabel(branded("Chromium"))).toBe("chromium")
    expect(browserLabel({})).toBe("chromium")
  })

  test("approval page accepts vivaldi, opera, and dia as suggested product labels", async () => {
    const bridge = await start()
    for (const label of ["vivaldi", "opera", "dia"]) {
      const req = await requestPairing(bridge, { installId: `install-${label}`, label })
      expect(await readPage(req.url)).toContain(`name="name" value="${label}"`)
    }
  })

  test("tabs work cleanly when tabGroups API is unavailable", async () => {
    const bridge = await start({ browsers: [BETA] })
    const { listeners } = installChrome(
      { token: BETA.token, port: bridge.port },
      {
        tabGroups: undefined,
        tabs: chromeArea({
          query: async () => [{ id: 9, windowId: 1, url: "https://example.com", active: false }],
          get: async () => ({ id: 9, windowId: 1, url: "https://example.com", active: false }),
          create: async ({ url }: { readonly url?: string }) => ({ id: 9, windowId: 1, url }),
          remove: async () => undefined,
        }),
      },
    )
    cleanups.push(forgetExtensionModules)
    forgetExtensionModules()
    const tabsMod = (await import(`${EXTENSION_DIR}tabs.js`)) as {
      supportsTabGroups(): boolean
      ensureGroup(windowId: number, tabId: number): Promise<number | null>
      listAgentTabs(): Promise<unknown[]>
      recordSessionTab(sessionId: string | undefined, tabId: number): Promise<void>
      closeAllAgentTabs(): Promise<number[]>
    }
    expect(tabsMod.supportsTabGroups()).toBe(false)
    await tabsMod.recordSessionTab("s1", 9)
    expect(await tabsMod.ensureGroup(1, 9)).toBeNull()
    expect(await tabsMod.listAgentTabs()).toHaveLength(1)
    expect(await tabsMod.closeAllAgentTabs()).toEqual([9])
    expect(listeners).toEqual([])
  })
})

describe("approval page name", () => {
  test("a bad or taken name says why, pairs nothing and leaves the request open", async () => {
    const bridge = await start({ browsers: [BETA] })
    const { fake, url } = await requestPairing(bridge, { installId: "one", label: "edge" })
    const first = await readPage(url)
    expect(first).toContain('name="name" value="edge"')
    expect(first).not.toContain("autofocus")
    expect(first).not.toContain('role="alert"')

    const rule = "a browser name is 1 to 32 lowercase letters"
    for (const [typed, reason, shown] of [
      ["", rule, ""],
      ["   ", rule, ""],
      ["RM", rule, "RM"],
      ["-a", rule, "-a"],
      ["a".repeat(33), rule, "a".repeat(33)],
      ["<img src=x>", rule, "&lt;img src=x&gt;"],
      ['"><script>x</script>', rule, "&quot;&gt;&lt;script&gt;x&lt;/script&gt;"],
      ["beta", "the name beta belongs to another paired browser", "beta"],
    ] as const) {
      const { status, html } = await submit(url, "allow", typed)
      expect(status).toBe(422)
      expect(html).toContain(reason)
      expect(html).toContain(`name="name" value="${shown}"`)
      expect(html).not.toContain("<img")
      expect(html).not.toContain("<script>x")
      expect(names(bridge)).toEqual(["beta"])
    }
    expect(fake.received.map((msg) => msg.t)).toEqual(["pair-url"])

    const { status, html } = await submit(url, "allow", "  rm  ")
    expect(status).toBe(200)
    expect(html).toContain("<h1>Connected as rm</h1>")
    expect((await fake.waitFor("pair-ok")).browser).toBe("rm")
    expect(names(bridge)).toEqual(["beta", "rm"])
    expect((await submit(url, "allow", "rm")).status).toBe(410)
  })

  test("the field holds the current name of a known browser and a free name otherwise", async () => {
    const chrome = { ...BETA, name: "chrome", token: "chrome-token", installId: "install-chrome" }
    const bridge = await start({ browsers: [BETA, chrome] })
    const known = await requestPairing(bridge, { installId: BETA.installId, label: "chrome" })
    expect(await readPage(known.url)).toContain('name="name" value="beta"')
    const added = await requestPairing(bridge, { installId: "one", label: "chrome" })
    expect(await readPage(added.url)).toContain('name="name" value="chrome-2"')
    expect((await submit(added.url, "allow")).html).toContain("<h1>Connected as chrome-2</h1>")
    expect((await submit(known.url, "allow", "rm")).html).toContain("<h1>Connected as rm</h1>")
    expect(names(bridge)).toEqual(["rm", "chrome", "chrome-2"])
  })

  test("Deny works with a bad name in the field", async () => {
    const bridge = await start()
    const { fake, url } = await requestPairing(bridge, { installId: "one" })
    expect((await submit(url, "deny", "<img src=x>")).html).toContain("<h1>Denied</h1>")
    await fake.waitFor("pair-denied")
    expect(names(bridge)).toEqual([])
    expect((await submit(url, "allow", "rm")).status).toBe(410)
  })
})

describe("unpairing from the popup", () => {
  for (const state of ["connected", "paused", "replaced"]) {
    test(`removes only this browser when it is ${state}`, async () => {
      const bridge = await start({ browsers: [BETA] })
      const beta = await connect(bridge.port, { t: "auth", token: BETA.token })
      const worker = await startWorker({ port: bridge.port })
      await pairWorker(worker, "rm")
      if (state === "paused") {
        await worker.ask({ type: "disconnect" })
      }
      if (state === "replaced") {
        await connect(bridge.port, { t: "auth", token: worker.store.token })
      }
      await untilPhase(worker, state)
      expect(names(bridge)).toEqual(["beta", "rm"])

      expect(await worker.ask({ type: "forget" })).toEqual({ ok: true, removed: true })
      expect(bridge.browsers).toMatchObject([{ name: "beta", connected: true }])
      expect(beta.socket.readyState).toBe(WebSocket.OPEN)
      expect(worker.store.token).toBeUndefined()
      expect(worker.store.browserName).toBeUndefined()
      expect(await worker.status()).toMatchObject({ phase: "unpaired", browserName: null })
      expect(await statusOf(worker)).toBe("Not paired")
    })
  }

  test("clears the token and says the daemon did not confirm when it is stopped", async () => {
    const bridge = await start()
    const worker = await startWorker({ port: bridge.port })
    await pairWorker(worker, "rm")
    await bridge.stop()

    const began = performance.now()
    expect(await worker.ask({ type: "forget" })).toEqual({ ok: true, removed: false })
    expect(performance.now() - began).toBeLessThan(2_500)
    expect(worker.store.token).toBeUndefined()
    expect(worker.store.browserName).toBeUndefined()
    expect(await statusOf(worker)).toBe("Not paired")
  })

  test("gives up after about two seconds when the daemon does not answer", async () => {
    const silent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no")),
      websocket: { message: () => undefined },
    })
    cleanups.push(() => silent.stop(true))
    const worker = await startWorker({ token: "old", port: silent.port, paused: true })

    const began = performance.now()
    expect(await worker.ask({ type: "forget" })).toEqual({ ok: true, removed: false })
    expect(performance.now() - began).toBeWithin(1_900, 2_500)
    expect(worker.store.token).toBeUndefined()
  })

  test("counts as removed when the daemon no longer knows the token", async () => {
    const bridge = await start({ browsers: [BETA] })
    const worker = await startWorker({ token: "gone", port: bridge.port, paused: true })
    expect(await worker.ask({ type: "forget" })).toEqual({ ok: true, removed: true })
    expect(names(bridge)).toEqual(["beta"])
  })
})

test("a profile that has not paired shows Not paired after the idle close while another is paired", async () => {
  const bridge = await start({ browsers: [BETA], authTimeoutMs: 60 })
  const worker = await startWorker({ port: bridge.port })
  await until(
    () => bridge.events.some((line) => line.includes("extension socket closed")),
    "the idle close",
  )
  expect(await worker.status()).toMatchObject({ paired: false, paused: false, error: null })
  expect(await statusOf(worker)).toBe("Not paired")
})
