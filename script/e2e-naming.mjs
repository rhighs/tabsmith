const NOTHING_FOCUSED = "BODY"

const expect = (ok, label, detail) => {
  if (!ok) {
    throw new Error(`naming: ${label}: ${JSON.stringify(detail)}`)
  }
}

const evaluate = async (cdp, sessionId, expression) => {
  const res = await cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  )
  return res.result?.value
}

const names = (bridge) => bridge.browsers.map((browser) => browser.name)

const readApprovalPage = (cdp, sessionId) =>
  evaluate(
    cdp,
    sessionId,
    `document.readyState === "complete" && !window.submitted && {
      focused: document.activeElement?.tagName,
      name: document.querySelector("input[name=name]")?.value,
      error: document.querySelector("#name-error")?.textContent,
      images: document.images.length,
      heading: document.querySelector("h1")?.textContent,
      text: document.querySelector("main")?.textContent,
    }`,
  )

const openApprovalPage = async ({ cdp, waitFor }) => {
  const { targetId } = await waitFor(
    async () => {
      const { targetInfos } = await cdp.send("Target.getTargets")
      return targetInfos.find(({ url }) => url.includes("/pair/") && url.includes("?token="))
    },
    { label: "approval page" },
  )
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
  const read = () =>
    waitFor(() => readApprovalPage(cdp, sessionId), { label: "approval page load" })
  const allow = async (name) => {
    await evaluate(cdp, sessionId, `document.querySelector("input[name=name]").select()`)
    if (name === "") {
      await evaluate(cdp, sessionId, `document.querySelector("input[name=name]").value = ""`)
    } else {
      await cdp.send("Input.insertText", { text: name }, sessionId)
    }
    await evaluate(
      cdp,
      sessionId,
      `window.submitted = true; document.querySelector("button.allow").click()`,
    )
    return read()
  }
  return { read, allow }
}

export const approveAs = async (ctx, { name, refused }) => {
  const { bridge } = ctx
  const before = names(bridge)
  const page = await openApprovalPage(ctx)
  const first = await page.read()
  expect(first.focused === NOTHING_FOCUSED, "the name field took focus on load", first)
  expect(/^[a-z0-9][a-z0-9-]{0,31}$/.test(first.name), "no usable name was filled in", first)
  for (const [typed, reason] of refused) {
    const shown = await page.allow(typed)
    expect(
      shown.error?.includes(reason) && shown.name === typed && shown.images === 0,
      `the name ${JSON.stringify(typed)} was not refused with its reason`,
      shown,
    )
    expect(names(bridge).join() === before.join(), "a refused name changed the browsers", {
      before,
      after: names(bridge),
    })
  }
  const done = await page.allow(name)
  expect(
    done.heading === "Connected" && done.text.includes(`connected as ${name}.`),
    `approving as ${name} failed`,
    done,
  )
  return first.name
}

const connectOther = async (bridge, origin, name) => {
  const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, { headers: { origin } })
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve)
    socket.addEventListener("error", () => reject(new Error("naming: second browser failed")))
  })
  const { code } = bridge.pair(name)
  socket.send(JSON.stringify({ t: "pair", code, installId: "e2e-other", label: "chrome" }))
  return socket
}

export const checkNamingAndUnpair = async (ctx) => {
  const { cdp, bridge, origin, popupSession, readPopupDom, waitFor } = ctx
  const popup = (expression) => evaluate(cdp, popupSession, expression)
  const stored = () => popup("chrome.storage.local.get(null)")
  const untilPopup = (label, matches) =>
    waitFor(
      async () => {
        const dom = await readPopupDom()
        return dom && matches(dom) ? dom : undefined
      },
      { label },
    )
  const unpair = async () => {
    await popup(`document.getElementById("unpair").click()`)
    await popup(`document.getElementById("unpair-confirm").click()`)
  }

  const { installId } = await stored()
  expect(/^[0-9a-f-]{36}$/.test(installId), "no install id was stored", installId)

  await popup(`document.getElementById("secondary-action").click()`)
  await untilPopup(
    "paused popup with its name",
    (dom) => dom.badge === "Paused" && dom.name === "rm",
  )
  await cdp.send("ServiceWorker.enable", {}, popupSession)
  await cdp.send("ServiceWorker.stopAllWorkers", {}, popupSession)
  await popup("location.reload()")
  await untilPopup(
    "name after a service worker restart",
    (dom) => dom.badge === "Paused" && dom.name === "rm",
  )
  expect((await stored()).installId === installId, "the install id changed", await stored())

  const other = await connectOther(bridge, origin, "other")
  await waitFor(async () => names(bridge).join() === "rm,other", { label: "second browser" })
  await unpair()
  await untilPopup("unpaired popup", (dom) => dom.badge === "Not paired" && dom.name === "")
  expect(
    names(bridge).join() === "other" && bridge.browsers[0].connected,
    "unpairing did not remove only this browser",
    bridge.browsers,
  )
  const cleared = await stored()
  expect(
    !cleared.token && !cleared.browserName && cleared.installId === installId,
    "unpairing left the wrong keys",
    Object.keys(cleared),
  )

  await popup(`document.getElementById("primary-action").click()`)
  await approveAs(ctx, {
    name: "rm",
    refused: [
      ["", "a browser name is"],
      ["<img src=x>", "a browser name is"],
      ["other", "the name other belongs to another paired browser"],
    ],
  })
  await untilPopup(
    "popup after pairing again",
    (dom) => dom.badge === "Connected" && dom.name === "rm",
  )
  expect(
    (await stored()).installId === installId,
    "pairing again changed the install id",
    installId,
  )
  other.close()

  await bridge.stop()
  await untilPopup("popup without a daemon", (dom) => dom.badge === "Daemon offline")
  const began = performance.now()
  await unpair()
  const left = await untilPopup("unpaired popup without a daemon", (dom) => dom.name === "")
  const tookMs = Math.round(performance.now() - began)
  expect(tookMs < 4_000, "unpairing without a daemon took too long", tookMs)
  expect(left.notice.includes("tabsmith browsers remove rm"), "no next step was shown", left)
  expect(!(await stored()).token, "the token was kept", Object.keys(await stored()))
}
