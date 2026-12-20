import { afterEach, describe, expect, test } from "bun:test"
import {
  type Bridge,
  createBridge,
  EXTENSION_CAPABILITIES,
  isStaleExtension,
} from "../src/bridge.ts"

const ORIGIN = "chrome-extension://testextensionid"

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

afterEach(async () => {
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
    const bridge = await start({ onToken: (token) => void issued.push(token) })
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

  test("rotates the token when another extension pairs so the old token is rejected", async () => {
    const issued: string[] = []
    const bridge = await start({
      token: "initial-token",
      onToken: (token) => void issued.push(token),
    })

    const first = await connect(bridge.port)
    first.send({ t: "auth", token: "initial-token" })
    await first.waitFor((message) => message.t === "auth-ok")

    const { code } = bridge.pair()
    const firstClosed = closed(first.socket)
    const second = await connect(bridge.port)
    second.send({ t: "pair", code })
    const ok = await second.waitFor((message) => message.t === "pair-ok")

    if (typeof ok.token !== "string") {
      throw new Error("pairing response did not include a token")
    }
    expect(ok.token).not.toBe("initial-token")
    expect(issued).toEqual([ok.token])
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

  test("requires capabilities only for the pointer path the extension will use", async () => {
    const bridge = await start({ token: "t" })
    const fake = await connect(bridge.port)
    fake.send({ t: "auth", token: "t" })
    await fake.waitFor((message) => message.t === "auth-ok")
    fake.send({ t: "hello", capabilities: [] })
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

  test("closes sockets that never authenticate", async () => {
    const bridge = await start({ token: "t", authTimeoutMs: 60 })
    const fake = await connect(bridge.port)
    const failure = await fake.waitFor((message) => message.t === "auth-fail", 2000)
    expect(failure.reason).toContain("authentication timeout")
    await closed(fake.socket)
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
})
