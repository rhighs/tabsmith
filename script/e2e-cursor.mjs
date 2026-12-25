import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkClickSpeed } from "./e2e-cursor-speed.mjs"

const SHOTS = process.env.E2E_SHOTS
const ROUNDING = 4

const expect = (ok, label, detail) => {
  if (!ok) {
    throw new Error(`cursor: ${label}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`)
  }
}

const html = (title, body, headers = {}) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", ...headers } },
  )

const BUTTON = `<button id="go" onclick="this.textContent='Done'">Go</button>`
const LISTENER = `<script>document.getElementById("go").addEventListener("click", (e) => { e.target.textContent = "Done" })</script>`

const STAGE = `
  <style>::backdrop{background:#000}</style>
  <h1>Orders</h1>
  <button id="go">Go</button>
  <input id="name" value="" />
  <button id="from" style="position:fixed;left:300px;top:200px">From</button>
  <button id="to" style="position:fixed;left:520px;top:320px">To</button>
  <input id="once" style="position:fixed;left:300px;top:260px" onkeydown="if (event.key === 'Enter') this.remove()" />
  <div id="list" style="position:fixed;left:60px;top:240px;width:160px;height:90px;overflow:auto">
    <div style="height:600px">Rows</div>
  </div>
  <div id="menu" popover>Menu</div>`

const PAGES = {
  "/stage": () => html("Stage", STAGE),
  "/dark": () =>
    html("Dark", `<style>html{background:#0b0b0f;color:#eee}</style><h1>Orders</h1>${BUTTON}`),
  "/trusted-types": () =>
    html("Strict scripts", `<h1>Orders</h1><button id="go">Go</button>${LISTENER}`, {
      "content-security-policy": "require-trusted-types-for 'script'",
    }),
  "/no-styles": () =>
    html("Strict styles", `<h1>Orders</h1><button id="go">Go</button>`, {
      "content-security-policy": "default-src 'none'; style-src 'none'",
    }),
  "/modal": () =>
    html(
      "Modal",
      `<button id="go" onclick="document.getElementById('ask').showModal()">Delete</button>
       <dialog id="ask" style="width:90vw;height:90vh"><h2>Delete this order?</h2><button>Delete</button></dialog>`,
    ),
  "/broken": () =>
    html(
      "Broken",
      `${BUTTON}<script>
        Element.prototype.attachShadow = () => { throw new Error("blocked") }
        Element.prototype.animate = () => { throw new Error("blocked") }
      </script>`,
    ),
  "/remover": () =>
    html(
      "Remover",
      `${BUTTON}<script>
        new MutationObserver(() => {
          for (const node of document.querySelectorAll("tabsmith-cursor")) node.remove()
        }).observe(document.documentElement, { childList: true })
      </script>`,
    ),
  "/link": () => html("Link", `<a id="go" href="/stage?after-link">Next</a>`),
}

const startPages = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      PAGES[new URL(req.url).pathname]?.() ?? new Response("not found", { status: 404 }),
  })

const DECODE = `const decode = async (png) => {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }))
  const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d")
  ctx.drawImage(image, 0, 0)
  return ctx.getImageData(0, 0, image.width, image.height)
}`

const READ_PART = `function () {
  const r = this.getBoundingClientRect()
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: r.width,
    height: r.height,
    text: this.textContent,
    shown: getComputedStyle(this).display !== "none",
    moving: this.getAnimations().length,
    frames: this.getAnimations().flatMap((run) => run.effect.getKeyframes()),
  }
}`

function openDevtools(cdp) {
  const evaluate = async (sessionId, expression) => {
    const res = await cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    )
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }
    return res.result.value
  }

  const attach = async (match) => {
    const { targetInfos } = await cdp.send("Target.getTargets")
    const target = targetInfos.find(match)
    expect(target, "browser target not found")
    const { targetId } = target
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
    return { targetId, sessionId }
  }

  return { evaluate, attach }
}

