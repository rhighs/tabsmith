import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { type BrowserRecord, EXTENSION_CAPABILITIES } from "../src/bridge.ts"
import type { ChannelStatus } from "../src/channel.ts"
import { formatStatusLines } from "../src/cli-commands.ts"
import { doctorChannelChecks } from "../src/cli-doctor.ts"
import { diskExtensionVersion, EXTENSION_ORIGIN } from "../src/config.ts"
import { writeOwnerRecord } from "../src/discovery.ts"

type Message = Record<string, unknown>

type Env = Record<string, string>

type Output = { readonly code: number; readonly out: string; readonly err: string }

type Fake = {
  readonly closed: Promise<void>
  close(): void
  send(payload: Message): void
  requests(): Message[]
  waitFor(predicate: (msg: Message) => boolean): Promise<Message>
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts")

const DISK_VERSION = diskExtensionVersion()

const POLL_MARGIN_MS = 1_400

const A: BrowserRecord = {
  name: "a",
  token: "token-of-a",
  pairedAt: 1,
  installId: "install-a",
}

const B: BrowserRecord = {
  name: "b",
  token: "token-of-b",
  pairedAt: 2,
  installId: "install-b",
}

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const isMessage = (val: unknown): val is Message => val !== null && typeof val === "object"

const until = async (check: () => unknown, label: string) => {
  for (let i = 0; i < 1_000; i += 1) {
    if (await check()) {
      return
    }
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const freePort = async (): Promise<number> => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") })
  const port = Number(probe.port)
  await probe.stop(true)
  return port
}

const isolate = async (port: number, browsers: readonly BrowserRecord[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), "tabsmith-cli-browser-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ browsers }), { mode: 0o600 })
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("TABSMITH_"),
  )
  const env: Env = {
    ...Object.fromEntries(inherited),
    TABSMITH_PORT: String(port),
    TABSMITH_DATA_DIR: dir,
  }
  return { env, ownerFile: path.join(dir, "browser-bridge-owner.json") }
}

const spawnCli = (args: readonly string[], env: Env) => {
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  cleanups.push(async () => {
    child.kill()
    await child.exited
  })
  return child
}

const startDaemon = async (browsers: readonly BrowserRecord[] = []) => {
  const port = await freePort()
  const { env, ownerFile } = await isolate(port, browsers)
  const daemon = Bun.spawn([process.execPath, "run", CLI, "daemon"], {
    env: { ...env, TABSMITH_BROWSER: "b" },
    stdout: "ignore",
    stderr: "ignore",
  })
  cleanups.push(async () => {
    daemon.kill()
    await daemon.exited
  })
  await until(() => existsSync(ownerFile), "the daemon")

  const run = async (args: readonly string[], extra: Env = {}): Promise<Output> => {
    const child = spawnCli(args, { ...env, ...extra })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, out, err }
  }
  return { port, env, run }
}

