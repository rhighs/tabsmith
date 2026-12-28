import { afterEach, describe, expect, test } from "bun:test"
import {
  type Bridge,
  createBridge,
  EXTENSION_CAPABILITIES,
  isStaleExtension,
} from "../src/bridge.ts"
import { diskExtensionVersion } from "../src/config.ts"

const ORIGIN = "chrome-extension://testextensionid"

const REPLACED_REASON =
  "this browser connected a second time; click Take over to use this connection"

type Message = Record<string, unknown>

const isMessage = (value: unknown): value is Message => value !== null && typeof value === "object"

type Fake = {
  readonly socket: WebSocket
  readonly received: Message[]
  send: (payload: unknown) => void
  waitFor: (predicate: (message: Message) => boolean, timeoutMs?: number) => Promise<Message>
}

const bridges: Bridge[] = []
const sockets: WebSocket[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup()
  }
  for (const socket of sockets.splice(0)) {
    try {
      socket.close()
    } catch (error) {
      void error
    }
  }
  for (const bridge of bridges.splice(0)) {
    await bridge.stop()
  }
})

async function start(options: Partial<Parameters<typeof createBridge>[0]> = {}): Promise<Bridge> {
  const bridge = createBridge({ port: 0, extensionOrigin: ORIGIN, ...options })
  bridges.push(bridge)
  await bridge.start()
  return bridge
}

async function connect(port: number, origin = ORIGIN): Promise<Fake> {
  const socket = Reflect.construct(WebSocket, [
    `ws://127.0.0.1:${port}/ws`,
    { headers: { origin } },
  ]) as WebSocket
  sockets.push(socket)
  const received: Message[] = []
  const waiters: Array<{
    predicate: (message: Message) => boolean
    resolve: (message: Message) => void
  }> = []
  socket.addEventListener("message", (event) => {
    let parsed: Message
    try {
      const value: unknown = JSON.parse(String(event.data))
      if (!isMessage(value)) {
        return
      }
      parsed = value
    } catch {
      return
    }
    received.push(parsed)
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]
      if (!waiter) {
        continue
      }
      if (waiter.predicate(parsed)) {
        waiters.splice(index, 1)
        waiter.resolve(parsed)
      }
    }
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not open")), 3000)
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer)
        reject(new Error("socket error"))
      },
      { once: true },
    )
  })
  return {
    socket,
    received,
    send: (payload) => socket.send(JSON.stringify(payload)),
    waitFor: (predicate, timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        const existing = received.find(predicate)
        if (existing) {
          resolve(existing)
          return
        }
        const timer = setTimeout(() => reject(new Error("message not received")), timeoutMs)
        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer)
            resolve(message)
          },
        })
      }),
  }
}

const closed = (socket: WebSocket) =>
  new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }))

const waitForExtension = async (
  bridge: Bridge,
  predicate: (extension: NonNullable<Bridge["extension"]>) => boolean,
) => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (bridge.extension && predicate(bridge.extension)) {
      return
    }
    await Bun.sleep(10)
  }
  throw new Error("extension hello did not arrive")
}

const control = "c".repeat(64)

const rpc = (port: number, token: string | undefined, payload: unknown) =>
  fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(payload),
  })

