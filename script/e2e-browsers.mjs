import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CHROME, evaluate, launchBrowser, openPopup, setBridgePort, waitFor } from "./e2e-lib.mjs"
import { openApprovalPage } from "./e2e-naming.mjs"

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const FIRST_TAB_ID = "1000000"
const ROUNDS = 3
const MAX_EXTRA_TABS = 40

const listed = (process.env.E2E_BROWSERS ?? CHROME).split(",").filter(Boolean)
const binaries = listed.length === 1 ? [listed[0], listed[0]] : listed

const log = (...args) => console.log("[e2e:browsers]", ...args)

const expect = (ok, label, detail) => {
  if (!ok) {
    throw new Error(`${label}: ${JSON.stringify(detail)}`)
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const dir = await mkdtemp(join(tmpdir(), "tabsmith-e2e-browsers-"))
const meetings = new Map()

const meet = (round, agent) =>
  new Promise((resolve) => {
    const waiting = [...(meetings.get(round) ?? []), { agent, resolve }]
    meetings.set(round, waiting)
    if (waiting.length === binaries.length) {
      const all = waiting.map((entry) => entry.agent).sort()
      for (const entry of waiting) {
        entry.resolve(new Response(all.join("+")))
      }
    }
  })

const fixtures = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 30,
  fetch(req) {
    const url = new URL(req.url)
    const owner = /owner=([a-z0-9-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "nobody"
    if (url.pathname === "/meet") {
      return meet(url.searchParams.get("round"), url.searchParams.get("agent"))
    }
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>Page of ${owner}</title></head><body>
        <h1>secret-of-${owner}</h1>
        <input id="note"><button id="save">Save</button><p id="out">idle</p>
        <script>
          document.getElementById("save").addEventListener("click", () => {
            const note = document.getElementById("note").value
            document.getElementById("out").textContent = "saved " + note + " in ${owner}"
          })
        </script>
      </body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  },
})
const pageUrl = `http://127.0.0.1:${fixtures.port}/`

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const { port } = probe
  probe.stop(true)
  return port
}
const port = Number(process.env.E2E_PORT ?? freePort())
const env = { ...process.env, TABSMITH_PORT: String(port), TABSMITH_DATA_DIR: join(dir, "data") }
for (const name of ["TABSMITH_BROWSER", "TABSMITH_SESSION"]) {
  delete env[name]
}

const cli = async (...args) => {
  const proc = Bun.spawn(["bun", CLI, ...args], { env, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out: out.trim(), all: `${out}${err}`.trim() }
}

const cliOk = async (...args) => {
  const res = await cli(...args)
  expect(res.code === 0, `tabsmith ${args.join(" ")} failed`, res)
  return res.out
}

const status = async () => JSON.parse(await cliOk("browsers", "--json")).browsers

const namesOf = (browsers) => browsers.map(({ name }) => name).sort()

const connectedNames = async () => namesOf((await status()).filter(({ connected }) => connected))

let daemon
process.once("exit", () => daemon?.kill("SIGKILL"))
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => process.exit(1))
}

