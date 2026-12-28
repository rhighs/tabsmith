import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  type Bridge,
  type BridgeOptions,
  type BrowserRecord,
  createBridge,
  EXTENSION_CAPABILITIES,
} from "../src/bridge.ts"
import type { ManagedBrowserChannel } from "../src/channel.ts"
import { EXTENSION_ORIGIN } from "../src/config.ts"
import { readOwnerRecord, writeOwnerRecord } from "../src/discovery.ts"
import { createBridgeChannel } from "../src/runtime.ts"

type Message = Record<string, unknown>

type Fake = {
  readonly socket: WebSocket
  readonly received: Message[]
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>
  send(payload: Message): void
  requests(): Message[]
  waitFor(predicate: (msg: Message) => boolean): Promise<Message>
}

const CONTROL = "c".repeat(64)

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts")

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const isMessage = (val: unknown): val is Message => val !== null && typeof val === "object"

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

const start = async (opts: Partial<BridgeOptions> = {}): Promise<Bridge> => {
  const bridge = createBridge({
    port: 0,
    extensionOrigin: EXTENSION_ORIGIN,
    controlToken: CONTROL,
    ...opts,
  })
  cleanups.push(() => bridge.stop())
  await bridge.start()
  return bridge
}

const connect = async (port: number): Promise<Fake> => {
  const socket = Reflect.construct(WebSocket, [
    `ws://127.0.0.1:${port}/ws`,
    { headers: { origin: EXTENSION_ORIGIN } },
  ]) as WebSocket
  cleanups.push(() => socket.close())
  const received: Message[] = []
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason }))
  })
  socket.addEventListener("message", (event) => {
    const parsed: unknown = JSON.parse(String(event.data))
    if (isMessage(parsed)) {
      received.push(parsed)
    }
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve())
    socket.addEventListener("error", () => reject(new Error("socket error")))
  })

  return {
    socket,
    received,
    closed,
    send: (payload) => socket.send(JSON.stringify(payload)),
    requests: () => received.filter((msg) => msg.t === "req"),
    waitFor: async (predicate) => {
      await until(() => received.some(predicate), "a message")
      return received.find(predicate) ?? {}
    },
  }
}

const authenticate = async (port: number, token: string, extra: Message = {}): Promise<Fake> => {
  const fake = await connect(port)
  fake.send({ t: "auth", token, ...extra })
  await fake.waitFor((msg) => msg.t === "auth-ok")
  fake.send({ t: "hello", version: "1.0.0", capabilities: [...EXTENSION_CAPABILITIES] })
  fake.send({ t: "ping" })
  await fake.waitFor((msg) => msg.t === "pong")
  return fake
}

const pairWith = async (bridge: Bridge, extra: Message = {}, name?: string) => {
  const { code } = bridge.pair(name)
  const fake = await connect(bridge.port)
  fake.send({ t: "pair", code, ...extra })
  const reply = await fake.waitFor((msg) => msg.t === "pair-ok" || msg.t === "auth-fail")
  return { fake, code, reply }
}

const answer = async (fake: Fake, result: unknown) => {
  const req = await fake.waitFor((msg) => msg.t === "req")
  fake.send({ t: "res", id: req.id, ok: true, result })
  return req
}