describe("bridge", () => {
  test("rejects a foreign origin", async () => {
    const bridge = await start({ token: "t" })
    await expect(connect(bridge.port, "https://evil.example")).rejects.toThrow()
  })

  test("accepts a fixed list of store extension origins and rejects others", async () => {
    const cwsOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    const edgeOrigin = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    const bridge = createBridge({
      port: 0,
      extensionOrigins: [ORIGIN, cwsOrigin, edgeOrigin],
      token: "t",
    })
    bridges.push(bridge)
    await bridge.start()

    for (const allowed of [ORIGIN, cwsOrigin, edgeOrigin]) {
      const fake = await connect(bridge.port, allowed)
      fake.send({ t: "auth", token: "t" })
      await fake.waitFor((message) => message.t === "auth-ok")
      fake.socket.close()
    }
    await expect(
      connect(bridge.port, "chrome-extension://cccccccccccccccccccccccccccccccc"),
    ).rejects.toThrow()
    await expect(connect(bridge.port, "https://evil.example")).rejects.toThrow()

    const closedBridge = createBridge({ port: 0, token: "t" })
    bridges.push(closedBridge)
    await closedBridge.start()
    await expect(connect(closedBridge.port, ORIGIN)).rejects.toThrow()
  })

  test("rejects a wrong token", async () => {
    const bridge = await start({ token: "correct" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "wrong" })
    const failure = await fake.waitFor((message) => message.t === "auth-fail")
    expect(failure.reason).toContain("invalid token")
    await closed(fake.socket)
    expect(bridge.connected).toBe(false)
  })

  test("authenticates with the stored token", async () => {
    const bridge = await start({ token: "correct" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "correct" })
    await fake.waitFor((message) => message.t === "auth-ok")
    expect(bridge.connected).toBe(true)
  })

  test("pairs with a one-time code and persists the token", async () => {
    const issued: string[] = []
    const bridge = await start({
      onBrowsers: (browsers) => void issued.push(...browsers.map((browser) => browser.token)),
    })
    expect(bridge.paired).toBe(false)

    const { code } = bridge.pair()
    const fake = await connect(bridge.port)
    fake.send({ t: "pair", code })
    const ok = await fake.waitFor((message) => message.t === "pair-ok")

    if (typeof ok.token !== "string") {
      throw new Error("pairing response did not include a token")
    }
    expect(ok.token.length).toBe(64)
    expect(issued).toEqual([ok.token])
    expect(bridge.paired).toBe(true)
    expect(bridge.connected).toBe(true)
  })

  test("rotates the token when the same install pairs again so the old token is rejected", async () => {
    const issued: string[][] = []
    const bridge = await start({
      browsers: [{ name: "chrome", token: "initial-token", pairedAt: 1, installId: "install-one" }],
      onBrowsers: (browsers) => void issued.push(browsers.map((browser) => browser.token)),
    })

    const first = await connect(bridge.port)
    first.send({ t: "auth", token: "initial-token", installId: "install-one" })
    await first.waitFor((message) => message.t === "auth-ok")

    const { code } = bridge.pair()
    const firstClosed = closed(first.socket)
    const second = await connect(bridge.port)
    second.send({ t: "pair", code, installId: "install-one", label: "chrome" })
    const ok = await second.waitFor((message) => message.t === "pair-ok")

    if (typeof ok.token !== "string") {
      throw new Error("pairing response did not include a token")
    }
    expect(ok.token).not.toBe("initial-token")
    expect(issued).toEqual([[ok.token]])
    await firstClosed

    const stale = await connect(bridge.port)
    const staleClosed = closed(stale.socket)
    stale.send({ t: "auth", token: "initial-token" })
    const failure = await stale.waitFor((message) => message.t === "auth-fail")
    expect(failure.reason).toContain("invalid token")
    await staleClosed
    expect(bridge.connected).toBe(true)
  })

  test("pairs with a click approval page", async () => {
    const bridge = await start()
    const fake = await connect(bridge.port)
    fake.send({ t: "pair-request" })
    const message = await fake.waitFor((entry) => entry.t === "pair-url")
    const url = new URL(String(message.url))
    const page = await fetch(url)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("Allow Tabsmith")
    const token = url.searchParams.get("token")
    if (!token) {
      throw new Error("pair URL has no token")
    }
    const approved = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ token, decision: "allow" }),
    })
    expect(approved.status).toBe(200)
    const ok = await fake.waitFor((entry) => entry.t === "pair-ok")
    expect(typeof ok.token).toBe("string")
    expect(bridge.paired).toBe(true)
    expect(bridge.connected).toBe(true)
  })

  test("rejects an expired pairing code", async () => {
    let clock = 0
    const bridge = await start({ now: () => clock })
    const { code } = bridge.pair()
    clock += 301_000
    const fake = await connect(bridge.port)
    fake.send({ t: "pair", code })
    const failure = await fake.waitFor((message) => message.t === "auth-fail")
    expect(failure.reason).toContain("invalid or expired pairing code")
    expect(bridge.paired).toBe(false)
  })

  test("extends authTimeoutMs while waiting for click-to-pair approval", async () => {
    const bridge = await start({ authTimeoutMs: 80 })
    const fake = await connect(bridge.port)
    fake.send({ t: "pair-request" })
    const message = await fake.waitFor((entry) => entry.t === "pair-url")
    await Bun.sleep(140)
    const url = new URL(String(message.url))
    const token = url.searchParams.get("token") ?? ""
    const approved = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ token, decision: "allow" }),
    })
    expect(approved.status).toBe(200)
    const ok = await fake.waitFor((entry) => entry.t === "pair-ok")
    expect(typeof ok.token).toBe("string")
    expect(bridge.connected).toBe(true)
  })

  test("round-trips a request to the extension", async () => {
    const bridge = await start({ token: "t" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")

    const request = fake.waitFor((message) => message.t === "req")
    const pending = bridge.request<{ ok: boolean }>("status")
    const message = await request
    expect(message.method).toBe("status")
    fake.send({ t: "res", id: message.id, ok: true, result: { ok: true } })
    expect(await pending).toEqual({ ok: true })
  })

  test("requires the selector capability only for the pointer path that uses it", async () => {
    const bridge = await start({ token: "t" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: ["page.pointer"] })
    await waitForExtension(bridge, (extension) => Array.isArray(extension.capabilities))

    await expect(bridge.request("page.pointer", { selector: "button" })).rejects.toThrow(
      "missing page.pointer.selector",
    )

    const coordinateRequest = fake.waitFor((message) => message.t === "req" && message.id === "r1")
    const coordinatePending = bridge.request("page.pointer", { x: 1, y: 2, selector: "button" })
    const coordinate = await coordinateRequest
    fake.send({ t: "res", id: coordinate.id, ok: true, result: { clicked: true } })
    expect(await coordinatePending).toEqual({ clicked: true })

    const refRequest = fake.waitFor((message) => message.t === "req" && message.id === "r2")
    const refPending = bridge.request("page.pointer", { ref: "e1", selector: "button" })
    const ref = await refRequest
    fake.send({ t: "res", id: ref.id, ok: true, result: { clicked: true } })
    expect(await refPending).toEqual({ clicked: true })
  })

  test("adds the reload hint to stale-build extension failures", async () => {
    const bridge = await start({ token: "t" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: [...EXTENSION_CAPABILITIES] })
    await waitForExtension(bridge, (extension) => Array.isArray(extension.capabilities))
    expect(isStaleExtension(bridge.extension)).toBe(false)

    const request = fake.waitFor((message) => message.t === "req")
    const pending = bridge.request("page.text")
    const message = await request
    fake.send({ t: "res", id: message.id, ok: false, error: "unknown method: page.text" })
    await expect(pending).rejects.toThrow("reload Tabsmith Browser Bridge at chrome://extensions")
  })

  test("reports an extension without the full capability set as stale", () => {
    expect(isStaleExtension(undefined)).toBe(false)
    expect(isStaleExtension({ version: "0.2.0" })).toBe(true)
    expect(isStaleExtension({ capabilities: ["page.text"] })).toBe(true)
  })

  test("clears capabilities and rejects retired requests when a socket is replaced", async () => {
    const bridge = await start({ token: "t" })
    const first = await connect(bridge.port)
    first.send({ t: "auth", token: "t" })
    await first.waitFor((message) => message.t === "auth-ok")
    first.send({ t: "hello", capabilities: ["page.text"] })
    await waitForExtension(
      bridge,
      (extension) => extension.capabilities?.includes("page.text") ?? false,
    )

    const firstRequest = first.waitFor((message) => message.t === "req")
    const pending = bridge.request("page.text")
    await firstRequest
    const rejection = pending.then(
      () => new Error("request unexpectedly resolved"),
      (error: Error) => error,
    )

    const second = await connect(bridge.port)
    second.send({ t: "auth", token: "t" })
    await second.waitFor((message) => message.t === "auth-ok")
    expect((await rejection).message).toContain("connection replaced")
    expect(bridge.extension).toBeUndefined()
    await expect(bridge.request("page.text")).rejects.toThrow(
      "did not finish its capability handshake",
    )

    first.send({ t: "hello", capabilities: ["page.text"] })
    await Bun.sleep(20)
    expect(bridge.extension).toBeUndefined()

    second.send({ t: "hello", capabilities: ["page.text"] })
    await waitForExtension(
      bridge,
      (extension) => extension.capabilities?.includes("page.text") ?? false,
    )
  })

  test("fails a request when the extension disconnects", async () => {
    const bridge = await start({ token: "t" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")

    const pending = bridge.request("status")
    await fake.waitFor((message) => message.t === "req")
    fake.socket.close()
    await expect(pending).rejects.toThrow("extension disconnected")
  })

  test("closes a socket that never asks for anything as idle while a browser is paired", async () => {
    const bridge = await start({ token: "t", authTimeoutMs: 60 })
    const fake = await connect(bridge.port)
    const ending = await new Promise<{ code: number; reason: string }>((resolve) =>
      fake.socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason })),
    )
    expect(ending).toEqual({ code: 1000, reason: "idle" })
    expect(fake.received).toEqual([])
  })

  test("sends heartbeats to the authenticated extension", async () => {
    const bridge = await start({ token: "t", heartbeatMs: 40 })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    const ping = await fake.waitFor((message) => message.t === "ping", 2000)
    expect(ping.t).toBe("ping")
  })

  test("hides the control rpc without a control token", async () => {
    const bridge = await start({ token: "t" })
    expect((await rpc(bridge.port, control, { op: "status" })).status).toBe(404)
  })

  test("requires the control token on the control rpc", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    expect((await rpc(bridge.port, "wrong", { op: "status" })).status).toBe(401)
    expect((await rpc(bridge.port, undefined, { op: "status" })).status).toBe(401)
  })

  test("reports status over the control rpc", async () => {
    const bridge = await start({ controlToken: control })
    const response = await rpc(bridge.port, control, { op: "status" })
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    if (!isMessage(body)) {
      throw new Error("status response was not an object")
    }
    if (!isMessage(body.result)) {
      throw new Error("status result was not an object")
    }
    expect(body.ok).toBe(true)
    expect(body.result.port).toBe(bridge.port)
    expect(body.result.connected).toBe(false)
    expect(body.result.paired).toBe(false)
  })

  test("issues pairing codes over the control rpc", async () => {
    const bridge = await start({ controlToken: control })
    const body: unknown = await (await rpc(bridge.port, control, { op: "pair" })).json()
    if (!isMessage(body)) {
      throw new Error("pair response was not an object")
    }
    if (!isMessage(body.result)) {
      throw new Error("pair result was not an object")
    }
    expect(body.ok).toBe(true)
    expect(body.result.code).toMatch(/^\d{6}$/)
    expect(body.result.expiresAt).toBeGreaterThan(Date.now())
    expect(bridge.paired).toBe(false)
  })

  test("forwards allowlisted requests over the control rpc", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: [...EXTENSION_CAPABILITIES] })

    const response = rpc(bridge.port, control, { op: "request", method: "tabs.list" })
    const request = await fake.waitFor((message) => message.t === "req")
    expect(request.method).toBe("tabs.list")
    fake.send({ t: "res", id: request.id, ok: true, result: [{ id: 7, title: "docs" }] })

    const body: unknown = await (await response).json()
    if (!isMessage(body)) {
      throw new Error("request response was not an object")
    }
    expect(body.ok).toBe(true)
    expect(body.result).toEqual([{ id: 7, title: "docs" }])
  })

  test("forwards screenshots only to an extension that advertises the capability", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: ["page.text", "page.navigate", "page.pointer.selector"] })
    await waitForExtension(bridge, (extension) => Array.isArray(extension.capabilities))

    const stale: unknown = await (
      await rpc(bridge.port, control, {
        op: "request",
        method: "page.screenshot",
        params: { tabId: 7 },
      })
    ).json()
    if (!isMessage(stale)) {
      throw new Error("stale response was not an object")
    }
    expect(stale.ok).toBe(false)
    expect(String(stale.error)).toContain("missing page.screenshot")

    fake.send({ t: "hello", capabilities: [...EXTENSION_CAPABILITIES] })
    await waitForExtension(
      bridge,
      (extension) => extension.capabilities?.includes("page.screenshot") === true,
    )
    const response = rpc(bridge.port, control, {
      op: "request",
      method: "page.screenshot",
      params: { tabId: 7 },
    })
    const request = await fake.waitFor(
      (message) => message.t === "req" && message.method === "page.screenshot",
    )
    expect(request.params).toEqual({ tabId: 7 })
    fake.send({ t: "res", id: request.id, ok: true, result: { tabId: 7, data: "cG5n" } })
    const body: unknown = await (await response).json()
    if (!isMessage(body)) {
      throw new Error("screenshot response was not an object")
    }
    expect(body.result).toEqual({ tabId: 7, data: "cG5n" })
  })

  test("refuses methods outside the forwarding allowlist", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    const response = await rpc(bridge.port, control, { op: "request", method: "page.forbidden" })
    expect(response.status).toBe(400)
  })

  test("reports extension failures over the control rpc", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: [...EXTENSION_CAPABILITIES] })

    const response = rpc(bridge.port, control, { op: "request", method: "tabs.list" })
    const request = await fake.waitFor((message) => message.t === "req")
    fake.send({ t: "res", id: request.id, ok: false, error: "tabs unavailable" })

    const body: unknown = await (await response).json()
    if (!isMessage(body)) {
      throw new Error("error response was not an object")
    }
    expect(body.ok).toBe(false)
    expect(body.error).toBe("tabs unavailable")
  })

  test("forwards extension.reload over the control rpc", async () => {
    const bridge = await start({ token: "t", controlToken: control })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")

    const response = rpc(bridge.port, control, { op: "request", method: "extension.reload" })
    const request = await fake.waitFor((message) => message.t === "req")
    expect(request.method).toBe("extension.reload")
    fake.send({ t: "res", id: request.id, ok: true, result: { reloading: true } })

    const body: unknown = await (await response).json()
    if (!isMessage(body)) {
      throw new Error("reload response was not an object")
    }
    expect(body.ok).toBe(true)
    expect(body.result).toEqual({ reloading: true })
  })

  test("retries a safe read once when the extension disconnects and reconnects", async () => {
    const bridge = await start({ token: "t", reconnectWaitMs: 1500 })
    const first = await connect(bridge.port)
    first.send({ t: "auth", token: "t" })
    await first.waitFor((message) => message.t === "auth-ok")
    first.send({ t: "hello", version: "0.4.0", capabilities: [...EXTENSION_CAPABILITIES] })
    await waitForExtension(bridge, (extension) => Boolean(extension.capabilities?.length))

    const pending = bridge.request<{ text: string }>("page.text", { tabId: 1 })
    await first.waitFor((message) => message.t === "req" && message.method === "page.text")
    first.socket.close()

    await Bun.sleep(40)
    const second = await connect(bridge.port)
    second.send({ t: "auth", token: "t" })
    await second.waitFor((message) => message.t === "auth-ok")
    second.send({ t: "hello", version: "0.4.0", capabilities: [...EXTENSION_CAPABILITIES] })
    const retried = await second.waitFor(
      (message) => message.t === "req" && message.method === "page.text",
    )
    second.send({ t: "res", id: retried.id, ok: true, result: { text: "recovered" } })
    expect(await pending).toEqual({ text: "recovered" })
  })

  test("waits for reconnect when a safe read arrives while disconnected", async () => {
    const bridge = await start({ token: "t", reconnectWaitMs: 1500 })
    const pending = bridge.request<Array<{ id: number }>>("tabs.list")

    await Bun.sleep(40)
    const reconnected = await connect(bridge.port)
    reconnected.send({ t: "auth", token: "t" })
    await reconnected.waitFor((message) => message.t === "auth-ok")
    reconnected.send({ t: "hello", version: "0.4.0", capabilities: [...EXTENSION_CAPABILITIES] })
    const req = await reconnected.waitFor(
      (message) => message.t === "req" && message.method === "tabs.list",
    )
    reconnected.send({ t: "res", id: req.id, ok: true, result: [{ id: 9 }] })
    expect(await pending).toEqual([{ id: 9 }])
  })

  test("does not retry mutating actions and explains that the action may or may not have happened", async () => {
    const bridge = await start({ token: "t", reconnectWaitMs: 500 })
    const first = await connect(bridge.port)
    first.send({ t: "auth", token: "t" })
    await first.waitFor((message) => message.t === "auth-ok")
    first.send({ t: "hello", version: "0.4.0", capabilities: [...EXTENSION_CAPABILITIES] })
    await waitForExtension(bridge, (extension) => Boolean(extension.capabilities?.length))

    const pending = bridge.request("page.pointer", { ref: "e1", click: true })
    await first.waitFor((message) => message.t === "req" && message.method === "page.pointer")
    first.socket.close()

    await expect(pending).rejects.toThrow("may or may not have happened")
  })

  test("flags stale extensions when loaded version differs from disk version", () => {
    expect(
      isStaleExtension(
        { version: "0.4.0", versionName: "0.4.0-rc.1", capabilities: [...EXTENSION_CAPABILITIES] },
        "0.4.0-rc.1",
      ),
    ).toBe(false)
    expect(
      isStaleExtension(
        { version: "0.3.9", versionName: "0.3.9", capabilities: [...EXTENSION_CAPABILITIES] },
        "0.4.0-rc.1",
      ),
    ).toBe(true)
  })

  test("includes default and overridden diskVersion in auth-ok and pair-ok payloads", async () => {
    const defaultDiskVersion = diskExtensionVersion()
    const defaultBridge = await start({ token: "tok" })
    const authSocket = await connect(defaultBridge.port)
    authSocket.send({ t: "auth", token: "tok" })
    const authOk = await authSocket.waitFor((message) => message.t === "auth-ok")
    expect(authOk.diskVersion).toBe(defaultDiskVersion)

    const overrideBridge = await start({ token: "tok", diskVersion: "9.9.9-test" })
    const overrideAuth = await connect(overrideBridge.port)
    overrideAuth.send({ t: "auth", token: "tok" })
    const overrideAuthOk = await overrideAuth.waitFor((message) => message.t === "auth-ok")
    expect(overrideAuthOk.diskVersion).toBe("9.9.9-test")

    const { code } = overrideBridge.pair()
    const codePair = await connect(overrideBridge.port)
    codePair.send({ t: "pair", code })
    const codePairOk = await codePair.waitFor((message) => message.t === "pair-ok")
    expect(codePairOk.diskVersion).toBe("9.9.9-test")

    const clickPair = await connect(overrideBridge.port)
    clickPair.send({ t: "pair-request" })
    const pairUrl = await clickPair.waitFor((message) => message.t === "pair-url")
    const url = new URL(String(pairUrl.url))
    const approvalToken = url.searchParams.get("token") ?? ""
    const approved = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ token: approvalToken, decision: "allow" }),
    })
    expect(approved.status).toBe(200)
    const clickPairOk = await clickPair.waitFor((message) => message.t === "pair-ok")
    expect(clickPairOk.diskVersion).toBe("9.9.9-test")
  })
})

