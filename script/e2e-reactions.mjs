const SLOW_MS = 400
const PAINT =
  "<style>i{position:fixed;animation:a 1s infinite}@keyframes a{to{left:9px}}</style><i>.</i>"

const page = (title, body) =>
  new Response(`<!doctype html><title>${title}</title>${PAINT}${body}`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  })

const button = (script) =>
  `<button id="go">Go</button><script>document.getElementById("go").onclick = () => { ${script} }</script>`

const STARTS = {
  link: `<a id="go" href="/slow">Go</a>`,
  timer: button(`setTimeout(() => { location.href = "/slow" })`),
  form: `<form action="/slow"><button id="go">Go</button></form>`,
  opener: button(`window.open("/done")`),
  nothing: `<a id="go" href="/no-content">Go</a>`,
  download: `<a id="go" href="/file">Go</a>`,
  endless: `<a id="go" href="/stuck">Go</a>`,
  late: button(`setTimeout(() => { document.body.append("Saved") }, 80)`),
}

const startPages = () => {
  const held = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch: async (req) => {
      const name = new URL(req.url).pathname.slice(1)
      if (name in STARTS) {
        return page(name, STARTS[name])
      }
      if (name === "slow") {
        await Bun.sleep(SLOW_MS)
        return page("Arrived", "Arrived")
      }
      if (name === "stuck") {
        return page("Stuck", `<p>Partly here</p><img src="/never">`)
      }
      if (name === "never") {
        return new Promise((resolve) => held.push(resolve))
      }
      if (name === "no-content") {
        return new Response(null, { status: 204 })
      }
      if (name === "file") {
        return new Response("x", {
          headers: { "content-disposition": "attachment; filename=x.txt" },
        })
      }
      return page("Done", "Done")
    },
  })
  const stop = async () => {
    for (const release of held) {
      release(new Response(null, { status: 404 }))
    }
    await server.stop(true)
  }
  return { base: `http://127.0.0.1:${server.port}`, stop }
}

export async function checkReactions({ request, log }) {
  const { base, stop } = startPages()
  const click = async (name, params = {}) => {
    const { id: tabId } = await request("tabs.open", { url: `${base}/${name}` })
    const began = performance.now()
    const res = await request("page.pointer", { tabId, selector: "#go", click: true, ...params })
    const tookMs = Math.round(performance.now() - began)
    const { text } = await request("page.text", { tabId })
    await request("tabs.close", { tabIds: [tabId, ...(res.openedTabIds ?? [])], force: true })
    return { ...res, tookMs, text }
  }
  const expect = (ok, name, res) => {
    if (!ok) {
      throw new Error(`reactions: ${name}: ${JSON.stringify(res)}`)
    }
  }

  const checks = {
    link: (res) => res.urlChanged === true && res.text.includes("Arrived"),
    timer: (res) => res.urlChanged === true && res.text.includes("Arrived"),
    form: (res) => res.urlChanged === true && res.text.includes("Arrived"),
    opener: (res) => res.openedTabIds?.length === 1 && res.urlChanged === false,
    nothing: (res) => res.urlChanged === false && res.tookMs < 1_500,
    download: (res) => res.urlChanged === false && res.tookMs < 1_500,
    endless: (res) => res.urlChanged === true && res.tookMs < 10_000,
  }
  try {
    await Promise.all([
      ...Object.entries(checks).map(async ([name, check]) => {
        const res = await click(name)
        expect(check(res), name, res)
      }),
      click("late", { observe: "text" }).then((res) =>
        expect(res.observation?.text?.includes("Saved"), "late", res),
      ),
    ])
    log("click reactions (slow link, timer, form, new tab, 204, download, endless page) ok")
  } finally {
    await stop()
  }
}
