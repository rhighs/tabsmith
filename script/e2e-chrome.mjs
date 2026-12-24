import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createBridge } from "../src/bridge.ts"
import * as browser from "../src/tools.ts"
import { checkCursor } from "./e2e-cursor.mjs"
import { approveAs, checkNamingAndUnpair } from "./e2e-naming.mjs"

const CHROME =
  process.env.E2E_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
const CHROME_ARGS = (process.env.E2E_CHROME_ARGS ?? "").split(" ").filter(Boolean)
const PORT = Number(process.env.E2E_PORT ?? 47389)
const EXTENSION_DIR = fileURLToPath(new URL("../extension", import.meta.url))
const EXTENSION_ID = "moobnapcoklddmjmhbgpmpibpmjfimdd"

const log = (...args) => console.log("[e2e]", ...args)

async function waitFor(fn, { timeoutMs = 20_000, intervalMs = 200, label = "condition" } = {}) {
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

const profile = await mkdtemp(join(tmpdir(), "scb-e2e-"))
const TEST_OAUTH_SECRET = ["GOCSPX", "LiveTestSecret1234567890"].join("-")

const fixtureServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/trusted-types") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Trusted Types</title></head><body>
          <button id="tt-btn">Trusted click</button>
          <div id="tt-out">waiting</div>
          <script>
            document.getElementById("tt-btn").addEventListener("click", () => {
              document.getElementById("tt-out").textContent = "clicked-under-trusted-types"
            })
          </script>
        </body></html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "require-trusted-types-for 'script'",
          },
        },
      )
    }
    if (pathname === "/broken-overlay") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Broken Overlay</title></head><body>
          <button id="bo-btn">Overlay fail click</button>
          <div id="bo-out">waiting</div>
          <script>
            Element.prototype.attachShadow = () => { throw new Error("shadow DOM blocked") }
            document.getElementById("bo-btn").addEventListener("click", () => {
              document.getElementById("bo-out").textContent = "clicked-despite-overlay-error"
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/api/items") {
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve(
            Response.json({
              items: ["Alpha", "Beta"],
            }),
          )
        }, 250)
      })
    }
    if (pathname === "/spa") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>SPA Settle</title></head><body>
          <div id="app">Loading…</div>
          <script>
            fetch("/api/items")
              .then((r) => r.json())
              .then((data) => {
                const app = document.getElementById("app")
                app.textContent = ""
                const btn = document.createElement("button")
                btn.id = "spa-action"
                btn.textContent = "Ready " + data.items.join(",")
                btn.addEventListener("click", () => {
                  btn.textContent = "Clicked fast"
                })
                app.appendChild(btn)
              })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/delayed") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Delayed</title></head><body>
          <div id="stage">initial</div>
          <script>
            setTimeout(() => {
              const el = document.createElement("div")
              el.id = "late-badge"
              el.textContent = "Appeared late"
              document.getElementById("stage").appendChild(el)
            }, 350)
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/observe-start") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Observe Start</title></head><body>
          <a id="go-next" href="/observe-next">Go Next</a>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/observe-next") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Observe Next</title></head><body>
          <button id="after-btn">Arrived Button</button>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/covered") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Covered</title><style>
          #target-btn{position:fixed;top:40px;left:40px;width:160px;height:40px}
          #blocker{position:fixed;top:30px;left:30px;width:200px;height:80px;background:rgba(0,0,0,0.4);z-index:10}
        </style></head><body>
          <button id="target-btn">Hidden Target</button>
          <div id="blocker">Intercepting Overlay</div>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/secrets") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>OAuth Secret</title></head><body>
          <input id="pw" type="password" value="UltraSecretPass!99" placeholder="Password" />
          <code id="client-secret">${TEST_OAUTH_SECRET}</code>
          <button id="copy-btn" aria-label="Copy to clipboard: ${TEST_OAUTH_SECRET}">Copy</button>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/keys-upload") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Keys and Upload</title></head><body>
          <form id="demo-form">
            <input id="client-name" type="text" value="Stale Default Name" />
            <div id="submit-status">not-submitted</div>
          </form>
          <input id="picker" type="text" placeholder="Typeahead" />
          <div id="picked">none</div>
          <button id="dbl-btn">Double Me</button>
          <div id="dbl-out">0</div>
          <input id="icon-input" type="file" accept="image/png" />
          <div id="file-out">no-file</div>
          <script>
            document.getElementById("demo-form").addEventListener("submit", (e) => {
              e.preventDefault()
              document.getElementById("submit-status").textContent =
                "submitted:" + document.getElementById("client-name").value
            })
            const options = ["app_mention", "message.channels", "reaction_added"]
            let idx = -1
            document.getElementById("picker").addEventListener("keydown", (e) => {
              if (e.key === "ArrowDown") {
                idx = Math.min(options.length - 1, idx + 1)
                e.preventDefault()
              } else if (e.key === "Enter" && idx >= 0) {
                document.getElementById("picked").textContent = "picked:" + options[idx]
                e.preventDefault()
              }
            })
            document.getElementById("dbl-btn").addEventListener("dblclick", () => {
              document.getElementById("dbl-out").textContent = "dbl-ok"
            })
            document.getElementById("icon-input").addEventListener("change", (e) => {
              const f = e.target.files[0]
              document.getElementById("file-out").textContent = f ? "file:" + f.name + ":" + f.size : "no-file"
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/rich-frame") {
      return new Response(
        `<!doctype html><html><body>
          <button id="frame-btn">Inside Iframe</button>
          <div id="frame-out">idle</div>
          <script>
            document.getElementById("frame-btn").addEventListener("click", () => {
              document.getElementById("frame-out").textContent = "iframe-clicked"
              window.parent.postMessage("iframe-clicked", "*")
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/rich-snapshot") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Rich Snapshot</title></head><body>
          <div id="picker-box" role="listbox">
            <div role="option" aria-selected="true" style="padding:4px">app_mention</div>
            <div role="option" aria-selected="false" style="padding:4px">reaction_added</div>
          </div>
          <div id="radio-box" role="radiogroup">
            <div role="radio" aria-checked="true" style="padding:4px">Internal</div>
            <div role="radio" aria-checked="false" style="padding:4px">External</div>
          </div>
          <div id="toggle" role="switch" aria-checked="false" style="padding:4px;cursor:pointer">Dark Mode</div>
          <button id="unlabelled" data-testid="row-actions" style="width:24px;height:24px"></button>
          <div id="shadow-host"></div>
          <div id="status-log">start</div>
          <iframe id="child-frame" src="/rich-frame" style="width:240px;height:80px;border:1px solid #999"></iframe>
          <script>
            const logEl = document.getElementById("status-log")
            const toggle = document.getElementById("toggle")
            toggle.addEventListener("click", () => {
              const next = toggle.getAttribute("aria-checked") !== "true"
              toggle.setAttribute("aria-checked", String(next))
              logEl.textContent += "|toggle:" + next
            })
            const host = document.getElementById("shadow-host")
            const sr = host.attachShadow({ mode: "open" })
            const sbtn = document.createElement("button")
            sbtn.textContent = "Shadow Click"
            sbtn.addEventListener("click", () => {
              logEl.textContent += "|shadow-clicked"
            })
            sr.appendChild(sbtn)
            window.addEventListener("message", (e) => {
              logEl.textContent += "|" + e.data
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/batch-demo") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Batch Demo</title></head><body>
          <input id="event-input" type="text" placeholder="Search event" />
          <div id="event-results" role="listbox"></div>
          <div id="added-events"></div>
          <form id="consent-form">
            <label for="app-name">App Name</label>
            <input id="app-name" type="text" value="Old App" />
            <label for="support-email">Support Email</label>
            <input id="support-email" type="text" value="" />
            <button id="save-consent" type="submit">Save Consent</button>
          </form>
          <div id="consent-result">pending</div>
          <script>
            const catalog = [
              "app_mention",
              "message.channels",
              "message.im",
              "reaction_added",
              "channel_created",
            ]
            const added = []
            const input = document.getElementById("event-input")
            const results = document.getElementById("event-results")
            const renderOptions = () => {
              const q = input.value.trim().toLowerCase()
              results.textContent = ""
              if (!q) return
              for (const name of catalog.filter((item) => item.includes(q))) {
                const opt = document.createElement("div")
                opt.setAttribute("role", "option")
                opt.style.cssText = "padding:4px;cursor:pointer"
                opt.textContent = name
                opt.addEventListener("click", () => {
                  added.push(name)
                  document.getElementById("added-events").textContent = "events:" + added.join(",")
                  input.value = ""
                  results.textContent = ""
                })
                results.appendChild(opt)
              }
            }
            input.addEventListener("input", renderOptions)
            document.getElementById("consent-form").addEventListener("submit", (e) => {
              e.preventDefault()
              document.getElementById("consent-result").textContent =
                "saved:" +
                document.getElementById("app-name").value +
                "|" +
                document.getElementById("support-email").value
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/parallel") {
      const id = new URL(request.url).searchParams.get("id") ?? "X"
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Tab ${id}</title></head><body>
          <div id="label">TAB:${id}</div>
          <button id="act">Act ${id}</button>
          <button id="copy-clip">Copy ${id}</button>
          <a id="open-child" href="/parallel?id=${id}-CHILD" target="_blank">Open child</a>
          <div id="out">idle</div>
          <script>
            document.getElementById("act").addEventListener("click", () => {
              document.getElementById("out").textContent =
                "acted:${id}:focused=" + String(document.hasFocus())
            })
            document.getElementById("copy-clip").addEventListener("click", async () => {
              try {
                await navigator.clipboard.writeText("clip-${id}")
                document.getElementById("out").textContent = "clip-ok:${id}"
              } catch (err) {
                document.getElementById("out").textContent = "clip-err:" + String(err)
              }
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/dialog") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Dialog Test</title></head><body>
          <button id="btn-confirm">Ask Confirm</button>
          <button id="btn-prompt">Ask Prompt</button>
          <div id="dialog-out">idle</div>
          <script>
            document.getElementById("btn-confirm").addEventListener("click", () => {
              const ok = window.confirm("Delete workspace?")
              document.getElementById("dialog-out").textContent = ok ? "confirm:accepted" : "confirm:dismissed"
            })
            document.getElementById("btn-prompt").addEventListener("click", () => {
              const value = window.prompt("Workspace name?", "default")
              document.getElementById("dialog-out").textContent = "prompt:" + String(value)
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/api/ok-200") {
      return Response.json({ ok: true })
    }
    if (pathname === "/api/fail-500") {
      return Response.json({ error: "boom" }, { status: 500 })
    }
    if (pathname === "/telemetry") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Telemetry Test</title></head><body>
          <div id="tel-status">loading</div>
          <script>
            console.log("telemetry-boot")
            console.error("telemetry-boom")
            setTimeout(() => { throw new Error("uncaught-telemetry-err") }, 15)
            Promise.all([fetch("/api/ok-200"), fetch("/api/fail-500")]).then(() => {
              document.getElementById("tel-status").textContent = "telemetry-done"
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    if (pathname === "/controls") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Controls Test</title></head><body>
          <div id="scoped-card">Scoped Card Only: Alpha-Beta-Gamma</div>
          <div id="noise">Unrelated Body Noise</div>
          <label for="country">Country</label>
          <select id="country">
            <option value="us">United States</option>
            <option value="de">Germany</option>
            <option value="jp">Japan</option>
          </select>
          <div id="select-out">none</div>
          <div id="scroll-box" style="height:100px;overflow:auto;border:1px solid #ccc">
            <div style="height:600px">Scrollable Box Content</div>
          </div>
          <div style="height:2000px">Spacer</div>
          <div id="far-footer">Far Footer Target</div>
          <script>
            document.getElementById("country").addEventListener("change", (e) => {
              document.getElementById("select-out").textContent = "selected:" + e.target.value
            })
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }
    return new Response("not found", { status: 404 })
  },
})
const fixtureUrl = `http://127.0.0.1:${fixtureServer.port}`
let pairedBrowsers
let bridge = createBridge({
  port: PORT,
  extensionOrigin: `chrome-extension://${EXTENSION_ID}`,
  onBrowsers: (browsers) => {
    pairedBrowsers = browsers
  },
  log: (message) => log("bridge:", message),
})
await bridge.start()
log(`bridge listening on 127.0.0.1:${bridge.port}`)

const chrome = spawn(
  CHROME,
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
process.once("exit", () => {
  try {
    chrome.kill("SIGKILL")
  } catch {
    return
  }
})
chrome.stderr.on("data", (chunk) => {
  const line = String(chunk).trim()
  if (line) {
    log("chrome:", line)
  }
})

let cdp
try {
  const portFile = join(profile, "DevToolsActivePort")
  const raw = await waitFor(() => readFile(portFile, "utf8"), { label: "DevToolsActivePort" })
  const debugPort = raw.split("\n")[0]
  const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()
  cdp = await Cdp.connect(version.webSocketDebuggerUrl)
  log(`chrome ${version.Browser}, debug port ${debugPort}`)

  const loaded = await cdp.send("Extensions.loadUnpacked", { path: EXTENSION_DIR })
  log(`loaded extension ${loaded.id}`)
  if (loaded.id !== EXTENSION_ID) {
    throw new Error(`extension id mismatch: ${loaded.id} != ${EXTENSION_ID}`)
  }

  const popupUrl = `chrome-extension://${EXTENSION_ID}/popup.html`
  const { targetId } = await cdp.send("Target.createTarget", { url: popupUrl })
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
  await waitFor(
    async () =>
      (
        await cdp.send(
          "Runtime.evaluate",
          { expression: "document.readyState", returnByValue: true },
          sessionId,
        )
      ).result.value === "complete",
    { label: "popup load" },
  )
  await waitFor(
    async () => {
      const res = await cdp.send(
        "Runtime.evaluate",
        {
          expression: `chrome.runtime.sendMessage({ type: "status" }).catch(() => null)`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      )
      return Boolean(res.result?.value?.bridgePort)
    },
    { label: "service worker ready" },
  )

  if (bridge.port !== 47389) {
    await cdp.send(
      "Runtime.evaluate",
      {
        expression: `chrome.storage.local.set({ port: ${bridge.port} })`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    )
    await cdp.send(
      "Runtime.evaluate",
      {
        expression: `chrome.runtime.sendMessage({ type: "reconnect" })`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    )
  }

  const readPopupDom = async () => {
    const res = await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const byId = (id) => document.getElementById(id)
          const tabs = [...document.querySelectorAll("#tabs-list .tab-row")].map((row) => ({
            title: row.querySelector(".tab-name")?.textContent ?? "",
            host: row.querySelector(".tab-host")?.textContent ?? "",
            session: row.querySelector(".tab-session")?.textContent ?? "",
          }))
          return {
            badge: byId("badge-label")?.textContent ?? "",
            name: byId("browser-name")?.textContent ?? "",
            notice: byId("notice")?.hidden ? "" : (byId("notice")?.textContent ?? ""),
            tone: byId("badge")?.dataset?.tone ?? "",
            primaryHidden: byId("primary-action")?.hidden ?? true,
            primaryText: byId("primary-action")?.textContent ?? "",
            secondaryHidden: byId("secondary-action")?.hidden ?? true,
            secondaryText: byId("secondary-action")?.textContent ?? "",
            codeHidden: byId("code-section")?.hidden ?? true,
            unpairHidden: byId("unpair-area")?.hidden ?? true,
            tabsHidden: byId("tabs-card")?.hidden ?? true,
            tabsCount: byId("tabs-count")?.textContent ?? "",
            closeAllHidden: byId("close-all-tabs")?.hidden ?? true,
            tabs,
          }
        })()`,
        returnByValue: true,
      },
      sessionId,
    )
    return res.result?.value
  }

  await waitFor(
    async () => {
      const dom = await readPopupDom()
      return (
        dom &&
        dom.badge === "Not paired" &&
        !dom.primaryHidden &&
        dom.primaryText === "Connect to Tabsmith" &&
        !dom.codeHidden &&
        dom.unpairHidden
      )
    },
    { label: "popup unpaired DOM state" },
  )
  log("popup unpaired DOM state ok")

  const response = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `chrome.runtime.sendMessage({ type: "pair-request" })`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  )
  log("popup pair-request response:", JSON.stringify(response.result?.value))

  const suggested = await approveAs(
    { cdp, bridge, waitFor },
    { name: "rm", refused: [["RM", "a browser name is"]] },
  )
  log(`approved as rm through the local page, which suggested ${suggested}`)

  await waitFor(
    () => Promise.resolve(bridge.browsers[0]?.name === "rm" && bridge.browsers[0].connected),
    { label: "paired connection" },
  )
  log("bridge reports paired + connected")

  await waitFor(
    async () => {
      const dom = await readPopupDom()
      return (
        dom &&
        (dom.badge === "Connected" || dom.badge === "Running") &&
        dom.name === "rm" &&
        dom.primaryHidden &&
        !dom.secondaryHidden &&
        dom.secondaryText === "Disconnect" &&
        dom.codeHidden &&
        !dom.unpairHidden &&
        !dom.tabsHidden
      )
    },
    { label: "popup connected DOM state" },
  )
  log("popup connected DOM state ok")

  const status = await bridge.request("status")
  log("extension status:", JSON.stringify(status))

  const tab = await bridge.request("tabs.open", { url: "example.com" })
  log("opened tab:", JSON.stringify(tab))
  if (typeof tab.groupId !== "number") {
    throw new Error(`tab was not grouped (groupId=${tab.groupId})`)
  }

  await waitFor(
    async () => {
      const dom = await readPopupDom()
      return (
        dom &&
        Number(dom.tabsCount) >= 1 &&
        !dom.closeAllHidden &&
        dom.tabs.some((item) => item.host === "example.com")
      )
    },
    { label: "popup agent tab list DOM state" },
  )
  log("popup agent tab list DOM state ok")

  const snapshot = await bridge.request("page.snapshot", { tabId: tab.id })
  log(`snapshot: ${snapshot.elements.length} element(s)`)
  const link = snapshot.elements.find((element) => element.tag === "a")
  if (!link) {
    throw new Error("no link found on example.com")
  }

  const moved = await bridge.request("page.pointer", { tabId: tab.id, ref: link.ref })
  log("pointer:", JSON.stringify(moved))
  if (typeof moved.x !== "number" || typeof moved.y !== "number") {
    throw new Error("pointer returned no coordinates")
  }

  const page = await bridge.request("page.text", { tabId: tab.id })
  log(`page text: ${String(page.text).slice(0, 60).replaceAll("\n", " ")}…`)

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/trusted-types` })
  const ttSnap = await bridge.request("page.snapshot", { tabId: tab.id })
  const ttBtn = ttSnap.elements.find((element) => element.text.includes("Trusted click"))
  if (!ttBtn) {
    throw new Error("trusted-types button not found in snapshot")
  }
  await bridge.request("page.pointer", { tabId: tab.id, ref: ttBtn.ref, click: true })
  const ttText = await bridge.request("page.text", { tabId: tab.id })
  if (!String(ttText.text).includes("clicked-under-trusted-types")) {
    throw new Error(`trusted-types click did not fire: ${ttText.text}`)
  }
  log("trusted-types click ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/broken-overlay` })
  const boSnap = await bridge.request("page.snapshot", { tabId: tab.id })
  const boBtn = boSnap.elements.find((element) => element.text.includes("Overlay fail click"))
  if (!boBtn) {
    throw new Error("broken-overlay button not found in snapshot")
  }
  await bridge.request("page.pointer", { tabId: tab.id, ref: boBtn.ref, click: true })
  const boText = await bridge.request("page.text", { tabId: tab.id })
  if (!String(boText.text).includes("clicked-despite-overlay-error")) {
    throw new Error(`click failed when cursor overlay threw: ${boText.text}`)
  }
  log("broken-overlay click ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/spa` })
  const spaSnap = await bridge.request("page.snapshot", { tabId: tab.id })
  const spaBtn = spaSnap.elements.find((element) => element.text.includes("Ready Alpha,Beta"))
  if (!spaBtn) {
    throw new Error(`SPA did not settle before snapshot: ${JSON.stringify(spaSnap.elements)}`)
  }
  log("spa settle ok")

  const fastStart = Date.now()
  await bridge.request("page.pointer", {
    tabId: tab.id,
    ref: spaBtn.ref,
    click: true,
  })
  const fastElapsed = Date.now() - fastStart
  if (fastElapsed >= 250) {
    throw new Error(`pointer click too slow (${fastElapsed}ms)`)
  }
  const fastText = await bridge.request("page.text", { tabId: tab.id })
  if (!String(fastText.text).includes("Clicked fast")) {
    throw new Error(`fast click did not fire: ${fastText.text}`)
  }
  log(`fast click ok (${fastElapsed}ms)`)

  await bridge.request("page.navigate", {
    tabId: tab.id,
    url: `${fixtureUrl}/delayed`,
    waitFor: { selector: "#late-badge", text: "Appeared late", url: "*/delayed", timeoutMs: 3000 },
  })
  let waitFailed = false
  try {
    await bridge.request("page.snapshot", {
      tabId: tab.id,
      waitFor: { selector: "#never-exists", timeoutMs: 250 },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!message.includes("#never-exists")) {
      throw new Error(`unclear waitFor error: ${message}`)
    }
    waitFailed = true
  }
  if (!waitFailed) {
    throw new Error("waitFor should have timed out for #never-exists")
  }
  log("waitFor match + timeout ok")

  const navObs = await bridge.request("page.navigate", {
    tabId: tab.id,
    url: `${fixtureUrl}/observe-start`,
    observe: "snapshot",
  })
  const nextLink = navObs.observation?.elements?.find((element) => element.text.includes("Go Next"))
  if (!nextLink) {
    throw new Error(`navigate observe:snapshot failed: ${JSON.stringify(navObs)}`)
  }
  const clickObs = await bridge.request("page.pointer", {
    tabId: tab.id,
    ref: nextLink.ref,
    click: true,
    cursor: false,
    observe: "snapshot",
  })
  if (clickObs.urlChanged !== true || clickObs.hitTarget !== true) {
    throw new Error(`unexpected click feedback: ${JSON.stringify(clickObs)}`)
  }
  const arrived = clickObs.observation?.elements?.find((element) =>
    element.text.includes("Arrived Button"),
  )
  if (!arrived) {
    throw new Error(`pointer observe:snapshot failed: ${JSON.stringify(clickObs)}`)
  }
  log("navigate + pointer observe:snapshot & urlChanged ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/covered` })
  const coveredClick = await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#target-btn",
    click: true,
    cursor: false,
  })
  if (
    coveredClick.hitTarget !== false ||
    !String(coveredClick.hitElement ?? "").includes("blocker")
  ) {
    throw new Error(`expected mismatched click target: ${JSON.stringify(coveredClick)}`)
  }
  log(`covered click detection ok (${coveredClick.hitElement})`)

  const toolChannel = {
    mode: "owner",
    status: async () => ({
      mode: "owner",
      port: bridge.port,
      connected: bridge.connected,
      paired: bridge.paired,
      events: bridge.events,
    }),
    pair: async () => bridge.pair(),
    request: (method, params, timeoutMs) => bridge.request(method, params, timeoutMs),
    stop: async () => undefined,
  }
  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/secrets` })
  const secretSnap = await browser.snapshot({ channel: toolChannel }, tab.id)
  const snapJson = JSON.stringify(secretSnap)
  if (snapJson.includes("UltraSecretPass!99")) {
    throw new Error(`password input leaked into snapshot: ${snapJson}`)
  }
  if (snapJson.includes(TEST_OAUTH_SECRET)) {
    throw new Error(`OAuth secret leaked into snapshot: ${snapJson}`)
  }
  const secretText = await browser.text({ channel: toolChannel }, tab.id)
  if (
    JSON.stringify(secretText).includes(TEST_OAUTH_SECRET) ||
    !JSON.stringify(secretText).includes("GOCSPX-...[redacted]")
  ) {
    throw new Error(`OAuth secret was not redacted in browser.text: ${JSON.stringify(secretText)}`)
  }
  const secretFile = join(profile, "copied-secret.txt")
  const copyRes = await browser.copy(
    { channel: toolChannel },
    { tabId: tab.id, selector: "#client-secret", out: secretFile },
  )
  if (JSON.stringify(copyRes).includes(TEST_OAUTH_SECRET)) {
    throw new Error(`secret leaked into browser.copy output: ${JSON.stringify(copyRes)}`)
  }
  const copied = await readFile(secretFile, "utf8")
  const copiedMode = (await stat(secretFile)).mode & 0o777
  if (copied !== TEST_OAUTH_SECRET || copiedMode !== 0o600) {
    throw new Error(`copied secret mismatch: len=${copied.length} mode=${copiedMode.toString(8)}`)
  }
  log("secret redaction, password omission, and 0600 browser_copy ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/keys-upload` })
  const replaced = await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#client-name",
    click: true,
    cursor: false,
    replace: true,
    text: "Clean OAuth App",
  })
  if (replaced.value !== "Clean OAuth App") {
    throw new Error(`replace:true returned unexpected value: ${JSON.stringify(replaced)}`)
  }
  await bridge.request("page.key", { tabId: tab.id, key: "Enter" })
  await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#picker",
    click: true,
    cursor: false,
  })
  await bridge.request("page.key", { tabId: tab.id, key: "ArrowDown", repeat: 2 })
  await bridge.request("page.key", { tabId: tab.id, key: "Enter" })
  await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#dbl-btn",
    clickCount: 2,
    cursor: false,
  })
  const iconPath = fileURLToPath(new URL("../extension/icons/icon-16.png", import.meta.url))
  const uploadResult = await browser.upload(
    { channel: toolChannel },
    { tabId: tab.id, selector: "#icon-input", files: [iconPath] },
  )
  if (uploadResult.metadata.error) {
    throw new Error(`upload failed: ${JSON.stringify(uploadResult)}`)
  }
  const kuText = await bridge.request("page.text", { tabId: tab.id })
  const bodyText = String(kuText.text ?? "")
  for (const expected of [
    "submitted:Clean OAuth App",
    "picked:message.channels",
    "dbl-ok",
    "file:icon-16.png:",
  ]) {
    if (!bodyText.includes(expected)) {
      throw new Error(`keys/upload check missing "${expected}" in: ${bodyText}`)
    }
  }
  log("replace-text, Enter submit, ArrowDown+Enter typeahead, double-click, and PNG upload ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/rich-snapshot` })
  const richSnap = await bridge.request("page.snapshot", { tabId: tab.id })
  const findEl = (pred) => richSnap.elements.find(pred)
  const optEl = findEl(
    (e) => e.role === "option" && e.text === "app_mention" && e.selected === true,
  )
  const radioEl = findEl((e) => e.role === "radio" && e.text === "Internal" && e.checked === true)
  const switchEl = findEl(
    (e) => e.role === "switch" && e.text === "Dark Mode" && e.checked === false,
  )
  const fallbackEl = findEl((e) => e.text === "row-actions")
  const shadowEl = findEl((e) => e.text === "Shadow Click")
  const frameEl = findEl((e) => e.text === "Inside Iframe")
  if (!optEl || !radioEl || !switchEl || !fallbackEl || !shadowEl || !frameEl) {
    throw new Error(`rich snapshot missing expected controls: ${JSON.stringify(richSnap.elements)}`)
  }
  if (!optEl.rect || typeof optEl.rect.x !== "number") {
    throw new Error(`missing bounding box on snapshot entry: ${JSON.stringify(optEl)}`)
  }
  await bridge.request("page.pointer", {
    tabId: tab.id,
    ref: switchEl.ref,
    click: true,
    cursor: false,
  })
  await bridge.request("page.pointer", {
    tabId: tab.id,
    ref: shadowEl.ref,
    click: true,
    cursor: false,
  })
  await bridge.request("page.pointer", {
    tabId: tab.id,
    ref: frameEl.ref,
    click: true,
    cursor: false,
  })
  const richText = await bridge.request("page.text", { tabId: tab.id })
  for (const marker of ["toggle:true", "shadow-clicked", "iframe-clicked"]) {
    if (!String(richText.text).includes(marker)) {
      throw new Error(`rich snapshot click missing "${marker}" in: ${richText.text}`)
    }
  }
  const scopedSnap = await bridge.request("page.snapshot", {
    tabId: tab.id,
    scope: "#radio-box",
    filter: "external",
  })
  if (scopedSnap.elements.length !== 1 || scopedSnap.elements[0]?.text !== "External") {
    throw new Error(`scope/filter mismatch: ${JSON.stringify(scopedSnap)}`)
  }
  const limitedSnap = await bridge.request("page.snapshot", { tabId: tab.id, limit: 2 })
  if (limitedSnap.truncated !== true || limitedSnap.total <= 2) {
    throw new Error(`expected truncation metadata: ${JSON.stringify(limitedSnap)}`)
  }
  const annotatedShot = await bridge.request("page.screenshot", { tabId: tab.id, annotate: true })
  if (
    !annotatedShot.data ||
    annotatedShot.annotated !== true ||
    !annotatedShot.viewport?.width ||
    !Array.isArray(annotatedShot.elements)
  ) {
    throw new Error("annotated screenshot missing viewport or ref elements")
  }
  const diffSnap = await bridge.request("page.snapshot", { tabId: tab.id, diff: true })
  if (diffSnap.diff !== true) {
    throw new Error(`snapshot diff failed: ${JSON.stringify(diffSnap)}`)
  }
  const axSnap = await bridge.request("page.snapshot", { tabId: tab.id, ax: true })
  if (!Array.isArray(axSnap.axLines) || axSnap.axLines.length === 0) {
    throw new Error(`snapshot ax failed: ${JSON.stringify(axSnap)}`)
  }
  const evalOut = await bridge.request("page.eval", {
    tabId: tab.id,
    expression: "({ title: document.title, count: document.querySelectorAll('button').length })",
  })
  if (!String(evalOut.value).includes("Rich Snapshot")) {
    throw new Error(`page.eval failed: ${JSON.stringify(evalOut)}`)
  }
  const vpOut = await bridge.request("page.viewport", {
    tabId: tab.id,
    width: 1024,
    height: 768,
    dpr: 2,
    colorScheme: "dark",
  })
  if (vpOut.width !== 1024 || vpOut.height !== 768 || vpOut.dpr !== 2) {
    throw new Error(`page.viewport failed: ${JSON.stringify(vpOut)}`)
  }
  const darkEval = await bridge.request("page.eval", {
    tabId: tab.id,
    expression: "window.matchMedia('(prefers-color-scheme: dark)').matches",
  })
  if (darkEval.value !== "true") {
    throw new Error(`colorScheme dark emulation failed: ${JSON.stringify(darkEval)}`)
  }
  await bridge.request("page.viewport", { tabId: tab.id, reset: true })
  log(
    "rich snapshot (roles, state, shadow DOM, iframe, scope/filter, diff, ax, eval, viewport, annotated shot) ok",
  )

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/batch-demo` })
  const eventsToAdd = [
    "app_mention",
    "message.channels",
    "message.im",
    "reaction_added",
    "channel_created",
  ]
  const batchSteps = eventsToAdd.flatMap((name) => [
    { kind: "type", selector: "#event-input", value: name, replace: true },
    { kind: "waitFor", text: name, timeoutMs: 2000 },
    { kind: "click", text: name },
  ])
  const batchRes = await bridge.request("page.batch", {
    tabId: tab.id,
    steps: batchSteps,
    observe: "text",
  })
  if (
    !batchRes.ok ||
    batchRes.completed !== batchSteps.length ||
    !String(batchRes.observation?.text ?? "").includes(`events:${eventsToAdd.join(",")}`)
  ) {
    throw new Error(`5-event batch failed: ${JSON.stringify(batchRes)}`)
  }
  const fillRes = await bridge.request("page.fill", {
    tabId: tab.id,
    fields: [
      { target: "App Name", value: "Tabsmith Prod" },
      { target: "#support-email", value: "ops@example.com" },
    ],
    submit: "Save Consent",
    observe: "text",
  })
  if (
    !fillRes.ok ||
    !String(fillRes.observation?.text ?? "").includes("saved:Tabsmith Prod|ops@example.com")
  ) {
    throw new Error(`form fill failed: ${JSON.stringify(fillRes)}`)
  }
  const failBatch = await bridge.request("page.batch", {
    tabId: tab.id,
    steps: [
      { kind: "key", key: "Tab" },
      { kind: "click", selector: "#does-not-exist" },
      { kind: "key", key: "Enter" },
    ],
  })
  if (
    failBatch.ok !== false ||
    failBatch.failedIndex !== 1 ||
    !failBatch.observation ||
    failBatch.observation.kind !== "snapshot"
  ) {
    throw new Error(`expected failed batch with index 1 and snapshot: ${JSON.stringify(failBatch)}`)
  }
  log("browser_batch (5 events + failure snapshot) and browser_fill ok")

  const [tabA, tabB] = await Promise.all([
    bridge.request("tabs.open", { url: `${fixtureUrl}/parallel?id=A`, sessionId: "session-a" }),
    bridge.request("tabs.open", { url: `${fixtureUrl}/parallel?id=B`, sessionId: "session-b" }),
  ])
  await Promise.all([
    bridge.request("page.pointer", {
      sessionId: "session-a",
      selector: "#act",
      click: true,
      cursor: false,
    }),
    bridge.request("page.pointer", {
      sessionId: "session-b",
      selector: "#act",
      click: true,
      cursor: false,
    }),
  ])
  const readTabA = () => bridge.request("page.text", { tabId: tabA.id, sessionId: "session-a" })
  const readTabB = () => bridge.request("page.text", { tabId: tabB.id, sessionId: "session-b" })
  const [{ text: textA }, { text: textB }] = await Promise.all([readTabA(), readTabB()])
  if (!textA.includes("acted:A:focused=true") || !textB.includes("acted:B:focused=true")) {
    throw new Error(`parallel session isolation or focus emulation failed: A=${textA} B=${textB}`)
  }

  const tabARefusal = `tab ${tabA.id} belongs to another session`
  const expectRefusedToSessionB = async (method, params = {}) => {
    const outcome = await bridge
      .request(method, { ...params, tabId: tabA.id, sessionId: "session-b" })
      .then(JSON.stringify, String)
    if (!outcome.includes(tabARefusal)) {
      throw new Error(`${method} from session-b on session-a's tab was not refused: ${outcome}`)
    }
  }
  const beforeForeign = await readTabA()
  await expectRefusedToSessionB("page.snapshot")
  await expectRefusedToSessionB("page.pointer", { selector: "#copy-clip", click: true })
  await expectRefusedToSessionB("page.navigate", { url: `${fixtureUrl}/parallel?id=FOREIGN` })
  await expectRefusedToSessionB("tabs.activate")
  await expectRefusedToSessionB("tabs.group")
  await expectRefusedToSessionB("tabs.close")
  const afterForeign = await readTabA()
  if (afterForeign.text !== beforeForeign.text || afterForeign.url !== beforeForeign.url) {
    throw new Error(`session-b changed session-a's tab: ${JSON.stringify(afterForeign)}`)
  }
  const mixedRead = await bridge.request("page.text", {
    tabIds: [tabA.id, tabB.id],
    sessionId: "session-b",
  })
  const [foreignRead, ownRead] = mixedRead.results ?? []
  if (
    foreignRead?.ok !== false ||
    !String(foreignRead.error).includes(tabARefusal) ||
    ownRead?.ok !== true ||
    !String(ownRead.text).includes("TAB:B")
  ) {
    throw new Error(`mixed multi-tab read mismatch: ${JSON.stringify(mixedRead)}`)
  }
  const listedForB = await bridge.request("tabs.list", { sessionId: "session-b" })
  const listedForAll = await bridge.request("tabs.list")
  if (
    listedForB.some((item) => item.id === tabA.id) ||
    !listedForB.some((item) => item.id === tabB.id) ||
    listedForAll.find((item) => item.id === tabA.id)?.active !== false
  ) {
    throw new Error(`tabs.list ownership mismatch: ${JSON.stringify({ listedForB, listedForAll })}`)
  }
  log("another session is refused on a session's tab, in multi-tab reads, and in tabs.list ok")

  const ownerA = { name: "A", tabId: tabA.id, sessionId: "session-a" }
  const ownerB = { name: "B", tabId: tabB.id, sessionId: "session-b" }
  for (const [owner, other] of [
    [ownerA, ownerB],
    [ownerB, ownerA],
  ]) {
    await bridge.request("tabs.activate", { tabId: other.tabId, sessionId: other.sessionId })
    const opening = await bridge.request("page.pointer", {
      tabId: owner.tabId,
      sessionId: owner.sessionId,
      selector: "#open-child",
      click: true,
      cursor: false,
    })
    const [childId] = opening.openedTabIds ?? []
    const readChild = (sessionId) => bridge.request("page.text", { tabId: childId, sessionId })
    const ownerRead = await readChild(owner.sessionId).then((res) => String(res.text), String)
    const otherRead = await readChild(other.sessionId).then(JSON.stringify, String)
    if (
      !ownerRead.includes(`TAB:${owner.name}-CHILD`) ||
      !otherRead.includes(`tab ${childId} belongs to another session`)
    ) {
      throw new Error(
        `child of a background tab has the wrong owner: ${JSON.stringify({ opening, ownerRead, otherRead })}`,
      )
    }
    await bridge.request("tabs.close", { tabId: childId, sessionId: owner.sessionId })
  }
  log("a tab opened from a background session tab belongs to that session ok")

  await bridge.request("page.pointer", {
    tabId: tabA.id,
    sessionId: "session-a",
    selector: "#copy-clip",
    click: true,
    clipboard: true,
    cursor: false,
  })
  const clipA = await readTabA()
  if (!String(clipA.text).includes("clip-ok:A")) {
    throw new Error(`background clipboard click failed: ${clipA.text}`)
  }

  const multiOpen = await bridge.request("tabs.open", {
    urls: [`${fixtureUrl}/parallel?id=M1`, `${fixtureUrl}/parallel?id=M2`],
    sessionId: "session-multi",
  })
  if (!Array.isArray(multiOpen.tabs) || multiOpen.tabs.length !== 2) {
    throw new Error(`multi-url open failed: ${JSON.stringify(multiOpen)}`)
  }
  let ambiguousFailed = false
  try {
    await bridge.request("page.text", { sessionId: "session-multi" })
  } catch (error) {
    if (String(error).includes("multiple tabs")) {
      ambiguousFailed = true
    }
  }
  if (!ambiguousFailed) {
    throw new Error("expected multi-tab session without tabId to require tabId")
  }

  await bridge.request("status", { idleDetachMs: 250 })
  await readTabA()
  await new Promise((resolve) => setTimeout(resolve, 450))
  const afterIdle = await bridge.request("status")
  if ((afterIdle.attached ?? []).length !== 0) {
    throw new Error(
      `expected idle debugger detach, still attached: ${JSON.stringify(afterIdle.attached)}`,
    )
  }
  await bridge.request("status", { idleDetachMs: 60_000 })
  log("parallel sessions, multi-tab reads, clipboard lock, and idle debugger detach ok")

  const singleGroupCheck = new Set(multiOpen.tabs.map((item) => item.groupId))
  if (singleGroupCheck.size !== 1 || typeof multiOpen.tabs[0]?.groupId !== "number") {
    throw new Error(
      `parallel tabs.open created duplicate groups: ${JSON.stringify(multiOpen.tabs)}`,
    )
  }
  const keepTab = await bridge.request("tabs.open", {
    url: `${fixtureUrl}/parallel?id=KEEP`,
    sessionId: "session-close-test",
    keepOpen: true,
  })
  const ephTab = await bridge.request("tabs.open", {
    url: `${fixtureUrl}/parallel?id=EPH`,
    sessionId: "session-close-test",
  })
  if (ephTab.active !== false) {
    throw new Error(
      `expected browser_open to open background tab by default: ${JSON.stringify(ephTab)}`,
    )
  }
  const sessionClosed = await bridge.request("session.close", { sessionId: "session-close-test" })
  if (!sessionClosed.closed?.includes(ephTab.id) || sessionClosed.closed?.includes(keepTab.id)) {
    throw new Error(`session.close did not respect keepOpen: ${JSON.stringify(sessionClosed)}`)
  }
  const explicitClosed = await bridge.request("tabs.close", {
    tabIds: [keepTab.id, ...multiOpen.tabs.map((item) => item.id)],
    sessionId: "session-multi",
  })
  if ((explicitClosed.closed ?? []).length !== 3) {
    throw new Error(`tabs.close did not close expected tabs: ${JSON.stringify(explicitClosed)}`)
  }
  log("background open, single group lock, keepOpen, session.close, and tabs.close ok")

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/dialog` })
  const confirmClick = await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#btn-confirm",
    click: true,
    cursor: false,
  })
  if (confirmClick.dialog?.pending !== true || confirmClick.dialog?.type !== "confirm") {
    throw new Error(`expected pending confirm dialog: ${JSON.stringify(confirmClick)}`)
  }
  let blockedReadFailed = false
  try {
    await bridge.request("page.text", { tabId: tab.id })
  } catch (error) {
    if (String(error).includes("tabsmith dialog")) {
      blockedReadFailed = true
    }
  }
  if (!blockedReadFailed) {
    throw new Error("expected page.text to fail fast while JS dialog is open")
  }
  const acceptedConfirm = await bridge.request("page.dialog", {
    tabId: tab.id,
    action: "accept",
    observe: "text",
  })
  if (!String(acceptedConfirm.observation?.text ?? "").includes("confirm:accepted")) {
    throw new Error(`page.dialog accept failed: ${JSON.stringify(acceptedConfirm)}`)
  }
  const promptClick = await bridge.request("page.pointer", {
    tabId: tab.id,
    selector: "#btn-prompt",
    click: true,
    cursor: false,
    dialog: "accept",
    dialogPrompt: "Tabsmith",
    observe: "text",
  })
  if (
    promptClick.dialog?.handled !== true ||
    !String(promptClick.observation?.text ?? "").includes("prompt:Tabsmith")
  ) {
    throw new Error(`inline prompt dialog failed: ${JSON.stringify(promptClick)}`)
  }
  log("native JS dialogs (non-hanging pending confirm, fail-fast read, inline prompt) ok")

  await bridge.request("page.console", { tabId: tab.id, clear: true })
  await bridge.request("page.network", { tabId: tab.id, clear: true })
  await bridge.request("page.navigate", {
    tabId: tab.id,
    url: `${fixtureUrl}/telemetry`,
    waitFor: { text: "telemetry-done", timeoutMs: 3000 },
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const consoleErrors = await bridge.request("page.console", {
    tabId: tab.id,
    level: "error",
    clear: true,
  })
  const errTexts = (consoleErrors.entries ?? []).map((entry) => entry.text).join("\n")
  if (!errTexts.includes("telemetry-boom") || !errTexts.includes("uncaught-telemetry-err")) {
    throw new Error(`console telemetry missed errors: ${JSON.stringify(consoleErrors)}`)
  }
  const afterClearConsole = await bridge.request("page.console", { tabId: tab.id })
  if ((afterClearConsole.entries ?? []).length !== 0) {
    throw new Error(`console clear did not empty buffer: ${JSON.stringify(afterClearConsole)}`)
  }
  const failedNet = await bridge.request("page.network", {
    tabId: tab.id,
    failedOnly: true,
    type: "Fetch",
  })
  const failedUrls = (failedNet.entries ?? []).map((entry) => `${entry.status}:${entry.url}`)
  if (!failedUrls.some((item) => item.startsWith("500:") && item.includes("/api/fail-500"))) {
    throw new Error(`network telemetry missed 500 fetch: ${JSON.stringify(failedNet)}`)
  }
  if (failedUrls.some((item) => item.includes("/api/ok-200"))) {
    throw new Error(`failedOnly included 200 fetch: ${JSON.stringify(failedNet)}`)
  }
  const failEntry = (failedNet.entries ?? []).find((entry) => entry.url?.includes("/api/fail-500"))
  const failBody = await bridge.request("page.networkBody", {
    tabId: tab.id,
    requestId: failEntry?.requestId,
  })
  if (!String(failBody.body ?? "").includes("boom")) {
    throw new Error(`networkBody failed: ${JSON.stringify(failBody)}`)
  }
  log(
    "console and network telemetry (errors, uncaught exception, failedOnly filter, response body, clear) ok",
  )

  await checkCursor({
    cdp,
    popupSession: sessionId,
    extensionId: EXTENSION_ID,
    request: (method, params) => bridge.request(method, params),
    waitFor,
    log,
  })

  await bridge.request("page.navigate", { tabId: tab.id, url: `${fixtureUrl}/controls` })
  const selectFill = await bridge.request("page.fill", {
    tabId: tab.id,
    fields: [{ target: "#country", value: "Germany" }],
    observe: "text",
  })
  if (!selectFill.ok || !String(selectFill.observation?.text ?? "").includes("selected:de")) {
    throw new Error(`native <select> fill failed: ${JSON.stringify(selectFill)}`)
  }
  const boxScroll = await bridge.request("page.scroll", {
    tabId: tab.id,
    selector: "#scroll-box",
    direction: "down",
    amount: 200,
  })
  if (boxScroll.scrollY < 100 || boxScroll.container !== "div#scroll-box") {
    throw new Error(`container scroll failed: ${JSON.stringify(boxScroll)}`)
  }
  const winScroll = await bridge.request("page.scroll", {
    tabId: tab.id,
    selector: "#far-footer",
    intoView: true,
  })
  if (winScroll.scrollY < 500) {
    throw new Error(`scroll intoView failed: ${JSON.stringify(winScroll)}`)
  }
  const scopedText = await bridge.request("page.text", {
    tabId: tab.id,
    selector: "#scoped-card",
  })
  if (
    !String(scopedText.text ?? "").includes("Alpha-Beta-Gamma") ||
    String(scopedText.text ?? "").includes("Unrelated Body Noise")
  ) {
    throw new Error(`scoped text mismatch: ${JSON.stringify(scopedText)}`)
  }
  const wentBack = await bridge.request("page.navigate", { tabId: tab.id, action: "back" })
  if (!String(wentBack.url ?? "").includes("/telemetry")) {
    throw new Error(`navigate back failed: ${JSON.stringify(wentBack)}`)
  }
  const wentForward = await bridge.request("page.navigate", { tabId: tab.id, action: "forward" })
  if (!String(wentForward.url ?? "").includes("/controls")) {
    throw new Error(`navigate forward failed: ${JSON.stringify(wentForward)}`)
  }
  const reloaded = await bridge.request("page.navigate", { tabId: tab.id, action: "reload" })
  if (!reloaded.loaded || !String(reloaded.url ?? "").includes("/controls")) {
    throw new Error(`navigate reload failed: ${JSON.stringify(reloaded)}`)
  }
  log("scroll (container + intoView), native <select>, scoped text, and back/forward/reload ok")

  if (pairedBrowsers?.length !== 1) {
    throw new Error(`expected one paired browser, got ${pairedBrowsers?.length ?? 0}`)
  }
  await bridge.stop()
  bridge = createBridge({
    port: PORT,
    extensionOrigin: `chrome-extension://${EXTENSION_ID}`,
    browsers: pairedBrowsers,
    log: (message) => log("bridge-restarted:", message),
  })
  await bridge.start()
  const recoveredText = await readTabA()
  if (!String(recoveredText.text ?? "").includes("TAB:A")) {
    throw new Error(`read after service restart failed: ${JSON.stringify(recoveredText)}`)
  }
  const recoveredVersion = bridge.extension?.versionName ?? bridge.extension?.version
  if (!recoveredVersion) {
    throw new Error("reconnected extension did not report versionName")
  }
  log(`service restart recovery without re-pairing ok (version ${recoveredVersion})`)

  const defaultIdleDetachMs = 60_000
  await bridge.request("status", { idleDetachMs: defaultIdleDetachMs + 1 })
  await cdp.send("ServiceWorker.enable", {}, sessionId)
  await cdp.send("ServiceWorker.stopAllWorkers", {}, sessionId)
  await waitFor(async () => (await bridge.request("status")).idleDetachMs === defaultIdleDetachMs, {
    label: "fresh service worker after stopAllWorkers",
  })
  await expectRefusedToSessionB("page.text")
  const textAfterStop = await readTabA()
  if (!String(textAfterStop.text).includes("TAB:A")) {
    throw new Error(`owner read after worker stop failed: ${JSON.stringify(textAfterStop)}`)
  }
  log("tab ownership after a service worker stop ok")

  await cdp.send(
    "Runtime.evaluate",
    { expression: `document.getElementById("secondary-action")?.click()`, returnByValue: true },
    sessionId,
  )
  await waitFor(
    async () => {
      const dom = await readPopupDom()
      return (
        dom &&
        dom.badge === "Paused" &&
        !dom.primaryHidden &&
        dom.primaryText === "Reconnect" &&
        dom.codeHidden &&
        !dom.unpairHidden
      )
    },
    { label: "popup paused DOM state after Disconnect" },
  )
  await cdp.send(
    "Runtime.evaluate",
    { expression: `document.getElementById("primary-action")?.click()`, returnByValue: true },
    sessionId,
  )
  await waitFor(
    async () => {
      const dom = await readPopupDom()
      return (
        bridge.connected &&
        dom &&
        (dom.badge === "Connected" || dom.badge === "Running") &&
        dom.primaryHidden &&
        !dom.secondaryHidden &&
        dom.secondaryText === "Disconnect"
      )
    },
    { label: "popup reconnected DOM state after Reconnect" },
  )
  log("popup Disconnect -> Paused -> Reconnect DOM transitions ok")

  const popupOutcome = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(async () => [
        await chrome.runtime.sendMessage({ type: "focus-tab", tabId: ${tabA.id} }),
        await chrome.runtime.sendMessage({ type: "close-tab", tabId: ${tabA.id} }),
      ])()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  )
  const [focused, closedByPopup] = popupOutcome.result?.value ?? []
  const forceClosed = await bridge.request("tabs.close", { all: true, force: true })
  if (
    focused?.ok !== true ||
    closedByPopup?.closed !== 1 ||
    !forceClosed.closed?.includes(tabB.id)
  ) {
    throw new Error(
      `person controls missed a session tab: ${JSON.stringify({ focused, closedByPopup, forceClosed })}`,
    )
  }
  log("popup focus and close, and close --all --force, reach session tabs ok")

  await checkNamingAndUnpair({
    cdp,
    bridge,
    origin: `chrome-extension://${EXTENSION_ID}`,
    popupSession: sessionId,
    readPopupDom,
    waitFor,
  })
  log("name and install id after a restart, unpair beside another browser and without a daemon ok")

  console.log("\nE2E OK")
} finally {
  cdp?.close()
  chrome.kill("SIGKILL")
  chrome.stderr?.destroy()
  chrome.unref()
  await fixtureServer.stop(true)
  await bridge.stop()
  await rm(profile, { recursive: true, force: true })
}