const getGlobal = (key: string): unknown => Reflect.get(globalThis, key)

const setGlobal = (key: string, value: unknown): void => {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, key)
    return
  }
  Reflect.set(globalThis, key, value)
}

type BridgeClientStatus = {
  phase: string
  paired: boolean
  connected: boolean
  paused: boolean
  daemonReachable: boolean | null
  diskVersion: string | null
  error: string | null
  bridgePort: number
}

type BridgeClient = {
  getStatus: () => BridgeClientStatus
  hasSocket: () => boolean
  connect: () => Promise<void>
  setPaused: (next: boolean, reason?: string, error?: string | null) => Promise<void>
  publish: (patch: Record<string, unknown>) => void
  closeCurrentSocket: () => void
  pair: (code: string) => Promise<void>
  requestApproval: () => Promise<void>
}

type CreateBridgeClientFn = (
  handleRequest: (method: string, params?: unknown) => Promise<unknown>,
  options?: { onStatusChange?: (status: BridgeClientStatus) => void },
) => BridgeClient

const isBridgeWsModule = (value: unknown): value is { createBridgeClient: CreateBridgeClientFn } =>
  isMessage(value) && typeof value.createBridgeClient === "function"

type AgentTabItem = {
  id: number
  windowId: number
  title: string
  url: string
  active: boolean
  attached: boolean
  sessionId: string | null
  keepOpen: boolean
}