function overlayReader(cdp, sessionId) {
  const collect = (node, name) => [
    ...(node.localName === name ? [node] : []),
    ...[...(node.children ?? []), ...(node.shadowRoots ?? [])].flatMap((n) => collect(n, name)),
  ]

  const callOn = async (node, functionDeclaration) => {
    const { object } = await cdp.send(
      "DOM.resolveNode",
      { backendNodeId: node.backendNodeId },
      sessionId,
    )
    const res = await cdp.send(
      "Runtime.callFunctionOn",
      { objectId: object.objectId, functionDeclaration, awaitPromise: true, returnByValue: true },
      sessionId,
    )
    return res.result?.value
  }

  const find = async () => {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId)
    const hosts = collect(root, "tabsmith-cursor")
    const parts = hosts.flatMap((host) => collect(host.shadowRoots[0], "div"))
    return { hosts, named: (name) => parts.filter((n) => n.attributes.includes(name)) }
  }

  const read = async () => {
    const { hosts, named } = await find()
    const readAll = (name) => Promise.all(named(name).map((node) => callOn(node, READ_PART)))
    const [[pointer], [tag], ripples] = await Promise.all(["pointer", "tag", "ripple"].map(readAll))
    return {
      count: hosts.length,
      mode: hosts[0]?.shadowRoots[0].shadowRootType,
      pointer,
      tag,
      ripples,
    }
  }

  return { find, read, callOn }
}