const startDaemon = async () => {
  daemon = spawn("bun", [CLI, "daemon"], { env, stdio: "ignore" })
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/`)).status === 404, {
    label: "daemon",
  })
}
const stopDaemon = async () => {
  const gone = new Promise((resolve) => daemon.once("exit", resolve))
  daemon.kill("SIGTERM")
  await gone
}

const started = []
const startBrowser = async (binary, idx) => {
  const name = `agent-${idx + 1}`
  const profile = await mkdtemp(join(dir, "profile-"))
  await writeFile(
    join(profile, "Local State"),
    JSON.stringify({ session_id_generator_last_value: FIRST_TAB_ID }),
  )
  const launched = await launchBrowser({ binary, profile, log: () => undefined })
  started.push(launched)
  const { cdp, product } = launched
  await cdp.send("Storage.setCookies", { cookies: [{ name: "owner", value: name, url: pageUrl }] })
  const popup = await openPopup(cdp)
  await setBridgePort(cdp, popup, port)
  log(`${name} is ${basename(binary)} (${product})`)
  const inPopup = (expression) => evaluate(cdp, popup, expression)
  const tabs = () =>
    inPopup(
      `chrome.tabs.query({}).then((all) => all.map(({ id, url, title }) => ({ id, url, title })))`,
    )
  const pageText = async (tabId) => {
    const { targetInfos } = await cdp.send("Target.getTargets")
    const { url } = await inPopup(`chrome.tabs.get(${tabId})`)
    const { targetId } = targetInfos.find((info) => info.type === "page" && info.url === url)
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
    const text = await evaluate(cdp, sessionId, "document.title + document.body.innerText")
    const cursors = await evaluate(
      cdp,
      sessionId,
      `document.querySelectorAll("tabsmith-cursor").length`,
    )
    await cdp.send("Target.detachFromTarget", { sessionId })
    return { text, cursors }
  }
  return { name, session: `session-${name}`, product, cdp, inPopup, tabs, pageText }
}

const pair = async ({ name, cdp, inPopup }) => {
  await inPopup(`chrome.runtime.sendMessage({ type: "pair-request" })`)
  const page = await openApprovalPage({ cdp, waitFor })
  const suggested = (await page.read()).name
  const shown = await page.allow(name)
  expect(shown.text.includes(`connected as ${name}.`), `approving ${name} failed`, shown)
  return suggested
}

const as = ({ name, session }) => ["--browser", name, "--session", session]

const workTogether = (agents) =>
  Promise.all(
    agents.map(async (agent) => {
      const url = `${pageUrl}?agent=${agent.name}`
      const tab = await cliOk("open", url, "--id", ...as(agent))
      const on = ["--tab", tab, ...as(agent)]
      await cliOk("activate", ...on)
      for (let round = 0; round < ROUNDS; round += 1) {
        const everyone = await cliOk(
          "eval",
          `fetch("/meet?round=${round}&agent=${agent.name}").then((res) => res.text())`,
          ...on,
        )
        expect(
          agents.every(({ name }) => everyone.includes(name)),
          "the agents did not overlap",
          everyone,
        )
        const note = `note-${round}-${agent.name}`
        await cliOk("pointer", "--selector", "#note", "--click", "--text", note, "--replace", ...on)
        const saved = `saved ${note} in ${agent.name}`
        await cliOk("pointer", "--selector", "#save", "--click", "--wait-text", saved, ...on)
      }
      const text = await cliOk("text", ...on)
      expect(
        text.includes(`secret-of-${agent.name}`) && text.includes(`in ${agent.name}`),
        `${agent.name} read the wrong page`,
        text,
      )
      const { cursors } = await agent.pageText(tab)
      expect(cursors === 1, `no agent pointer in ${agent.product}`, cursors)
      return Number(tab)
    }),
  )

const findSharedId = async ([first, second]) => {
  const ids = await Promise.all([first, second].map(async ({ tabs }) => (await tabs()).at(-1).id))
  const [behind, target] = ids[0] < ids[1] ? [first, ids[1]] : [second, ids[0]]
  for (let i = 0; i < MAX_EXTRA_TABS && ids[0] !== ids[1]; i += 1) {
    const id = Number(await cliOk("open", pageUrl, "--id", ...as(behind)))
    if (id >= target) {
      expect(id === target, "the two browsers skipped a common tab id", { id, target })
      break
    }
  }
  return String(target)
}

const TAB_COMMANDS = [
  ["text"],
  ["snapshot"],
  ["eval", "document.title = 'touched'"],
  ["pointer", "--selector", "#save", "--click"],
  ["navigate", "about:blank"],
  ["close"],
]

const checkSeparation = async (agents, tabs) => {
  const [first, second] = agents
  const id = await findSharedId(agents)
  for (const agent of [first, second]) {
    const text = await cliOk("text", "--tab", id, ...as(agent))
    expect(text.includes(`secret-of-${agent.name}`), "a shared tab id read the wrong page", text)
  }
  const before = await first.pageText(tabs[0])
  const intruder = ["--browser", first.name, "--session", second.session]
  for (const command of TAB_COMMANDS) {
    const res = await cli(...command, "--tab", String(tabs[0]), ...intruder)
    expect(
      res.code === 1 && res.all.includes("belongs to another session"),
      `${command[0]} reached another agent's tab`,
      res,
    )
  }
  await cli("close", "--all", "--force", ...intruder)
  expect(
    (await first.tabs()).some((tab) => tab.id === tabs[0]),
    "closing every tab closed another agent's tab",
    tabs[0],
  )
  const seen = await cliOk("tabs", ...intruder)
  expect(!seen.includes(`Page of ${first.name}`), "another agent's tabs were listed", seen)
  const after = await first.pageText(tabs[0])
  expect(before.text === after.text, "another agent's tab changed", { before, after })

  const kept = (await first.tabs()).map((tab) => tab.id)
  await cliOk("close", "--tab", id, ...as(second))
  expect(
    same(
      (await first.tabs()).map((tab) => tab.id),
      kept,
    ) && !(await second.tabs()).some((tab) => String(tab.id) === id),
    "closing a shared tab id closed the wrong tab",
    { id, kept },
  )
}