type TabsModule = {
  recordSessionTab: (
    sessionId: string | undefined,
    tabId: number,
    keepOpen?: boolean,
  ) => Promise<void>
  listAgentTabs: (attachedSet?: Set<number>) => Promise<AgentTabItem[]>
}

const isTabsModule = (value: unknown): value is TabsModule =>
  isMessage(value) &&
  typeof value.recordSessionTab === "function" &&
  typeof value.listAgentTabs === "function"

type RuntimeMessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readonly url: string
  readyState = FakeWebSocket.CONNECTING
  readonly sent: Message[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void | Promise<void>) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    const parsed: unknown = JSON.parse(data)
    if (isMessage(parsed)) {
      this.sent.push(parsed)
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeWebSocket.CLOSED) {
      return
    }
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason })
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  async emitMessage(payload: unknown): Promise<void> {
    await this.onmessage?.({ data: JSON.stringify(payload) })
  }

  emitClose(code: number, reason: string): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason })
  }
}

type MockTab = {
  id: number
  windowId: number
  title?: string
  url?: string
  active?: boolean
  groupId?: number
}

type MockGroup = {
  id: number
  title: string
}

function installMockChrome(
  options: {
    local?: Record<string, unknown>
    session?: Record<string, unknown>
    tabs?: MockTab[]
    groups?: MockGroup[]
    manifest?: { version: string; version_name?: string }
    localGetDelayMs?: number
    onLocalGet?: (
      keys: unknown,
      snapshot: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>
    onLocalSet?: (patch: Record<string, unknown>) => Promise<void> | void
    webSocket?: unknown
  } = {},
) {
  const localStore: Record<string, unknown> = { ...(options.local ?? {}) }
  const sessionStore: Record<string, unknown> = { ...(options.session ?? {}) }
  const tabs = options.tabs ?? []
  const groups = options.groups ?? []
  const manifest = options.manifest ?? { version: "0.4.2", version_name: "0.4.2" }
  const messageListeners: RuntimeMessageListener[] = []
  const createdTabs: Array<{ url?: string }> = []
  let reloadCalls = 0

  const readStore = (store: Record<string, unknown>, keys: unknown): Record<string, unknown> => {
    if (Array.isArray(keys)) {
      const out: Record<string, unknown> = {}
      for (const key of keys) {
        if (typeof key === "string" && key in store) {
          out[key] = store[key]
        }
      }
      return out
    }
    if (typeof keys === "string") {
      return keys in store ? { [keys]: store[keys] } : {}
    }
    return { ...store }
  }

  const mockChrome = {
    storage: {
      local: {
        async get(keys: unknown) {
          if (options.onLocalGet) {
            return options.onLocalGet(keys, readStore(localStore, keys))
          }
          if (options.localGetDelayMs) {
            await Bun.sleep(options.localGetDelayMs)
          }
          return readStore(localStore, keys)
        },
        async set(patch: Record<string, unknown>) {
          if (options.onLocalSet) {
            await options.onLocalSet(patch)
          }
          Object.assign(localStore, patch)
        },
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys]
          for (const key of list) {
            delete localStore[key]
          }
        },
      },
      session: {
        async get(keys: unknown) {
          return readStore(sessionStore, keys)
        },
        async set(patch: Record<string, unknown>) {
          Object.assign(sessionStore, patch)
        },
      },
    },
    runtime: {
      getManifest: () => manifest,
      reload: () => {
        reloadCalls += 1
      },
      onStartup: { addListener: () => undefined },
      onInstalled: { addListener: () => undefined },
      onMessage: {
        addListener: (listener: RuntimeMessageListener) => {
          messageListeners.push(listener)
        },
      },
    },
    tabs: {
      query: async () => tabs,
      create: async (createProperties: { url?: string } = {}) => {
        createdTabs.push(createProperties)
        return { id: 999, windowId: 1 }
      },
      onCreated: { addListener: () => undefined },
      onRemoved: { addListener: () => undefined },
      onActivated: { addListener: () => undefined },
    },
    webNavigation: { onCreatedNavigationTarget: { addListener: () => undefined } },
    windows: { onFocusChanged: { addListener: () => undefined } },
    tabGroups: {
      query: async (filter?: { title?: string }) =>
        filter?.title ? groups.filter((group) => group.title === filter.title) : groups,
    },
    debugger: {
      onEvent: { addListener: () => undefined },
      onDetach: { addListener: () => undefined },
      detach: async () => undefined,
    },
    alarms: {
      create: () => undefined,
      onAlarm: { addListener: () => undefined },
    },
    action: {
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
      setBadgeTextColor: async () => undefined,
      setTitle: async () => undefined,
    },
  }

  const previousChrome = getGlobal("chrome")
  const previousWebSocket = getGlobal("WebSocket")
  FakeWebSocket.instances = []
  setGlobal("chrome", mockChrome)
  setGlobal("WebSocket", options.webSocket ?? FakeWebSocket)
  cleanups.push(() => {
    setGlobal("chrome", previousChrome)
    setGlobal("WebSocket", previousWebSocket)
  })

  return {
    localStore,
    sessionStore,
    messageListeners,
    createdTabs,
    getReloadCalls: () => reloadCalls,
  }
}