export async function checkCursor({ cdp, popupSession, extensionId, request, waitFor, log }) {
  const { evaluate, attach } = openDevtools(cdp)
  const pages = startPages()
  const base = `http://127.0.0.1:${pages.port}`

  const usePage = async (id, url) => {
    const { targetId, sessionId } = await attach((target) => target.url === url)
    const activate = () => cdp.send("Target.activateTarget", { targetId })
    await activate()
    const reader = overlayReader(cdp, sessionId)

    const settled = async (point, label) => {
      const at = await waitFor(
        async () => {
          const cur = await reader.read()
          const there = cur.pointer?.x === point.x && cur.pointer?.y === point.y
          return there && cur.pointer.moving === 0 ? cur : undefined
        },
        {
          timeoutMs: 3_000,
          intervalMs: 30,
          label: `the pointer at ${JSON.stringify(point)} (${label})`,
        },
      )
      expect(at.count === 1, `${label} left ${at.count} overlays`)
      return at
    }

    const ripplesGone = () =>
      waitFor(async () => (await reader.read()).ripples.length === 0, {
        timeoutMs: 2_000,
        intervalMs: 50,
        label: "the ripples to remove themselves",
      })

    const gone = (label) =>
      waitFor(async () => (await reader.read()).count === 0, {
        timeoutMs: 3_000,
        intervalMs: 50,
        label: `the overlay to go ${label}`,
      })

    const shoot = async (name) => {
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId)
      if (SHOTS) {
        await mkdir(SHOTS, { recursive: true })
        await writeFile(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"))
      }
      return data
    }

    const expectVisible = async (point, label) => {
      await settled(point, label)
      const png = await shoot(label.replaceAll(" ", "-"))
      const [fill, rim, edge, line, middle] = await evaluate(
        popupSession,
        `(async () => {
          ${DECODE}
          const { data, width, height } = await decode(${JSON.stringify(png)})
          const at = (x, y) => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)]
          const [halfWidth, halfHeight] = [width, height].map((n) => Math.round(n / 2))
          return [
            at(${point.x + 6}, ${point.y + 6}),
            at(${point.x + 1}, ${point.y + 7}),
            at(1, halfHeight),
            at(2, halfHeight),
            at(halfWidth, halfHeight),
          ]
        })()`,
      )
      const isBlack = (px) => px.every((n) => n < 40)
      expect(isBlack(fill) && !isBlack(rim), `${label} does not show the pointer`, { fill, rim })
      expect(isBlack(edge) && !isBlack(line), `${label} does not show the frame`, { edge, line })
      return middle
    }

    return {
      id,
      sessionId,
      ...reader,
      activate,
      settled,
      ripplesGone,
      gone,
      expectVisible,
      run: (expression) => evaluate(sessionId, expression),
      point: (params) => request("page.pointer", { tabId: id, ...params }),
    }
  }

  const openPage = async (path) => {
    const url = `${base}${path}`
    const { id } = await request("tabs.open", { url })
    return usePage(id, url)
  }

  const { sessionId: worker } = await attach(
    (target) => target.type === "service_worker" && target.url.includes(extensionId),
  )
  await evaluate(
    worker,
    `(() => {
      const send = chrome.debugger.sendCommand.bind(chrome.debugger)
      chrome.debugger.sendCommand = (target, method, params) =>
        globalThis.cursorOff?.(target.tabId) && params?.expression?.includes("attachShadow")
          ? Promise.reject(new Error("overlay off"))
          : send(target, method, params)
      return true
    })()`,
  )
  const inPopup = (expression) => evaluate(popupSession, expression)
  const setOverlay = (on) => evaluate(worker, `(globalThis.cursorOff = () => ${!on})`)
  const setOverlayOffIn = (tabIds) =>
    evaluate(worker, `(globalThis.cursorOff = (id) => ${JSON.stringify(tabIds)}.includes(id))`)
  const tellPopup = (type) =>
    inPopup(`chrome.runtime.sendMessage({ type: ${JSON.stringify(type)} })`)
  const openWindow = async (url) => {
    const { id, windowId } = await inPopup(
      `chrome.windows.create({ url: ${JSON.stringify(url)} }).then((win) => win.tabs[0])`,
    )
    await request("page.text", { tabId: id })
    return { id, windowId }
  }
  const updateWindow = (windowId, props) =>
    inPopup(`chrome.windows.update(${windowId}, ${JSON.stringify(props)})`)
  const reconnect = async () => {
    await tellPopup("reconnect")
    await waitFor(() => request("status"), { timeoutMs: 5_000, label: "the extension" })
  }

  const checkMoves = async (page) => {
    const hover = await page.point({ selector: "#go" })
    const hovered = await page.settled(hover, "hover")
    expect(hovered.ripples.length === 0, "a hover drew a ripple")
    expect(hovered.tag.shown === false, "a tag shows without a session", hovered.tag)
    expect(hovered.mode === "closed", "the shadow root is not closed", hovered.mode)

    const click = await page.point({ x: 400, y: 120, click: true, sessionId: "research" })
    const { ripples } = await page.read()
    expect(ripples.length === 1, "a click drew no ripple")
    const [ring] = ripples
    const centre = { x: ring.x + ring.width / 2, y: ring.y + ring.height / 2 }
    const near = Math.abs(centre.x - click.x) <= 1 && Math.abs(centre.y - click.y) <= 1
    expect(near, "the ripple is not where the click was", { centre, click })
    const clicked = await page.settled(click, "click")
    expect(clicked.tag.shown && clicked.tag.text === "research", "wrong tag", clicked.tag)
    await page.ripplesGone()

    await page.point({ selector: "#from", dragTo: { selector: "#to" } })
    const middleOf = (selector) =>
      page.run(`(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
    await page.settled(await middleOf("#to"), "drag")
    await page.point({ selector: "#name", text: "Ada" })
    await page.settled(await middleOf("#name"), "typing")
    await request("page.scroll", {
      tabId: page.id,
      selector: "#list",
      direction: "down",
      amount: 80,
    })
    await page.settled(await middleOf("#list"), "scroll")
    await request("page.key", { tabId: page.id, selector: "#to", key: "ArrowLeft" })
    await page.settled(await middleOf("#to"), "key")
    const field = await middleOf("#once")
    await request("page.key", { tabId: page.id, selector: "#once", key: "Enter" })
    expect(await page.run(`!document.getElementById("once")`), "the field is still there")
    await page.settled(field, "a key that removes its field")
  }

  const checkTags = async (page) => {
    const field = { selector: "#name", value: "Ada" }
    const tagAfter = async (method, params) => {
      const plain = await page.point({ x: 30, y: 30 })
      expect((await page.settled(plain, "plain")).tag.shown === false, "the old tag stayed")
      await request(method, { tabId: page.id, sessionId: "research", ...params })
      return (await page.read()).tag
    }
    const batch = await tagAfter("page.batch", { steps: [{ kind: "type", ...field }] })
    const fill = await tagAfter("page.fill", { fields: [field] })
    expect(batch.shown && batch.text === "research", "batch lost the session name", batch)
    expect(fill.shown && fill.text === "research", "fill lost the session name", fill)
  }

  const checkLightPage = async (page) => {
    const point = await page.point({ x: 400, y: 120, sessionId: "research" })
    const middle = await page.expectVisible(point, "light page")
    expect(
      middle.every((n) => n > 235),
      "the overlay tints the page",
      middle,
    )
  }

  const checkFocus = async (page) => {
    await page.point({ selector: "#name", click: true })
    await page.run(`document.getElementById("menu").showPopover()`)
    await page.settled(await page.point({ x: 420, y: 60 }), "hover over a menu")
    const kept = await page.run(
      `document.activeElement.id + "|" + document.getElementById("menu").matches(":popover-open")`,
    )
    expect(kept === "name|true", "the pointer moved focus or closed a popover", kept)
    await page.run(`document.getElementById("menu").hidePopover()`)
  }

  const largestDifference = (a, b) =>
    evaluate(
      popupSession,
      `(async () => {
        ${DECODE}
        const [a, b] = await Promise.all([${JSON.stringify(a)}, ${JSON.stringify(b)}].map(decode))
        if (a.data.length !== b.data.length) return 255
        return a.data.reduce((max, n, i) => Math.max(max, Math.abs(n - b.data[i])), 0)
      })()`,
    )

  const checkReads = async (page) => {
    const { id: tabId } = page
    await page.run(`document.activeElement.blur()`)
    const point = await page.point({ x: 100, y: 100, sessionId: "research" })
    await page.settled(point, "reads")
    const annotate = () => request("page.screenshot", { tabId, annotate: true })
    const readAll = async () => ({
      snapshot: await request("page.snapshot", { tabId }),
      text: await request("page.text", { tabId }),
      ax: await request("page.snapshot", { tabId, ax: true }),
      shot: await request("page.screenshot", { tabId }),
      full: await request("page.screenshot", { tabId, fullPage: true }),
    })
    const withOverlay = await readAll()
    const { data: marked, ...marks } = await annotate()
    const hits = await page.run(`(() => {
      const names = []
      for (let x = 0; x < innerWidth; x += 20) {
        for (let y = 0; y < innerHeight; y += 20) names.push(document.elementFromPoint(x, y)?.localName)
      }
      return names.concat(document.elementFromPoint(100, 100)?.localName)
    })()`)
    expect(!hits.includes("tabsmith-cursor"), "a hit test returned the overlay")
    expect((await page.read()).pointer.shown, "the overlay did not come back after a screenshot")
    const waitForDraws = () => request("page.screenshot", { tabId })
    await setOverlay(false)
    await waitForDraws()
    await page.run(`document.querySelectorAll("tabsmith-cursor").forEach((n) => n.remove())`)
    const without = await readAll()
    const { data: plainMarked, ...plainMarks } = await annotate()
    expect((await page.read()).count === 0, "the overlay could not be switched off")
    await setOverlay(true)
    for (const key of Object.keys(without)) {
      const same = JSON.stringify(withOverlay[key]) === JSON.stringify(without[key])
      expect(same, `the overlay changed the ${key} output`)
    }
    expect(JSON.stringify(marks) === JSON.stringify(plainMarks), "the overlay changed the marks")
    const difference = await largestDifference(marked, plainMarked)
    expect(difference <= ROUNDING, "the overlay shows in an annotated screenshot", difference)
  }

  const checkSettle = async (page) => {
    const readWhileToggling = async (name) => {
      await page.run(`(() => {
        const node = document.createElement(${JSON.stringify(name)})
        const timer = setInterval(
          () => (node.isConnected ? node.remove() : document.documentElement.append(node)),
          40,
        )
        globalThis.stopToggling = () => {
          clearInterval(timer)
          node.remove()
        }
      })()`)
      await Bun.sleep(150)
      const started = performance.now()
      await request("page.text", { tabId: page.id })
      await page.run(`globalThis.stopToggling()`)
      return performance.now() - started
    }
    const other = await readWhileToggling("other-element")
    const own = await readWhileToggling("tabsmith-cursor")
    expect(other > 1_400 && own < 300, "overlay changes hold up settling", { other, own })
  }

  const checkReducedMotion = async (page) => {
    await page.ripplesGone()
    const feature = { name: "prefers-reduced-motion", value: "reduce" }
    await cdp.send("Emulation.setEmulatedMedia", { features: [feature] }, page.sessionId)
    const click = await page.point({ x: 90, y: 160, click: true })
    const { pointer, ripples } = await page.read()
    expect(pointer.moving === 0, "the pointer glides with reduced motion")
    expect(pointer.x === click.x && pointer.y === click.y, "the pointer is late", pointer)
    expect(ripples.length === 1, "no ripple with reduced motion")
    expect(!ripples[0].frames.some((f) => "transform" in f), "the ripple grows", ripples)
    await cdp.send("Emulation.setEmulatedMedia", { features: [] }, page.sessionId)
  }

  const checkClicksLand = async (path) => {
    const results = []
    for (const on of [true, false]) {
      await setOverlay(on)
      const page = await openPage(`${path}?overlay=${on}`)
      const { tabId, url, ...res } = await page.point({ selector: "#go", click: true })
      expect(
        (await page.run(`document.getElementById("go").textContent`)) === "Done",
        `no click on ${path}`,
      )
      results.push(JSON.stringify(res))
      await request("tabs.close", { tabId })
    }
    await setOverlay(true)
    expect(results[0] === results[1], `the overlay changed the click result on ${path}`, results)
  }

  const checkLooks = async () => {
    for (const path of ["dark", "trusted-types", "no-styles", "modal"]) {
      const page = await openPage(`/${path}`)
      const click = await page.point({ selector: "#go", click: true, sessionId: "research" })
      await page.expectVisible(click, `${path} page`)
      await request("tabs.close", { tabId: page.id })
    }
  }

  const checkNavigation = async () => {
    const page = await openPage("/link")
    const click = await page.point({ selector: "#go", click: true })
    expect(click.urlChanged === true, "the link did not navigate", click)
    await page.settled(click, "a link")
    await request("page.navigate", { tabId: page.id, action: "reload" })
    await page.settled(click, "a reload")
    await request("tabs.close", { tabId: page.id })
  }

  const checkGoingBack = async () => {
    const page = await openPage("/link")
    await page.run(`addEventListener("pageshow", (e) => { globalThis.fromCache = e.persisted })`)
    await page.settled(await page.point({ selector: "#go", click: true }), "a link")
    await tellPopup("disconnect")
    await page.gone("after a disconnect")
    await inPopup(`chrome.tabs.goBack(${page.id})`)
    await waitFor(() => page.run("globalThis.fromCache"), {
      timeoutMs: 3_000,
      label: "the old page to come back from the cache",
    })
    expect((await page.read()).count === 0, "an old overlay came back with its page")
    await reconnect()
    await request("tabs.close", { tabId: page.id })
  }

  const expectReturn = async (page, label, leave, comeBack) => {
    await page.settled(await page.point({ x: 60, y: 60 }), `before ${label}`)
    await leave()
    const target = await page.point({ x: 480, y: 90 })
    await page.gone(`off screen after ${label}`)
    await comeBack()
    const pointer = await waitFor(async () => (await page.read()).pointer, {
      timeoutMs: 3_000,
      intervalMs: 10,
      label: `the pointer to come back after ${label}`,
    })
    const there = pointer.x === target.x && pointer.y === target.y
    expect(there && pointer.moving === 0, `the pointer glides after ${label}`, pointer)
    return target
  }

  const checkBackgroundTab = async (page, front) => {
    const leave = async () => {
      await front.activate()
      await page.gone("when its tab leaves the screen")
    }
    const target = await expectReturn(page, "a tab switch", leave, page.activate)
    await front.activate()
    await request("page.navigate", { tabId: page.id, action: "reload" })
    await page.activate()
    await page.settled(target, "a reload in the background")
  }

  const checkMinimizedWindow = async () => {
    const url = `${base}/stage?window`
    const { id, windowId } = await openWindow(url)
    const page = await usePage(id, url)
    await expectReturn(
      page,
      "minimizing the window",
      () => updateWindow(windowId, { state: "minimized" }),
      () => updateWindow(windowId, { state: "normal", focused: true }),
    )
    await request("tabs.close", { tabId: page.id })
  }

  const checkRemoval = async (page) => {
    const draw = async (label) => page.settled(await page.point({ x: 200, y: 90 }), label)

    await draw("before the fade")
    const { named } = await page.find()
    const delay = await page.callOn(
      named("stage")[0],
      `function () {
        const [fade] = this.getAnimations()
        const { delay } = fade.effect.getTiming()
        fade.finish()
        return delay
      }`,
    )
    expect(delay > 19_000 && delay <= 20_000, "wrong idle delay", delay)
    await page.gone("after the fade")

    await draw("before the idle detach")
    await request("status", { idleDetachMs: 250 })
    await page.gone("after the idle detach")
    await request("status", { idleDetachMs: 60_000 })

    await draw("before a disconnect")
    await tellPopup("disconnect")
    await page.gone("after a disconnect")
    await reconnect()

    await draw("before a worker restart")
    await cdp.send("Target.detachFromTarget", { sessionId: worker })
    await cdp.send("ServiceWorker.enable", {}, popupSession)
    await cdp.send("ServiceWorker.stopAllWorkers", {}, popupSession)
    await tellPopup("disconnect")
    await page.gone("after a worker restart")
    await reconnect()
  }

  try {
    const started = performance.now()
    const front = await openPage("/stage?front")
    const page = await openPage("/stage")
    const steps = [
      ["moves", () => checkMoves(page)],
      ["tags", () => checkTags(page)],
      ["light page", () => checkLightPage(page)],
      ["focus", () => checkFocus(page)],
      ["reads", () => checkReads(page)],
      ["settle", () => checkSettle(page)],
      [
        "click speed",
        () =>
          checkClickSpeed({
            page,
            front,
            url: `${base}/stage`,
            request,
            openWindow,
            updateWindow,
            setOverlay,
            setOverlayOffIn,
            log,
          }),
      ],
      ["reduced motion", () => checkReducedMotion(page)],
      ["looks", () => checkLooks()],
      ["broken page", () => checkClicksLand("/broken")],
      ["remover page", () => checkClicksLand("/remover")],
      ["navigation", () => checkNavigation()],
      ["going back", () => checkGoingBack()],
      ["background tab", () => checkBackgroundTab(page, front)],
      ["minimized window", () => checkMinimizedWindow()],
      ["removal", () => checkRemoval(page)],
    ]
    for (const [name, step] of steps) {
      const from = performance.now()
      await step()
      log(`cursor ${name} ok (${Math.round(performance.now() - from)} ms)`)
    }
    await request("tabs.close", { tabIds: [front.id, page.id] })
    await cdp.send("Page.bringToFront", {}, popupSession)
    log(`cursor overlay ok (${Math.round((performance.now() - started) / 1000)} s)`)
  } finally {
    await pages.stop(true)
  }
}