const checkNoName = async (agents, tab) => {
  const look = () => Promise.all(agents.map((agent) => agent.tabs()))
  const before = await look()
  for (const command of [
    ["tabs"],
    ["open", pageUrl],
    ["text"],
    ["text", "--tab", String(tab)],
    ["close", "--tab", String(tab)],
    ["close", "--all", "--force"],
  ]) {
    const res = await cli(...command)
    expect(
      res.code === 1 && agents.every(({ name }) => res.all.includes(name)),
      `${command.join(" ")} without a name did not stop`,
      res,
    )
  }
  expect(same(await look(), before), "a call without a name changed a browser", before)
}

const checkRemoval = async (agents, tabs) => {
  const [first, ...others] = agents
  const removed = others.at(-1)
  await cliOk("browsers", "remove", removed.name)
  await waitFor(async () => !(await removed.inPopup("chrome.storage.local.get(null)")).token, {
    label: "the removed browser to forget its token",
  })
  const left = agents.filter((agent) => agent !== removed).map(({ name }) => name)
  for (const names of [namesOf(await status()), await connectedNames()]) {
    expect(same(names, left), "removing one browser left the wrong ones", { names, left })
  }
  await cliOk("text", "--tab", String(tabs[0]), ...as(first))
}

const checkOneConnected = async ([first, ...others]) => {
  const tellOthers = (type) =>
    Promise.all(
      others.map(({ inPopup }) => inPopup(`chrome.runtime.sendMessage({ type: "${type}" })`)),
    )
  const tab = await cliOk("open", pageUrl, "--id", ...as(first))
  await tellOthers("disconnect")
  await waitFor(async () => same(await connectedNames(), [first.name]), { label: "one connected" })
  const refused = await cli("text", "--tab", tab)
  expect(
    refused.code === 1 && refused.all.includes("--browser"),
    "a tab id without a name was accepted",
    refused,
  )
  await cliOk("text", "--tab", tab, ...as(first))
  const before = (await first.tabs()).length
  await cliOk("open", pageUrl)
  expect((await first.tabs()).length === before + 1, "the connected browser was not used", before)
  await tellOthers("reconnect")
}

try {
  await startDaemon()
  const agents = await Promise.all(binaries.map(startBrowser))
  const names = agents.map(({ name }) => name)
  for (const agent of agents) {
    log(`${agent.name} paired through its approval page, which suggested ${await pair(agent)}`)
  }
  const allConnected = () =>
    waitFor(async () => same(await connectedNames(), names), {
      label: "every browser connected",
      timeoutMs: 45_000,
    })
  await allConnected()
  const tokens = await Promise.all(
    agents.map(async ({ inPopup }) => (await inPopup("chrome.storage.local.get(null)")).token),
  )
  const shown = `${await cliOk("browsers", "--json")}${await cliOk("status", "--json")}`
  expect(new Set(tokens).size === agents.length, "two browsers share a token", names)
  expect(!tokens.some((token) => shown.includes(token)), "a token was printed", names)
  log("every browser is connected under its own name and token")

  const tabs = await workTogether(agents)
  log(`${agents.length} agents worked at the same time, each in its own browser`)
  await checkNoName(agents, tabs[0])
  log("calls without a name stopped, listed the names and changed nothing")
  await checkSeparation(agents, tabs)
  log("no agent could list, read, change or close another agent's tab, even with the same tab id")
  await checkOneConnected(agents.toReversed())
  await allConnected()
  log("with one connected, a tab id still needs a name and other calls use that browser")

  await stopDaemon()
  await startDaemon()
  await allConnected()
  await cliOk("text", "--tab", String(tabs[0]), ...as(agents[0]))
  log("every browser came back after a daemon restart without pairing again")
  await checkRemoval(agents, tabs)
  log("unpairing one browser left the others working")
  console.log("\nE2E BROWSERS OK")
} finally {
  await Promise.all(started.map((browser) => browser.close()))
  daemon?.kill("SIGKILL")
  await fixtures.stop(true)
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