async function loadBridgeWs(): Promise<CreateBridgeClientFn> {
  const url = new URL("../extension/bridge-ws.js", import.meta.url).href
  const mod: unknown = await import(url)
  if (!isBridgeWsModule(mod)) {
    throw new Error("bridge-ws.js did not export createBridgeClient")
  }
  return mod.createBridgeClient
}

async function loadTabsModule(): Promise<TabsModule> {
  const url = new URL("../extension/tabs.js", import.meta.url).href
  const mod: unknown = await import(url)
  if (!isTabsModule(mod)) {
    throw new Error("tabs.js did not export expected helpers")
  }
  return mod
}

describe("extension bridge-ws", () => {
  const identity = { installId: expect.any(String), label: "chromium" }

  test("persists pauseReason and lastError and restores auth-error and replaced across MV3 restarts", async () => {
    const env = installMockChrome({ local: { token: "stored-token", port: 47389 } })
    const createBridgeClient = await loadBridgeWs()

    const firstClient = createBridgeClient(async () => ({}))
    cleanups.push(() => firstClient.closeCurrentSocket())
    await firstClient.connect()
    const firstSocket = FakeWebSocket.instances[0]
    if (!firstSocket) {
      throw new Error("expected WebSocket to be created")
    }
    firstSocket.emitOpen()
    await firstSocket.emitMessage({ t: "auth-ok", diskVersion: "0.4.9" })
    expect(firstClient.getStatus().diskVersion).toBe("0.4.9")
    expect(firstClient.getStatus().phase).toBe("connected")

    await firstSocket.emitMessage({ t: "auth-fail", reason: "token rotated" })
    expect(env.localStore.token).toBeUndefined()
    expect(env.localStore.paused).toBe(true)
    expect(env.localStore.pauseReason).toBe("auth-fail")
    expect(env.localStore.lastError).toBe("token rotated")
    expect(firstClient.getStatus().phase).toBe("error")
    expect(firstClient.getStatus().paired).toBe(false)
    expect(firstClient.getStatus().diskVersion).toBeNull()

    const restartedAfterAuthFail = createBridgeClient(async () => ({}))
    cleanups.push(() => restartedAfterAuthFail.closeCurrentSocket())
    await restartedAfterAuthFail.connect()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(restartedAfterAuthFail.getStatus().phase).toBe("error")
    expect(restartedAfterAuthFail.getStatus().paired).toBe(false)
    expect(restartedAfterAuthFail.getStatus().paused).toBe(true)
    expect(restartedAfterAuthFail.getStatus().error).toBe("token rotated")

    await restartedAfterAuthFail.setPaused(false)
    expect(env.localStore.paused).toBe(false)
    expect(env.localStore.pauseReason).toBeNull()
    expect(env.localStore.lastError).toBeNull()

    await restartedAfterAuthFail.connect()
    const secondSocket = FakeWebSocket.instances[1]
    if (!secondSocket) {
      throw new Error("expected second WebSocket to be created")
    }
    secondSocket.emitOpen()
    await secondSocket.emitMessage({ t: "pair-ok", token: "fresh-token", diskVersion: "0.5.0" })
    expect(env.localStore.token).toBe("fresh-token")
    expect(env.localStore.pauseReason).toBeNull()
    expect(env.localStore.lastError).toBeNull()
    expect(restartedAfterAuthFail.getStatus().diskVersion).toBe("0.5.0")

    secondSocket.emitClose(1001, "replaced by a new connection")
    await Bun.sleep(10)
    expect(env.localStore.paused).toBe(true)
    expect(env.localStore.pauseReason).toBe("replaced")
    expect(env.localStore.lastError).toBe(REPLACED_REASON)

    const restartedAfterReplace = createBridgeClient(async () => ({}))
    cleanups.push(() => restartedAfterReplace.closeCurrentSocket())
    await restartedAfterReplace.connect()
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(restartedAfterReplace.getStatus().phase).toBe("replaced")
    expect(restartedAfterReplace.getStatus().paired).toBe(true)
    expect(restartedAfterReplace.getStatus().paused).toBe(true)
    expect(restartedAfterReplace.getStatus().error).toBe(REPLACED_REASON)

    await restartedAfterReplace.setPaused(true, "user")
    expect(env.localStore.paused).toBe(true)
    expect(env.localStore.pauseReason).toBe("user")
    expect(env.localStore.lastError).toBeNull()

    const restartedAfterUserPause = createBridgeClient(async () => ({}))
    cleanups.push(() => restartedAfterUserPause.closeCurrentSocket())
    await restartedAfterUserPause.connect()
    expect(restartedAfterUserPause.getStatus().phase).toBe("paused")
    expect(restartedAfterUserPause.getStatus().paired).toBe(true)
    expect(restartedAfterUserPause.getStatus().error).toBeNull()
  })

  test("deduplicates concurrent connect calls while hydrating settings", async () => {
    installMockChrome({
      local: { token: "tok", paused: true, pauseReason: "replaced", lastError: "taken over" },
      localGetDelayMs: 25,
    })
    const createBridgeClient = await loadBridgeWs()
    const client = createBridgeClient(async () => ({}))
    cleanups.push(() => client.closeCurrentSocket())

    await Promise.all([client.connect(), client.connect()])
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(client.getStatus().phase).toBe("replaced")
    expect(client.getStatus().error).toBe("taken over")
  })

  test("reconnect, pair, and requestApproval win when racing an in-flight hydrating connect", async () => {
    const createDeferred = () => {
      let resolve: () => void = () => undefined
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    const createBridgeClient = await loadBridgeWs()

    const reconnectGate = createDeferred()
    const reconnectSetGate = createDeferred()
    let reconnectGetCalls = 0
    installMockChrome({
      local: {
        token: "tok",
        port: 47389,
        paused: true,
        pauseReason: "replaced",
        lastError: REPLACED_REASON,
      },
      onLocalGet: async (_keys, snapshot) => {
        reconnectGetCalls += 1
        if (reconnectGetCalls === 1) {
          await reconnectGate.promise
        }
        return snapshot
      },
      onLocalSet: async () => {
        await reconnectSetGate.promise
      },
    })
    const reconnectStatuses: string[] = []
    const reconnectClient = createBridgeClient(async () => ({}), {
      onStatusChange: (next) => reconnectStatuses.push(next.phase),
    })
    cleanups.push(() => reconnectClient.closeCurrentSocket())

    const hydratingReconnect = reconnectClient.connect()
    await Bun.sleep(0)
    expect(reconnectGetCalls).toBe(1)

    const unpausing = reconnectClient.setPaused(false)
    const concurrentAlarmConnect = reconnectClient.connect()
    reconnectGate.resolve()
    await hydratingReconnect
    expect(reconnectClient.getStatus().paused).toBe(false)
    expect(reconnectStatuses).not.toContain("replaced")
    expect(reconnectStatuses).not.toContain("paused")
    expect(reconnectGetCalls).toBe(1)

    reconnectSetGate.resolve()
    await unpausing
    await concurrentAlarmConnect
    reconnectClient.closeCurrentSocket()
    await reconnectClient.connect()
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(reconnectClient.getStatus().phase).toBe("connecting")
    expect(reconnectClient.getStatus().paused).toBe(false)
    expect(reconnectStatuses).not.toContain("replaced")
    expect(reconnectStatuses).not.toContain("paused")
    const reconnectSocket = FakeWebSocket.instances[1]
    if (!reconnectSocket) {
      throw new Error("expected reconnect WebSocket to be created")
    }
    reconnectSocket.emitOpen()
    expect(reconnectSocket.sent).toEqual([
      { t: "auth", token: "tok", installId: expect.any(String) },
    ])

    const pairGate = createDeferred()
    let pairGetCalls = 0
    installMockChrome({
      local: {
        token: "stale-token",
        port: 47389,
        paused: true,
        pauseReason: "auth-fail",
        lastError: "invalid token",
      },
      onLocalGet: async (_keys, snapshot) => {
        pairGetCalls += 1
        if (pairGetCalls === 1) {
          await pairGate.promise
        }
        return snapshot
      },
    })
    const pairStatuses: string[] = []
    const pairClient = createBridgeClient(async () => ({}), {
      onStatusChange: (next) => pairStatuses.push(next.phase),
    })
    cleanups.push(() => pairClient.closeCurrentSocket())

    const hydratingPair = pairClient.connect()
    await Bun.sleep(0)
    expect(pairGetCalls).toBe(1)

    const pendingPair = pairClient.pair("654321")
    for (let attempt = 0; attempt < 30 && FakeWebSocket.instances.length === 0; attempt += 1) {
      await Bun.sleep(5)
    }
    const pairSocket = FakeWebSocket.instances[0]
    if (!pairSocket) {
      throw new Error("expected pair WebSocket to be created")
    }
    pairGate.resolve()
    await hydratingPair
    pairSocket.emitOpen()
    await pendingPair
    expect(pairSocket.sent).toEqual([{ t: "pair", code: "654321", ...identity }])
    expect(pairClient.getStatus().phase).toBe("pairing")
    expect(pairClient.getStatus().paused).toBe(false)
    expect(pairStatuses).not.toContain("error")
    expect(pairStatuses).not.toContain("paused")

    const approvalGate = createDeferred()
    let approvalGetCalls = 0
    installMockChrome({
      local: {
        token: "stale-token",
        port: 47389,
        paused: true,
        pauseReason: "auth-fail",
        lastError: "invalid token",
      },
      onLocalGet: async (_keys, snapshot) => {
        approvalGetCalls += 1
        if (approvalGetCalls === 1) {
          await approvalGate.promise
        }
        return snapshot
      },
    })
    const approvalStatuses: string[] = []
    const approvalClient = createBridgeClient(async () => ({}), {
      onStatusChange: (next) => approvalStatuses.push(next.phase),
    })
    cleanups.push(() => approvalClient.closeCurrentSocket())

    const hydratingApproval = approvalClient.connect()
    await Bun.sleep(0)
    expect(approvalGetCalls).toBe(1)

    const pendingApproval = approvalClient.requestApproval()
    for (let attempt = 0; attempt < 30 && FakeWebSocket.instances.length === 0; attempt += 1) {
      await Bun.sleep(5)
    }
    const approvalSocket = FakeWebSocket.instances[0]
    if (!approvalSocket) {
      throw new Error("expected approval WebSocket to be created")
    }
    approvalGate.resolve()
    await hydratingApproval
    approvalSocket.emitOpen()
    await pendingApproval
    expect(approvalSocket.sent).toEqual([{ t: "pair-request", ...identity }])
    expect(approvalClient.getStatus().phase).toBe("pairing")
    expect(approvalClient.getStatus().paused).toBe(false)
    expect(approvalStatuses).not.toContain("error")
    expect(approvalStatuses).not.toContain("paused")
  })

  test("requestApproval suppresses auto-auth on open and sends directly when already open", async () => {
    installMockChrome({
      local: {
        token: "stale-token",
        port: 47389,
        paused: true,
        pauseReason: "auth-fail",
        lastError: "invalid token",
      },
    })
    const createBridgeClient = await loadBridgeWs()
    const client = createBridgeClient(async () => ({}))
    cleanups.push(() => client.closeCurrentSocket())

    const pending = client.requestApproval()
    for (let attempt = 0; attempt < 30 && FakeWebSocket.instances.length === 0; attempt += 1) {
      await Bun.sleep(5)
    }
    const socket = FakeWebSocket.instances[0]
    if (!socket) {
      throw new Error("expected WebSocket to be created")
    }
    socket.emitOpen()
    await pending

    expect(socket.sent).toEqual([{ t: "pair-request", ...identity }])
    expect(client.getStatus().phase).toBe("pairing")

    await client.requestApproval()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(socket.sent).toEqual([
      { t: "pair-request", ...identity },
      { t: "pair-request", ...identity },
    ])
  })

  test("recovers from auth-fail across restart via requestApproval against createBridge", async () => {
    const RealWebSocket = WebSocket
    const OriginWebSocket = Object.assign(
      function OriginWebSocket(url: string) {
        return Reflect.construct(RealWebSocket, [url, { headers: { origin: ORIGIN } }]) as WebSocket
      },
      {
        CONNECTING: RealWebSocket.CONNECTING,
        OPEN: RealWebSocket.OPEN,
        CLOSING: RealWebSocket.CLOSING,
        CLOSED: RealWebSocket.CLOSED,
      },
    )

    const bridge = await start({ token: "server-token", diskVersion: "0.5.1" })
    const env = installMockChrome({
      local: { token: "stale-token", port: bridge.port },
      webSocket: OriginWebSocket,
    })
    const createBridgeClient = await loadBridgeWs()

    const waitUntil = async (predicate: () => boolean, label: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) {
          return
        }
        await Bun.sleep(20)
      }
      throw new Error(`timed out waiting for ${label}`)
    }

    const firstClient = createBridgeClient(async () => ({}))
    cleanups.push(() => firstClient.closeCurrentSocket())
    await firstClient.connect()
    await waitUntil(
      () =>
        firstClient.getStatus().phase === "error" &&
        env.localStore.pauseReason === "auth-fail" &&
        env.localStore.token === undefined &&
        !firstClient.hasSocket(),
      "auth-fail handling",
    )
    expect(firstClient.getStatus().paired).toBe(false)
    expect(firstClient.getStatus().paused).toBe(true)
    expect(firstClient.getStatus().error).toContain("invalid token")

    const restartedClient = createBridgeClient(async () => ({}))
    cleanups.push(() => restartedClient.closeCurrentSocket())
    await restartedClient.connect()
    expect(restartedClient.hasSocket()).toBe(false)
    expect(restartedClient.getStatus().phase).toBe("error")
    expect(restartedClient.getStatus().paired).toBe(false)
    expect(restartedClient.getStatus().paused).toBe(true)

    await restartedClient.requestApproval()
    await waitUntil(() => env.createdTabs.length === 1, "pair-url tab creation")
    expect(restartedClient.getStatus().phase).toBe("pairing")

    const pairUrlRaw = env.createdTabs[0]?.url
    if (typeof pairUrlRaw !== "string") {
      throw new Error("pair-url tab did not receive a URL")
    }
    const pairUrl = new URL(pairUrlRaw)
    const approvalToken = pairUrl.searchParams.get("token") ?? ""
    const approved = await fetch(pairUrl, {
      method: "POST",
      body: new URLSearchParams({ token: approvalToken, decision: "allow" }),
    })
    expect(approved.status).toBe(200)

    await waitUntil(
      () => restartedClient.getStatus().phase === "connected" && bridge.connected,
      "pairing completion",
    )
    expect(restartedClient.getStatus().paired).toBe(true)
    expect(restartedClient.getStatus().connected).toBe(true)
    expect(restartedClient.getStatus().diskVersion).toBe("0.5.1")
    expect(typeof env.localStore.token).toBe("string")
    expect(env.localStore.token).not.toBe("stale-token")
    expect(env.localStore.paused).toBe(false)
    expect(env.localStore.pauseReason).toBeNull()
    expect(env.localStore.lastError).toBeNull()
  })
})