const rpc = async (port: number, payload: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${CONTROL}` },
    body: JSON.stringify(payload),
  })
  const body: unknown = await res.json()
  return { status: res.status, body: isMessage(body) ? body : {} }
}

const ALPHA: BrowserRecord = {
  name: "alpha",
  token: "alpha-token",
  pairedAt: 1,
  installId: "install-alpha",
}

const BETA: BrowserRecord = {
  name: "beta",
  token: "beta-token",
  pairedAt: 2,
  installId: "install-beta",
}

const startPair = async (opts: Partial<BridgeOptions> = {}) => {
  const bridge = await start({ browsers: [ALPHA, BETA], ...opts })
  const alpha = await authenticate(bridge.port, ALPHA.token)
  const beta = await authenticate(bridge.port, BETA.token)
  return { bridge, alpha, beta }
}

const freePort = async (): Promise<number> => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") })
  const port = Number(probe.port)
  await probe.stop(true)
  return port
}

const isolate = async (port: number, state?: unknown) => {
  const dir = await mkdtemp(path.join(tmpdir(), "tabsmith-browsers-"))
  const env = {
    TABSMITH_PORT: String(port),
    TABSMITH_DATA_DIR: dir,
    TABSMITH_STATE_FILE: path.join(dir, "owner.json"),
    TABSMITH_STORAGE_FILE: path.join(dir, "state.json"),
  }
  const prev = Object.keys(env).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  cleanups.push(async () => {
    for (const [key, val] of prev) {
      if (val === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = val
      }
    }
    await rm(dir, { recursive: true, force: true })
  })
  if (state !== undefined) {
    await writeFile(env.TABSMITH_STORAGE_FILE, JSON.stringify(state), { mode: 0o600 })
  }
  return { ownerFile: env.TABSMITH_STATE_FILE, storageFile: env.TABSMITH_STORAGE_FILE }
}

const openChannel = async (
  opts: Parameters<typeof createBridgeChannel>[0],
): Promise<ManagedBrowserChannel> => {
  const channel = await createBridgeChannel(opts)
  cleanups.push(() => channel.stop())
  return channel
}

describe("several paired browsers", () => {
  test("stay connected together and each answers only its own requests", async () => {
    const { bridge, alpha, beta } = await startPair()
    const fromAlpha = bridge.request("tabs.list", {}, undefined, "alpha")
    const fromBeta = bridge.request("tabs.list", {}, undefined, "beta")
    const alphaReq = await alpha.waitFor((msg) => msg.t === "req")
    const betaReq = await beta.waitFor((msg) => msg.t === "req")
    expect(alphaReq.id).toBe(betaReq.id)

    beta.send({ t: "res", id: betaReq.id, ok: true, result: "beta tabs" })
    expect(await fromBeta).toBe("beta tabs")
    alpha.send({ t: "res", id: alphaReq.id, ok: true, result: "alpha tabs" })
    expect(await fromAlpha).toBe("alpha tabs")

    expect(bridge.browsers.map(({ name, connected }) => [name, connected])).toEqual([
      ["alpha", true],
      ["beta", true],
    ])
    expect(bridge.connected).toBe(true)
    expect(bridge.extension).toBeUndefined()
  })

  test("route the same tab id only to the named browser", async () => {
    const { bridge, alpha, beta } = await startPair()

    const first = rpc(bridge.port, {
      op: "request",
      method: "page.text",
      params: { tabId: 7 },
      browser: "alpha",
    })
    await answer(alpha, "alpha page")
    expect((await first).body).toEqual({ ok: true, result: "alpha page" })
    expect(beta.requests()).toEqual([])

    const second = rpc(bridge.port, {
      op: "request",
      method: "page.text",
      params: { tabId: 7 },
      browser: "beta",
    })
    await answer(beta, "beta page")
    expect((await second).body).toEqual({ ok: true, result: "beta page" })
    expect(alpha.requests()).toHaveLength(1)
  })

  test("refuse an unnamed request while two are connected and reach neither", async () => {
    const { bridge, alpha, beta } = await startPair()

    const failure = await failureOf(bridge.request("tabs.list"))
    expect(failure).toContain("alpha, beta")
    expect(failure).toContain("--browser")
    await Bun.sleep(30)
    expect(alpha.requests()).toEqual([])
    expect(beta.requests()).toEqual([])
  })

  test("refuse an unnamed tab id even when only one is connected", async () => {
    const bridge = await start({ browsers: [ALPHA, BETA] })
    const alpha = await authenticate(bridge.port, ALPHA.token)

    for (const params of [{ tabId: 7 }, { tabIds: [7] }, { tabId: null }]) {
      expect(await failureOf(bridge.request("page.text", params))).toContain("--browser")
    }
    expect(alpha.requests()).toEqual([])

    const named = bridge.request("page.text", { tabId: 7 }, undefined, "alpha")
    await answer(alpha, "named")
    expect(await named).toBe("named")
    alpha.received.length = 0

    const unnamed = bridge.request("tabs.list", {})
    await answer(alpha, "only connected")
    expect(await unnamed).toBe("only connected")
  })

  test("fail at once when none of them is connected and none is named", async () => {
    const bridge = await start({ browsers: [ALPHA, BETA], reconnectWaitMs: 60_000 })
    const failure = await failureOf(bridge.request("tabs.list"))
    expect(failure).toContain("extension not connected")
    expect(failure).toContain("alpha, beta")
  })

  test("refuse unknown and malformed names without reaching a browser", async () => {
    const { bridge, alpha, beta } = await startPair()

    const unknown = await rpc(bridge.port, { op: "request", method: "tabs.list", browser: "gamma" })
    expect(unknown.body.ok).toBe(false)
    expect(String(unknown.body.error)).toContain("gamma")
    expect(String(unknown.body.error)).toContain("alpha, beta")

    for (const browser of ["", "Alpha", "-a", "a".repeat(33), "alpha\n", 7, null, ["alpha"], {}]) {
      const req = await rpc(bridge.port, { op: "request", method: "tabs.list", browser })
      expect(req.status).toBe(400)
      expect((await rpc(bridge.port, { op: "pair", name: browser })).status).toBe(400)
      expect((await rpc(bridge.port, { op: "unpair", browser })).status).toBe(400)
    }
    expect((await rpc(bridge.port, { op: "unpair" })).status).toBe(400)
    expect(() => bridge.pair("Alpha")).toThrow("a browser name is")

    expect(alpha.requests()).toEqual([])
    expect(beta.requests()).toEqual([])
    expect(bridge.browsers).toHaveLength(2)
  })

  test("a dropped safe read waits for its own browser and never runs in the other", async () => {
    const bridge = await start({ browsers: [ALPHA, BETA], reconnectWaitMs: 2_000 })
    const alpha = await authenticate(bridge.port, ALPHA.token)
    const pending = bridge.request("tabs.list")
    await alpha.waitFor((msg) => msg.t === "req")

    const beta = await authenticate(bridge.port, BETA.token)
    alpha.socket.close()
    await alpha.closed
    await Bun.sleep(60)
    expect(beta.requests()).toEqual([])

    const back = await authenticate(bridge.port, ALPHA.token)
    await answer(back, "alpha again")
    expect(await pending).toBe("alpha again")
    expect(beta.requests()).toEqual([])
  })

  test("a silent one is closed as stale while the other stays connected", async () => {
    const { alpha, beta } = await startPair({ heartbeatMs: 20, staleMs: 150 })
    const talking = setInterval(() => beta.send({ t: "pong" }), 20)
    cleanups.push(() => clearInterval(talking))

    expect(await alpha.closed).toEqual({ code: 1001, reason: "stale" })
    await Bun.sleep(100)
    expect(beta.socket.readyState).toBe(WebSocket.OPEN)
  })

  for (const [label, act, ending] of [
    ["closing", (_bridge: Bridge, alpha: Fake) => alpha.socket.close(), "extension disconnected"],
    [
      "replacing",
      (bridge: Bridge) => authenticate(bridge.port, ALPHA.token),
      "connection replaced",
    ],
    [
      "unpairing over the rpc",
      (bridge: Bridge) => rpc(bridge.port, { op: "unpair", browser: "alpha" }),
      "alpha was unpaired",
    ],
    [
      "unpairing from the extension",
      (_bridge: Bridge, alpha: Fake) => alpha.send({ t: "unpair" }),
      "alpha was unpaired",
    ],
  ] as const) {
    test(`${label} one leaves the other and its pending request alone`, async () => {
      const { bridge, alpha, beta } = await startPair()
      const alphaFailure = failureOf(bridge.request("page.eval", {}, undefined, "alpha"))
      const betaPending = bridge.request("page.eval", { tabId: 7 }, undefined, "beta")
      await alpha.waitFor((msg) => msg.t === "req")
      await beta.waitFor((msg) => msg.t === "req")

      await act(bridge, alpha)
      await alpha.closed
      expect(await alphaFailure).toContain(ending)

      await answer(beta, "beta done")
      expect(await betaPending).toBe("beta done")
      expect(beta.socket.readyState).toBe(WebSocket.OPEN)
    })
  }
})

describe("unpairing", () => {
  test("from the rpc tells the extension why and drops its token", async () => {
    const saved: Array<readonly BrowserRecord[]> = []
    const { bridge, alpha } = await startPair({ onBrowsers: (list) => void saved.push(list) })

    const done = await rpc(bridge.port, { op: "unpair", browser: "alpha" })
    expect(done.body).toEqual({ ok: true, result: { browser: "alpha" } })
    expect(await alpha.closed).toEqual({ code: 1000, reason: "unpaired" })
    const told = await alpha.waitFor((msg) => msg.t === "auth-fail")
    expect(told.reason).toContain("alpha was unpaired")
    expect(saved).toEqual([[BETA]])

    const again = await connect(bridge.port)
    again.send({ t: "auth", token: ALPHA.token })
    await again.waitFor((msg) => msg.t === "auth-fail")

    const unknown = await rpc(bridge.port, { op: "unpair", browser: "alpha" })
    expect(String(unknown.body.error)).toContain("paired browsers: beta")
  })

  test("from the extension closes its socket with 1000 unpaired", async () => {
    const { bridge, alpha } = await startPair()
    alpha.send({ t: "unpair" })
    expect(await alpha.closed).toEqual({ code: 1000, reason: "unpaired" })
    expect(alpha.received.some((msg) => msg.t === "auth-fail")).toBe(false)
    expect(bridge.browsers.map(({ name }) => name)).toEqual(["beta"])
  })

  test("ends a request that waits for the browser to reconnect", async () => {
    const bridge = await start({ browsers: [ALPHA, BETA], reconnectWaitMs: 60_000 })
    const failure = failureOf(bridge.request("tabs.list", {}, undefined, "alpha"))
    await bridge.unpair("alpha")
    expect(await failure).toContain("alpha was unpaired")
  })

  test("keeps the browser paired when the change cannot be stored", async () => {
    const { bridge, alpha } = await startPair({
      onBrowsers: () => {
        throw new Error("disk full")
      },
    })
    const failed = await rpc(bridge.port, { op: "unpair", browser: "beta" })
    expect(failed.body).toEqual({ ok: false, error: "disk full" })
    alpha.send({ t: "unpair" })
    expect((await alpha.closed).code).toBe(1011)
    expect(bridge.browsers.map(({ name }) => name)).toEqual(["alpha", "beta"])
  })
})

describe("browser names", () => {
  test("default to the label and stay unique when pairings overlap", async () => {
    const saved: string[][] = []
    const bridge = await start({
      onBrowsers: async (list) => {
        await Bun.sleep(20)
        saved.push(list.map(({ name }) => name))
      },
    })
    const first = await pairWith(bridge, { installId: "one", label: "chrome" })
    expect(first.reply.browser).toBe("chrome")

    const urls = await Promise.all(
      ["two", "three"].map(async (installId) => {
        const fake = await connect(bridge.port)
        fake.send({ t: "pair-request", installId, label: "chrome" })
        const { url } = await fake.waitFor((msg) => msg.t === "pair-url")
        return { fake, url: new URL(String(url)) }
      }),
    )
    await Promise.all(
      urls.map(({ url }) =>
        fetch(url, {
          method: "POST",
          body: new URLSearchParams({
            token: url.searchParams.get("token") ?? "",
            decision: "allow",
          }),
        }),
      ),
    )
    const names = await Promise.all(
      urls.map(async ({ fake }) => (await fake.waitFor((msg) => msg.t === "pair-ok")).browser),
    )
    expect(names.toSorted()).toEqual(["chrome-2", "chrome-3"])
    expect(saved.at(-1)?.toSorted()).toEqual(["chrome", "chrome-2", "chrome-3"])
    expect(bridge.browsers.every(({ connected }) => connected)).toBe(true)

    expect((await pairWith(bridge, { label: "brave" })).reply.browser).toBe("brave")
    expect((await pairWith(bridge, { label: "netscape" })).reply.browser).toBe("default")
  })

  test("the same install keeps one entry, can be renamed, and loses its old token", async () => {
    let clock = 1_000
    const bridge = await start({ now: () => clock })
    const identity = { installId: "one", label: "chrome" }
    const first = await pairWith(bridge, identity)
    clock = 2_000
    const second = await pairWith(bridge, identity)
    expect(second.reply.browser).toBe("chrome")
    expect(bridge.browsers).toEqual([{ name: "chrome", connected: true, pairedAt: 2_000 }])

    const stale = await connect(bridge.port)
    stale.send({ t: "auth", token: first.reply.token })
    expect((await stale.waitFor((msg) => msg.t === "auth-fail")).reason).toBe("invalid token")

    const renamed = await pairWith(bridge, identity, "rm")
    expect(renamed.reply.browser).toBe("rm")
    expect(bridge.browsers.map(({ name }) => name)).toEqual(["rm"])
    const kept = await pairWith(bridge, identity)
    expect(kept.reply.browser).toBe("rm")
  })

  test("a name another install holds is refused and the code stays usable", async () => {
    const bridge = await start({ browsers: [ALPHA] })
    const { reply, code, fake } = await pairWith(bridge, { installId: "other" }, "alpha")
    expect(reply.t).toBe("auth-fail")
    expect(reply.reason).toBe(
      "the name alpha belongs to another paired browser; choose another name or unpair that browser first",
    )
    await fake.closed
    expect(bridge.browsers.map(({ name }) => name)).toEqual(["alpha"])

    const owner = await connect(bridge.port)
    owner.send({ t: "pair", code, installId: ALPHA.installId })
    expect((await owner.waitFor((msg) => msg.t === "pair-ok")).browser).toBe("alpha")

    const reused = await connect(bridge.port)
    reused.send({ t: "pair", code, installId: "other" })
    await reused.waitFor((msg) => msg.t === "auth-fail")
  })

  test("an extension without an install id pairs, authenticates and later adopts one", async () => {
    let saved: readonly BrowserRecord[] = []
    const bridge = await start({
      onBrowsers: (list) => {
        saved = list
      },
    })
    const first = await pairWith(bridge)
    const second = await pairWith(bridge)
    expect([first.reply.browser, second.reply.browser]).toEqual(["default", "default-2"])

    const token = String(first.reply.token)
    const plain = await authenticate(bridge.port, token)
    expect((await plain.waitFor((msg) => msg.t === "auth-ok")).browser).toBe("default")
    expect(saved.some(({ installId }) => installId !== undefined)).toBe(false)

    await authenticate(bridge.port, token, { installId: "late" })
    await until(() => saved[0]?.installId === "late", "the adopted install id")
    const again = await pairWith(bridge, { installId: "late", label: "chrome" })
    expect(again.reply.browser).toBe("default")
    expect(bridge.browsers).toHaveLength(2)
  })

  test("two approvals from one socket leave a single entry", async () => {
    const bridge = await start()
    const fake = await connect(bridge.port)
    fake.send({ t: "pair-request" })
    fake.send({ t: "pair-request" })
    await until(
      () => fake.received.filter((msg) => msg.t === "pair-url").length === 2,
      "both approval links",
    )
    for (const msg of fake.received.filter((item) => item.t === "pair-url")) {
      const url = new URL(String(msg.url))
      const token = url.searchParams.get("token") ?? ""
      await fetch(url, {
        method: "POST",
        body: new URLSearchParams({ token, decision: "allow" }),
      })
    }
    expect(bridge.browsers.map(({ name }) => name)).toEqual(["default"])
    expect(bridge.connected).toBe(true)
  })
})

describe("stored browsers", () => {
  test("malformed and duplicate records are dropped", async () => {
    const bridge = await start({
      browsers: [
        ALPHA,
        { ...BETA, name: "alpha" },
        { ...BETA, token: ALPHA.token },
        { ...BETA, installId: ALPHA.installId },
        { ...BETA, name: "Beta" },
        { ...BETA, token: "" },
        { name: "beta", token: "x" },
        null,
        BETA,
      ],
    })
    expect(bridge.browsers.map(({ name, pairedAt }) => [name, pairedAt])).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ])
  })

  test("a lone extension-token becomes the browser named default once the port is bound", async () => {
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") })
    cleanups.push(() => blocker.stop(true))
    const port = Number(blocker.port)
    const token = "f".repeat(64)
    const { storageFile } = await isolate(port, { "extension-token": token, other: 1 })
    const before = await readFile(storageFile, "utf8")

    const opening = openChannel({ proxyOnly: false })
    await Bun.sleep(500)
    expect(await readFile(storageFile, "utf8")).toBe(before)

    await blocker.stop(true)
    const channel = await opening
    expect(channel.mode).toBe("owner")
    const stored: unknown = JSON.parse(await readFile(storageFile, "utf8"))
    expect(stored).toEqual({
      other: 1,
      browsers: [{ name: "default", token, pairedAt: expect.any(Number) }],
    })
    if (process.platform !== "win32") {
      expect((await stat(storageFile)).mode & 0o777).toBe(0o600)
    }

    const fake = await authenticate(port, token)
    expect((await fake.waitFor((msg) => msg.t === "auth-ok")).browser).toBe("default")
    const pending = channel.request("page.text", { tabId: 7 })
    await answer(fake, "still paired")
    expect(await pending).toBe("still paired")

    await channel.stop()
    const restarted = await openChannel({ proxyOnly: false })
    expect((await restarted.status()).browsers?.map(({ name }) => name)).toEqual(["default"])
    await authenticate(port, token)
  })

  test("tokens never appear in status or logs", async () => {
    const logs: string[] = []
    const token = "a".repeat(64)
    const bridge = await start({ browsers: [ALPHA], token, log: (line) => logs.push(line) })
    await authenticate(bridge.port, ALPHA.token)
    await authenticate(bridge.port, token)
    const { reply } = await pairWith(bridge, { installId: "one", label: "edge" })
    const wrong = await connect(bridge.port)
    wrong.send({ t: "auth", token: "wrong-token" })
    await wrong.closed
    await bridge.unpair("alpha")

    const { body } = await rpc(bridge.port, { op: "status" })
    expect(isMessage(body.result) && body.result.browsers).toEqual([
      {
        name: "default",
        connected: true,
        pairedAt: expect.any(Number),
        extension: { version: "1.0.0", capabilities: [...EXTENSION_CAPABILITIES] },
      },
      { name: "edge", connected: true, pairedAt: expect.any(Number) },
    ])
    const seen = JSON.stringify([body, bridge.browsers, bridge.events, logs])
    expect(logs.length).toBeGreaterThan(5)
    for (const secret of [ALPHA.token, token, String(reply.token), "wrong-token", CONTROL]) {
      expect(seen).not.toContain(secret)
    }
  })
})

describe("channel to a daemon with several browsers", () => {
  const spawnDaemon = async (ownerFile: string) => {
    const daemon = Bun.spawn([process.execPath, "run", CLI, "daemon"], {
      env: { ...process.env },
      stdout: "ignore",
      stderr: "ignore",
    })
    cleanups.push(() => daemon.kill("SIGKILL"))
    await until(() => readOwnerRecord(ownerFile), "the daemon")
    return daemon
  }

  test("carries the bound browser, the pairing name and unpair", async () => {
    const port = await freePort()
    await isolate(port, { browsers: [ALPHA, BETA] })
    const owner = await openChannel({ proxyOnly: false })
    const alpha = await authenticate(port, ALPHA.token)
    const beta = await authenticate(port, BETA.token)
    const proxy = await openChannel({ proxyOnly: true, browser: "beta" })
    expect(proxy.mode).toBe("proxy")

    const pending = proxy.request("page.text", { tabId: 7 })
    await answer(beta, "beta page")
    expect(await pending).toBe("beta page")
    expect(alpha.requests()).toEqual([])

    const { code } = await proxy.pair("rm")
    const added = await connect(port)
    added.send({ t: "pair", code, installId: "one", label: "chrome" })
    expect((await added.waitFor((msg) => msg.t === "pair-ok")).browser).toBe("rm")

    await proxy.unpair("alpha")
    await alpha.closed
    for (const channel of [owner, proxy]) {
      const status = await channel.status()
      expect(status.browsers?.map(({ name, connected }) => [name, connected])).toEqual([
        ["beta", true],
        ["rm", true],
      ])
      expect(JSON.stringify(status)).not.toContain(BETA.token)
    }
    expect(await failureOf(proxy.unpair("alpha"))).toContain("paired browsers: beta, rm")
  })

  test("does not repeat an unnamed read after a restart when two are paired", async () => {
    const port = await freePort()
    const { ownerFile } = await isolate(port, { browsers: [ALPHA, BETA] })
    const daemon = await spawnDaemon(ownerFile)
    const alpha = await authenticate(port, ALPHA.token)
    const proxy = await openChannel({ proxyOnly: true })
    const failure = failureOf(proxy.request("tabs.list"))
    await alpha.waitFor((msg) => msg.t === "req")

    daemon.kill("SIGKILL")
    await daemon.exited
    await openChannel({ proxyOnly: false })
    const beta = await authenticate(port, BETA.token)
    const message = await failure
    expect(message).toContain("service connection dropped during tabs.list")
    expect(message).toContain("alpha, beta")
    expect(message).toContain("--browser")
    expect(beta.requests()).toEqual([])
  })

  for (const [label, browsers, browser] of [
    ["an unnamed read when one is paired", [ALPHA], undefined],
    ["a named read when two are paired", [ALPHA, BETA], "alpha"],
  ] as const) {
    test(`repeats ${label} after a restart`, async () => {
      const port = await freePort()
      const { ownerFile } = await isolate(port, { browsers })
      const daemon = await spawnDaemon(ownerFile)
      const alpha = await authenticate(port, ALPHA.token)
      const proxy = await openChannel({
        proxyOnly: true,
        ...(browser === undefined ? {} : { browser }),
      })
      const pending = proxy.request("tabs.list")
      await alpha.waitFor((msg) => msg.t === "req")

      daemon.kill("SIGKILL")
      await daemon.exited
      await openChannel({ proxyOnly: false })
      const back = await authenticate(port, ALPHA.token)
      await answer(back, "after restart")
      expect(await pending).toBe("after restart")
    })
  }

  test("sends no name to a daemon that does not know browser names", async () => {
    const ops: unknown[] = []
    const old = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body: unknown = await req.json()
        const op = isMessage(body) ? body.op : undefined
        ops.push(op)
        return Response.json({
          ok: true,
          result: op === "status" ? { port: 1, connected: true, paired: true, events: [] } : "sent",
        })
      },
    })
    cleanups.push(() => old.stop(true))
    const port = Number(old.port)
    const { ownerFile } = await isolate(port)
    await writeOwnerRecord(ownerFile, {
      port,
      controlToken: CONTROL,
      pid: process.pid,
      updatedAt: "",
    })

    const named = await openChannel({ proxyOnly: true, browser: "alpha" })
    const plain = await openChannel({ proxyOnly: true })
    for (const call of [
      () => named.request("tabs.list"),
      () => plain.pair("rm"),
      () => plain.unpair("rm"),
    ]) {
      expect(await failureOf(call())).toContain("restart it with tabsmith service restart")
    }
    expect(ops.every((op) => op === "status")).toBe(true)

    expect(await plain.request<string>("tabs.list")).toBe("sent")
    expect((await plain.status()).browsers).toBeUndefined()
  })
})
