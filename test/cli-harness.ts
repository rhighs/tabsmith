import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { type BrowserRecord, EXTENSION_CAPABILITIES } from "../src/bridge.ts"
import { diskExtensionVersion, EXTENSION_ORIGIN } from "../src/config.ts"

export type Message = Record<string, unknown>

export type Env = Record<string, string>

type Output = { readonly code: number; readonly out: string; readonly err: string }

type Fake = {
  readonly closed: Promise<void>
  close(): void
  send(payload: Message): void
  requests(): Message[]
  waitFor(predicate: (msg: Message) => boolean): Promise<Message>
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts")

export const DISK_VERSION = diskExtensionVersion()

export const A: BrowserRecord = {
  name: "a",
  token: "token-of-a",
  pairedAt: 1,
  installId: "install-a",
}

export const B: BrowserRecord = {
  name: "b",
  token: "token-of-b",
  pairedAt: 2,
  installId: "install-b",
}

export const cleanups: Array<() => unknown> = []

export const runCleanups = async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
}

export const isMessage = (val: unknown): val is Message => val !== null && typeof val === "object"

const until = async (check: () => unknown, label: string) => {
  for (let i = 0; i < 1_000; i += 1) {
    if (await check()) {
      return
    }
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${label}`)
}

export const freePort = async (): Promise<number> => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") })
  const port = Number(probe.port)
  await probe.stop(true)
  return port
}

export const isolate = async (port: number, browsers: readonly BrowserRecord[]) => {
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

export const spawnCli = (args: readonly string[], env: Env) => {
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

export const startDaemon = async (browsers: readonly BrowserRecord[] = []) => {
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

export const connect = async (port: number): Promise<Fake> => {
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

export const greet = async (fake: Fake, versionName = DISK_VERSION) => {
  fake.send({
    t: "hello",
    versionName,
    browser: "Fake/1.0",
    capabilities: [...EXTENSION_CAPABILITIES],
  })
  fake.send({ t: "ping" })
  await fake.waitFor((msg) => msg.t === "pong")
}

export const authenticate = async (port: number, record: BrowserRecord, versionName?: string) => {
  const fake = await connect(port)
  fake.send({ t: "auth", token: record.token, installId: record.installId })
  await fake.waitFor((msg) => msg.t === "auth-ok")
  await greet(fake, versionName)
  return fake
}