describe("extension tabs", () => {
  test("listAgentTabs exposes sessionId and keepOpen across session, keepOpen, unowned, and group tabs", async () => {
    installMockChrome({
      tabs: [
        { id: 10, windowId: 1, title: "Session Keep", url: "https://a.example", active: true },
        { id: 11, windowId: 1, title: "Session Ephemeral", url: "https://b.example" },
        { id: 12, windowId: 1, title: "Unowned CLI", url: "https://c.example" },
        { id: 13, windowId: 1, title: "Group Only", url: "https://d.example", groupId: 77 },
        { id: 14, windowId: 1, title: "Regular Tab", url: "https://e.example" },
      ],
      groups: [{ id: 77, title: "Tabsmith" }],
    })
    const tabsModule = await loadTabsModule()
    await tabsModule.recordSessionTab("sess-alpha", 10, true)
    await tabsModule.recordSessionTab("sess-alpha", 11, false)
    await tabsModule.recordSessionTab(undefined, 12, false)

    const items = await tabsModule.listAgentTabs(new Set([10]))
    expect(items).toEqual([
      {
        id: 10,
        windowId: 1,
        title: "Session Keep",
        url: "https://a.example",
        active: true,
        attached: true,
        sessionId: "sess-alpha",
        keepOpen: true,
      },
      {
        id: 11,
        windowId: 1,
        title: "Session Ephemeral",
        url: "https://b.example",
        active: false,
        attached: false,
        sessionId: "sess-alpha",
        keepOpen: false,
      },
      {
        id: 12,
        windowId: 1,
        title: "Unowned CLI",
        url: "https://c.example",
        active: false,
        attached: false,
        sessionId: null,
        keepOpen: false,
      },
      {
        id: 13,
        windowId: 1,
        title: "Group Only",
        url: "https://d.example",
        active: false,
        attached: false,
        sessionId: null,
        keepOpen: false,
      },
    ])
  })
})

