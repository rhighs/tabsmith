import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const CHROME =
  process.env.E2E_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export const EXTENSION_ID = "moobnapcoklddmjmhbgpmpibpmjfimdd"

const CHROME_ARGS = (process.env.E2E_CHROME_ARGS ?? "").split(" ").filter(Boolean)
const EXTENSION_DIR = fileURLToPath(new URL("../extension", import.meta.url))

export async function waitFor(
  fn,
  { timeoutMs = 20_000, intervalMs = 200, label = "condition" } = {},
) {
  const started = Date.now()
  for (;;) {
    const value = await fn().catch(() => undefined)
    if (value) {
      return value
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    socket.addEventListener("message", (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (!message.id || !this.pending.has(message.id)) {
        return
      }
      const { resolve, reject } = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) {
        reject(new Error(`${message.error.code}: ${message.error.message}`))
      } else {
        resolve(message.result)
      }
    })
  }

  static async connect(url) {
    const socket = new WebSocket(url)
    const cdp = new Cdp(socket)
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true })
      socket.addEventListener("error", () => reject(new Error("cdp connect failed")), {
        once: true,
      })
    })
    return cdp
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  close() {
    try {
      this.socket.close()
    } catch {
      return
    }
  }
}

export const evaluate = async (cdp, sessionId, expression) => {
  const res = await cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  )
  return res.result?.value
}

export async function launchBrowser({ binary, profile, log }) {
  const proc = spawn(
    binary,
    [
      "--headless=new",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-component-update",
      ...CHROME_ARGS,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  const gone = new Promise((resolve) => proc.once("exit", resolve).once("error", resolve))
  const failed = new Promise((_, reject) => proc.once("error", reject))
  const kill = () => proc.kill("SIGKILL")
  process.once("exit", kill)
  proc.stderr.on("data", (chunk) => {
    const line = String(chunk).trim()
    if (line) {
      log("chrome:", line)
    }
  })
  let cdp
  const close = async () => {
    cdp?.close()
    kill()
    await gone
    proc.stderr.destroy()
    process.off("exit", kill)
  }
  try {
    const raw = await Promise.race([
      failed,
      waitFor(() => readFile(join(profile, "DevToolsActivePort"), "utf8"), {
        label: "DevToolsActivePort",
      }),
    ])
    const debugPort = raw.split("\n")[0]
    const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()
    cdp = await Cdp.connect(version.webSocketDebuggerUrl)
    log(`${version.Browser}, debug port ${debugPort}`)
    return { cdp, close, product: version.Browser }
  } catch (error) {
    await close()
    throw error
  }
}

export async function openPopup(cdp) {
  const loaded = await cdp.send("Extensions.loadUnpacked", { path: EXTENSION_DIR })
  if (loaded.id !== EXTENSION_ID) {
    throw new Error(`extension id mismatch: ${loaded.id} != ${EXTENSION_ID}`)
  }
  const { targetId } = await cdp.send("Target.createTarget", {
    url: `chrome-extension://${EXTENSION_ID}/popup.html`,
  })
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
  await waitFor(
    async () => (await evaluate(cdp, sessionId, "document.readyState")) === "complete",
    { label: "popup load" },
  )
  await waitFor(
    async () =>
      (
        await evaluate(
          cdp,
          sessionId,
          `chrome.runtime.sendMessage({ type: "status" }).catch(() => null)`,
        )
      )?.bridgePort,
    { label: "service worker ready" },
  )
  return sessionId
}

export async function setBridgePort(cdp, popupSession, port) {
  await evaluate(cdp, popupSession, `chrome.storage.local.set({ port: ${port} })`)
  await evaluate(cdp, popupSession, `chrome.runtime.sendMessage({ type: "reconnect" })`)
}