const connect = async (port: number): Promise<Fake> => {
  const socket = Reflect.construct(WebSocket, [
    `ws://127.0.0.1:${port}/ws`,
    { headers: { origin: EXTENSION_ORIGIN } },
  ]) as WebSocket
  cleanups.push(() => socket.close())
  const received: Message[] = []
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener("close", () => resolve())
  })
  socket.addEventListener("message", (event) => {
    const msg: unknown = JSON.parse(String(event.data))
    if (!isMessage(msg)) {
      return
    }
    received.push(msg)
    if (msg.t === "req") {
      socket.send(JSON.stringify({ t: "res", id: msg.id, ok: true, result: [] }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve())
    socket.addEventListener("error", () => reject(new Error("socket error")))
  })

  return {
    closed,
    close: () => socket.close(),
    send: (payload) => socket.send(JSON.stringify(payload)),
    requests: () => received.filter((msg) => msg.t === "req"),
    waitFor: async (predicate) => {
      await until(() => received.some(predicate), "a message")
      return received.find(predicate) ?? {}
    },
  }
}

const greet = async (fake: Fake, versionName = DISK_VERSION) => {
  fake.send({
    t: "hello",
    versionName,
    browser: "Fake/1.0",
    capabilities: [...EXTENSION_CAPABILITIES],
  })
  fake.send({ t: "ping" })
  await fake.waitFor((msg) => msg.t === "pong")
}

const authenticate = async (port: number, record: BrowserRecord, versionName?: string) => {
  const fake = await connect(port)
  fake.send({ t: "auth", token: record.token, installId: record.installId })
  await fake.waitFor((msg) => msg.t === "auth-ok")
  await greet(fake, versionName)
  return fake
}

const startPairing = async (env: Env, args: readonly string[]) => {
  const child = spawnCli(["pair", ...args], env)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let out = ""
  let code: string | undefined
  while (code === undefined) {
    const chunk = await reader.read()
    if (chunk.done) {
      throw new Error("tabsmith pair ended without a code")
    }
    out += decoder.decode(chunk.value)
    code = /Pairing code: (\d{6})/.exec(out)?.[1]
  }
  return { child, code }
}

const pairWith = async (port: number, code: string, installId: string) => {
  const fake = await connect(port)
  fake.send({ t: "pair", code, installId, label: "chrome" })
  const reply = await fake.waitFor((msg) => msg.t === "pair-ok")
  await greet(fake)
  return { fake, name: reply.browser, token: String(reply.token) }
}

const pairByApproval = async (port: number, installId: string) => {
  const fake = await connect(port)
  fake.send({ t: "pair-request", installId, label: "brave" })
  const { url } = await fake.waitFor((msg) => msg.t === "pair-url")
  const page = new URL(String(url))
  const body = new FormData()
  body.set("token", page.searchParams.get("token") ?? "")
  body.set("decision", "allow")
  await fetch(page.origin + page.pathname, { method: "POST", body })
  return fake.waitFor((msg) => msg.t === "pair-ok")
}

describe("tabsmith browsers", () => {
  test("lists a connected and a disconnected browser without their tokens", async () => {
    const { port, env, run } = await startDaemon()
    const first = await startPairing(env, ["--name", "a"])
    const a = await pairWith(port, first.code, "install-a")
    const second = await startPairing(env, ["--name", "b"])
    const b = await pairWith(port, second.code, "install-b")
    expect([a.name, b.name]).toEqual(["a", "b"])
    expect(await Promise.all([first.child.exited, second.child.exited])).toEqual([0, 0])
    b.fake.close()
    await b.fake.closed

    const outputs = await Promise.all([
      run(["browsers"], { TABSMITH_BROWSER: "a" }),
      run(["browsers", "--json"]),
      run(["status", "--json"]),
    ])
    expect(outputs.map(({ code }) => code)).toEqual([0, 0, 0])
    expect(outputs[0].out).toBe(`a: connected, v${DISK_VERSION}, Fake/1.0\nb: not connected\n`)
    expect(JSON.parse(outputs[1].out)).toEqual({
      ok: true,
      browsers: [
        {
          name: "a",
          connected: true,
          pairedAt: expect.any(Number),
          browser: "Fake/1.0",
          loadedVersion: DISK_VERSION,
          stale: false,
        },
        { name: "b", connected: false, pairedAt: expect.any(Number), stale: false },
      ],
    })
    for (const { out, err } of outputs) {
      for (const { token } of [a, b]) {
        expect(token).toHaveLength(64)
        expect(out + err).not.toContain(token)
      }
    }
  }, 20_000)

  test("says when nothing is paired and fails when no daemon runs", async () => {
    const { run } = await startDaemon()
    const { env } = await isolate(await freePort(), [])
    const [empty, text, json] = await Promise.all([
      run(["browsers"]),
      run(["browsers"], env),
      run(["browsers", "--json"], env),
    ])
    expect(empty).toMatchObject({ code: 0, err: "" })
    expect(empty.out).toContain("No browser is paired")
    expect(text).toMatchObject({ code: 1, out: "" })
    expect(text.err).toContain("no running bridge daemon")
    expect(json.code).toBe(1)
    expect(JSON.parse(json.out)).toMatchObject({ ok: false })
  }, 20_000)

  test("remove unpairs only the named browser", async () => {
    const { port, run } = await startDaemon([A, B])
    const a = await authenticate(port, A)
    const b = await authenticate(port, B)

    const refused = await Promise.all([
      run(["browsers", "remove", "nope"]),
      run(["browsers", "remove"]),
      run(["browsers", "rename", "a"]),
    ])
    expect(refused.map(({ code }) => code)).toEqual([1, 1, 1])
    expect(refused[0].err).toContain("paired browsers: a, b")

    expect(await run(["browsers", "remove", "a"])).toMatchObject({ code: 0, out: "Unpaired a.\n" })
    await a.closed
    const again = await connect(port)
    again.send({ t: "auth", token: A.token })
    expect((await again.waitFor((msg) => msg.t === "auth-fail")).reason).toBe("invalid token")

    expect((await run(["tabs", "--browser", "b"])).code).toBe(0)
    expect(b.requests()).toHaveLength(1)
    expect((await run(["browsers"])).out).toBe(`b: connected, v${DISK_VERSION}, Fake/1.0\n`)
  }, 20_000)
})

describe("--browser and TABSMITH_BROWSER", () => {
  test("the flag wins, the variable is the default, and a blank variable names nothing", async () => {
    const { port, run } = await startDaemon([A, B])
    const a = await authenticate(port, A)
    const b = await authenticate(port, B)
    const received = () => [a.requests().length, b.requests().length]

    expect((await run(["tabs", "--browser", "b"], { TABSMITH_BROWSER: "a" })).code).toBe(0)
    expect(received()).toEqual([0, 1])

    expect((await run(["tabs"], { TABSMITH_BROWSER: "a" })).code).toBe(0)
    expect(received()).toEqual([1, 1])

    const unnamed = await run(["tabs"], { TABSMITH_BROWSER: "  " })
    expect(unnamed.code).toBe(1)
    expect(unnamed.err).toContain("several browsers are connected (a, b)")
    expect(received()).toEqual([1, 1])
  }, 20_000)

  test("an unknown or empty name fails, and an unknown one lists the known names", async () => {
    const { port, run } = await startDaemon([A, B])
    const fakes = [await authenticate(port, A), await authenticate(port, B)]
    const commands = [["tabs"], ["status"], ["doctor"], ["extension", "reload"]]

    const unknown = await Promise.all([
      ...commands.map((args) => run([...args, "--browser", "nope"])),
      ...commands.map((args) => run([...args, "--json"], { TABSMITH_BROWSER: "nope" })),
    ])
    for (const { code, out, err } of unknown) {
      expect(code).toBe(1)
      expect(out + err).toContain("no paired browser is named nope; paired browsers: a, b")
    }
    for (const { out } of unknown.slice(commands.length)) {
      expect(JSON.parse(out)).toMatchObject({ ok: false })
    }

    const empty = await Promise.all([
      ...commands.map((args) => run([...args, "--browser", ""], { TABSMITH_BROWSER: "a" })),
      run(["tabs", "--browser="]),
    ])
    for (const { code, out, err } of empty) {
      expect(code).toBe(1)
      expect(out).toBe("")
      expect(err).toContain('invalid browser name ""')
    }
    expect(fakes.flatMap((fake) => fake.requests())).toEqual([])
  }, 20_000)
})

describe("tabsmith pair", () => {
  test("--name waits for that pairing, not for a reconnect or another browser", async () => {
    const rm: BrowserRecord = { ...A, name: "rm" }
    const { port, env } = await startDaemon([rm, B])
    const oldRm = await authenticate(port, rm)
    const oldB = await authenticate(port, B)
    const { child, code } = await startPairing(env, ["--name", "rm"])

    oldB.close()
    await oldB.closed
    await authenticate(port, B)
    expect((await pairByApproval(port, "install-c")).browser).toBe("brave")
    oldRm.close()
    await oldRm.closed
    await authenticate(port, rm)
    await Bun.sleep(POLL_MARGIN_MS)
    expect(child.exitCode).toBeNull()

    expect((await pairWith(port, code, "install-a")).name).toBe("rm")
    expect(await child.exited).toBe(0)
  }, 20_000)

  test("without a name waits for a new pairing, not for a reconnect", async () => {
    const { port, env } = await startDaemon([A])
    const { child, code } = await startPairing(env, [])
    await authenticate(port, A)
    await Bun.sleep(POLL_MARGIN_MS)
    expect(child.exitCode).toBeNull()

    expect((await pairWith(port, code, "install-new")).name).toBe("chrome")
    expect(await child.exited).toBe(0)
  }, 20_000)

  test("refuses a bad or empty name without printing a code", async () => {
    const { run } = await startDaemon()
    const outputs = await Promise.all(
      [["--name", "Not Valid"], ["--name", ""], ["--name="], ["--name"]].map((args) =>
        run(["pair", ...args]),
      ),
    )
    for (const { code, out, err } of outputs) {
      expect(code).toBe(1)
      expect(out).toBe("")
      expect(err).toMatch(/invalid browser name|--name requires a value/)
    }
  }, 20_000)
})

describe("status, doctor and extension reload", () => {
  test("report each of several browsers by name, or only the named one", async () => {
    const offline: BrowserRecord = { ...A, name: "offline", token: "token-of-offline" }
    const { port, run } = await startDaemon([A, B, { ...offline, installId: "install-offline" }])
    await authenticate(port, A)
    await authenticate(port, B, "0.0.1")
    const stale = `stale extension (loaded 0.0.1, disk ${DISK_VERSION}); run tabsmith extension reload --browser b`
    const missing =
      "paired but not connected; open offline and click Reconnect in Tabsmith Browser Bridge"

    const [doctor, doctorJson, doctorA, status, statusJson, statusA, statusOffline] =
      await Promise.all([
        run(["doctor"]),
        run(["doctor", "--json"]),
        run(["doctor", "--browser", "a"]),
        run(["status"]),
        run(["status", "--json"]),
        run(["status", "--json"], { TABSMITH_BROWSER: "a" }),
        run(["status", "--browser", "offline"]),
      ])

    expect(doctor.code).toBe(1)
    expect(doctor.out).toContain(`ok extension a: connected (v${DISK_VERSION})\n`)
    expect(doctor.out).toContain(`FAIL extension b: ${stale}\n`)
    expect(doctor.out).toContain(`FAIL extension offline: ${missing}\n`)
    expect(doctorJson.code).toBe(1)
    expect(JSON.parse(doctorJson.out).checks).toEqual(
      expect.arrayContaining([
        { name: "extension b", ok: false, detail: stale },
        { name: "extension offline", ok: false, detail: missing },
      ]),
    )
    expect(doctorA.out).toContain(`ok extension a: connected (v${DISK_VERSION})\n`)
    expect(doctorA.out).not.toMatch(/FAIL extension|extension (b|offline):/)

    expect(status.code).toBe(0)
    expect(status.out.split("\n").filter((line) => line.startsWith("browser "))).toEqual([
      `browser a: connected (v${DISK_VERSION})`,
      `browser b: ${stale}`,
      `browser offline: ${missing}`,
    ])
    expect(JSON.parse(statusJson.out)).toMatchObject({
      connected: true,
      stale: true,
      browsers: [
        { name: "a", stale: false },
        { name: "b", stale: true },
        { name: "offline", stale: false },
      ],
    })
    expect(JSON.parse(statusA.out)).toMatchObject({
      connected: true,
      stale: false,
      loadedVersion: DISK_VERSION,
      browsers: [{ name: "a" }],
    })
    expect(JSON.parse(statusA.out).browsers).toHaveLength(1)
    expect(statusOffline.code).toBe(1)
    expect(statusOffline.out).toContain(`browser offline: ${missing}\n`)
    expect(statusOffline.out).not.toMatch(/browser (a|b):/)
  }, 20_000)

  for (const [label, args, other] of [
    ["the named browser while another stays connected", ["--browser", "a"], "connected"],
    ["the only connected browser", [], "offline"],
  ] as const) {
    test(`reload waits for ${label}`, async () => {
      const { port, run } = await startDaemon([B, A])
      const a = await authenticate(port, A)
      const b = other === "connected" ? await authenticate(port, B) : undefined
      let returnedAt = 0
      const reloaded = a
        .waitFor((msg) => msg.t === "req")
        .then(async (req) => {
          expect(req.method).toBe("extension.reload")
          await Bun.sleep(50)
          a.close()
          await Bun.sleep(800)
          await authenticate(port, A)
          returnedAt = Date.now()
        })

      const result = await run(["extension", "reload", ...args])
      const endedAt = Date.now()
      await reloaded
      expect(result).toMatchObject({
        code: 0,
        out: "Reloaded Tabsmith Browser Bridge and reconnected.\n",
      })
      expect(returnedAt).toBeLessThanOrEqual(endedAt)
      expect(endedAt - returnedAt).toBeLessThan(3_000)
      expect(b?.requests() ?? []).toEqual([])
    }, 20_000)
  }

  test("reload with two connected and none named reloads neither", async () => {
    const { port, run } = await startDaemon([A, B])
    const fakes = [await authenticate(port, A), await authenticate(port, B)]
    const { code, err } = await run(["extension", "reload"])
    expect(code).toBe(1)
    expect(err).toContain("several browsers are connected (a, b); name one with --browser <name>")
    expect(fakes.flatMap((fake) => fake.requests())).toEqual([])
  }, 20_000)

  test("one paired browser keeps the output it had before names", () => {
    const extension = { versionName: "0.0.1", capabilities: [...EXTENSION_CAPABILITIES] }
    const before: ChannelStatus = {
      mode: "proxy",
      port: 1,
      connected: true,
      paired: true,
      extension,
      events: [],
    }
    const now = { ...before, browsers: [{ name: "a", connected: true, pairedAt: 1, extension }] }
    for (const name of [undefined, "a"]) {
      expect(formatStatusLines(now, DISK_VERSION, name)).toEqual(
        formatStatusLines(before, DISK_VERSION),
      )
      expect(doctorChannelChecks(now, DISK_VERSION, name)).toEqual(
        doctorChannelChecks(before, DISK_VERSION),
      )
    }
  })
})

test("a daemon that does not know browser names asks for a restart and still pairs", async () => {
  let pairGeneration = 0
  const old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body: unknown = await req.json()
      if (isMessage(body) && body.op === "pair") {
        pairGeneration += 1
        const result = { code: "123456", expiresAt: Date.now() + 60_000 }
        return Response.json({ ok: true, result })
      }
      const result = { connected: true, paired: true, pairGeneration, events: [] }
      return Response.json({ ok: true, result })
    },
  })
  cleanups.push(() => old.stop(true))
  const port = Number(old.port)
  const { env, ownerFile } = await isolate(port, [])
  await writeOwnerRecord(ownerFile, {
    port,
    controlToken: "c".repeat(64),
    pid: process.pid,
    updatedAt: "",
  })

  for (const args of [["browsers"], ["status", "--browser", "a"], ["doctor", "--browser", "a"]]) {
    const child = spawnCli(args, env)
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(await child.exited).toBe(1)
    expect(out + err).toContain("restart it with tabsmith service restart")
  }
  expect(await spawnCli(["status"], env).exited).toBe(0)
  const { child } = await startPairing(env, [])
  expect(await child.exited).toBe(0)
}, 20_000)