describe("extension background", () => {
  test("restores replaced state on status, reports diskVersion, handles reload-extension, and persists user pause on disconnect and forget", async () => {
    const env = installMockChrome({
      local: {
        token: "tok",
        port: 47389,
        paused: true,
        pauseReason: "replaced",
        lastError: REPLACED_REASON,
      },
      manifest: { version: "0.4.2", version_name: "0.4.2" },
      localGetDelayMs: 25,
    })
    const url = new URL("../extension/background.js", import.meta.url).href
    await import(url)

    const listener = env.messageListeners[0]
    if (!listener) {
      throw new Error("background.js did not register runtime.onMessage listener")
    }

    const restored = await new Promise<unknown>((resolve) => {
      const keepOpen = listener({ type: "status" }, {}, resolve)
      expect(keepOpen).toBe(true)
    })
    if (!isMessage(restored)) {
      throw new Error("restored status payload was not an object")
    }
    expect(restored.phase).toBe("replaced")
    expect(restored.paired).toBe(true)
    expect(restored.paused).toBe(true)
    expect(restored.diskVersion).toBeNull()
    expect(restored.error).toBe(REPLACED_REASON)
    expect(FakeWebSocket.instances).toHaveLength(0)

    const reconnectResp = await new Promise<unknown>((resolve) => {
      const keepOpen = listener({ type: "reconnect" }, {}, resolve)
      expect(keepOpen).toBe(true)
    })
    expect(reconnectResp).toEqual({ ok: true })

    for (let attempt = 0; attempt < 30 && FakeWebSocket.instances.length === 0; attempt += 1) {
      await Bun.sleep(5)
    }
    const socket = FakeWebSocket.instances[0]
    if (!socket) {
      throw new Error("background.js did not open bridge WebSocket on reconnect")
    }
    socket.emitOpen()
    await socket.emitMessage({ t: "auth-ok", diskVersion: "0.4.5" })

    const connectedStatus = await new Promise<unknown>((resolve) => {
      const keepOpen = listener({ type: "status" }, {}, resolve)
      expect(keepOpen).toBe(true)
    })
    if (!isMessage(connectedStatus)) {
      throw new Error("status payload was not an object")
    }
    expect(connectedStatus.phase).toBe("connected")
    expect(connectedStatus.version).toBe("0.4.2")
    expect(connectedStatus.diskVersion).toBe("0.4.5")

    let reloadResponse: unknown
    const keepChannel = listener({ type: "reload-extension" }, {}, (response) => {
      reloadResponse = response
    })
    expect(keepChannel).toBe(false)
    expect(reloadResponse).toEqual({ ok: true, reloading: true })
    await Bun.sleep(80)
    expect(env.getReloadCalls()).toBe(1)

    const disconnectResp = await new Promise<unknown>((resolve) => {
      const keepOpen = listener({ type: "disconnect" }, {}, resolve)
      expect(keepOpen).toBe(true)
    })
    expect(disconnectResp).toEqual({ ok: true, detached: 0 })
    expect(env.localStore.paused).toBe(true)
    expect(env.localStore.pauseReason).toBe("user")
    expect(env.localStore.lastError).toBeNull()

    const openSockets = FakeWebSocket.instances.length
    const forgetting = new Promise<unknown>((resolve) => {
      const keepOpen = listener({ type: "forget" }, {}, resolve)
      expect(keepOpen).toBe(true)
    })
    for (let i = 0; i < 30 && FakeWebSocket.instances.length === openSockets; i += 1) {
      await Bun.sleep(5)
    }
    const unpairSocket = FakeWebSocket.instances[openSockets]
    if (!unpairSocket) {
      throw new Error("background.js did not open a socket to unpair")
    }
    unpairSocket.emitOpen()
    await unpairSocket.emitMessage({ t: "auth-ok" })
    expect(unpairSocket.sent).toEqual([
      { t: "auth", token: "tok", installId: expect.any(String) },
      { t: "unpair" },
    ])
    expect(env.localStore.token).toBe("tok")
    unpairSocket.emitClose(1000, "unpaired")
    expect(await forgetting).toEqual({ ok: true, removed: true })
    expect(env.localStore.pauseReason).toBe("user")
    expect(env.localStore.token).toBeUndefined()

    const afterForget = await new Promise<unknown>((resolve) => {
      listener({ type: "status" }, {}, resolve)
    })
    if (!isMessage(afterForget)) {
      throw new Error("post-forget status payload was not an object")
    }
    expect(afterForget.phase).toBe("unpaired")
    expect(afterForget.diskVersion).toBeNull()
  })
})
