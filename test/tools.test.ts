import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { EXTENSION_CAPABILITIES } from "../src/bridge.ts"
import type { PromiseBrowserChannel } from "../src/channel.ts"
import * as browser from "../src/tools.ts"

type RecordedCall = {
  readonly method: string
  readonly params: unknown
  readonly timeoutMs: number | undefined
}

const makeChannel = (reply: (method: string, params: unknown) => unknown) => {
  const calls: RecordedCall[] = []
  const channel: PromiseBrowserChannel = {
    mode: "owner",
    status: async () => ({
      mode: "owner",
      port: 47389,
      connected: true,
      paired: true,
      events: [],
    }),
    pair: async () => ({ code: "123456", expiresAt: Date.now() + 60_000 }),
    request: async <T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> => {
      calls.push({ method, params, timeoutMs })
      return reply(method, params) as T
    },
    stop: async () => undefined,
  }
  return { channel, calls }
}

describe("tools waitFor and browser actions", () => {
  test("requestTimeoutFor expands timeout when waitFor is present", () => {
    expect(browser.requestTimeoutFor(undefined)).toBeUndefined()
    expect(browser.requestTimeoutFor("#ready")).toBe(20_000)
    expect(browser.requestTimeoutFor({ selector: "#ready", timeoutMs: 25_000 })).toBe(35_000)
  })

  test("pointer forwards waitFor, button, modifiers, and keystrokes", async () => {
    const { channel, calls } = makeChannel(() => ({
      tabId: 1,
      x: 10,
      y: 20,
      clicked: true,
      button: "right",
      target: "Save",
    }))
    await browser.pointer(
      { channel },
      {
        tabId: 1,
        ref: "e1",
        click: true,
        button: "right",
        modifiers: "Shift",
        waitFor: { selector: "#saved", state: "visible", timeoutMs: 12_000 },
      },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe("page.pointer")
    expect(calls[0]?.params).toMatchObject({
      tabId: 1,
      ref: "e1",
      click: true,
      button: "right",
      modifiers: "Shift",
      waitFor: { selector: "#saved", state: "visible", timeoutMs: 12_000 },
    })
    expect(calls[0]?.timeoutMs).toBe(22_000)
  })

  test("navigate, snapshot, text, and screenshot forward waitFor", async () => {
    const { channel, calls } = makeChannel((method) => {
      if (method === "page.navigate") {
        return { tabId: 1, url: "https://example.com", loaded: true }
      }
      if (method === "page.snapshot") {
        return { title: "T", url: "https://example.com", elements: [] }
      }
      if (method === "page.text") {
        return { title: "T", url: "https://example.com", text: "ok" }
      }
      return { tabId: 1, data: "aGVsbG8=" }
    })

    const waitFor = { text: "Ready", timeoutMs: 9_000 }
    await browser.navigate({ channel }, 1, "https://example.com", { waitFor })
    await browser.snapshot({ channel }, 1, { waitFor })
    await browser.text({ channel }, 1, { waitFor })
    await browser.screenshot({ channel }, 1, { waitFor })

    expect(calls.map((c) => c.method)).toEqual([
      "page.navigate",
      "page.snapshot",
      "page.text",
      "page.screenshot",
    ])
    for (const call of calls) {
      expect(call.params).toMatchObject({ tabId: 1, waitFor })
      expect(call.timeoutMs).toBe(19_000)
    }
  })

  test("pointer formats observation, url change, and mismatched click target", async () => {
    const { channel } = makeChannel(() => ({
      tabId: 4,
      x: 100,
      y: 200,
      clicked: true,
      target: "Submit",
      urlChanged: true,
      url: "https://example.com/done",
      hitTarget: false,
      hitElement: 'div#modal "Dismiss"',
      observation: {
        kind: "snapshot",
        title: "Done",
        url: "https://example.com/done",
        elements: [{ ref: "e1", tag: "button", text: "Continue" }],
      },
    }))

    const result = await browser.pointer(
      { channel },
      { tabId: 4, ref: "e1", click: true, observe: "snapshot" },
    )
    const textPart = result.content[0]
    expect(textPart?.type).toBe("text")
    if (textPart?.type === "text") {
      expect(textPart.text).toContain("url changed: https://example.com/done")
      expect(textPart.text).toContain('warning: click landed on div#modal "Dismiss"')
      expect(textPart.text).toContain('[e1] button "Continue"')
    }
  })

  test("navigate with observe screenshot returns text summary and PNG image", async () => {
    const { channel } = makeChannel(() => ({
      tabId: 5,
      url: "https://example.com",
      loaded: true,
      settled: true,
      observation: { kind: "screenshot", tabId: 5, data: "cG5nZGF0YQ==" },
    }))
    const result = await browser.navigate({ channel }, 5, "https://example.com", {
      observe: "screenshot",
    })
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual({
      type: "image",
      data: "cG5nZGF0YQ==",
      mimeType: "image/png",
    })
  })

  test("snapshot formats role, state, bounding box, and truncation notice", async () => {
    const { channel, calls } = makeChannel(() => ({
      title: "Console",
      url: "https://console.example",
      truncated: true,
      total: 240,
      elements: [
        {
          ref: "e1",
          tag: "div",
          role: "switch",
          text: "Enable webhooks",
          checked: true,
          rect: { x: 12, y: 34, width: 44, height: 24 },
        },
        {
          ref: "e2",
          tag: "div",
          role: "option",
          text: "app_mention",
          selected: true,
          rect: { x: 12, y: 64, width: 120, height: 28 },
        },
      ],
    }))
    const result = await browser.snapshot({ channel }, 2, {
      scope: "#panel",
      filter: "app",
      limit: 2,
      boxes: true,
    })
    expect(calls[0]?.params).toMatchObject({ tabId: 2, scope: "#panel", filter: "app", limit: 2 })
    const textPart = result.content[0]
    expect(textPart?.type).toBe("text")
    if (textPart?.type === "text") {
      expect(textPart.text).toContain("2 of 240 element(s) (truncated")
      expect(textPart.text).toContain('role=switch "Enable webhooks" [checked] @12,34 44x24')
      expect(textPart.text).toContain('role=option "app_mention" [selected]')
    }
  })

  test("batch enforces step cap and formats failing step index with observation", async () => {
    const { channel } = makeChannel(() => ({
      tabId: 7,
      ok: false,
      completed: 1,
      total: 3,
      failedIndex: 1,
      error: "target not found; take a fresh snapshot",
      steps: [
        { index: 0, kind: "click", ok: true, target: "Add Event" },
        { index: 1, kind: "click", ok: false, error: "target not found; take a fresh snapshot" },
      ],
      observation: {
        kind: "snapshot",
        title: "Events",
        url: "https://slack.example/events",
        elements: [{ ref: "e1", tag: "button", text: "Retry" }],
      },
    }))

    const tooMany = await browser.batch(
      { channel },
      { steps: Array.from({ length: 51 }, () => ({ kind: "key" as const, key: "Tab" })) },
    )
    expect(String(tooMany.metadata.error)).toContain("exceeds limit of 50")

    const failed = await browser.batch(
      { channel },
      {
        tabId: 7,
        steps: [
          { kind: "click", text: "Add Event" },
          { kind: "click", selector: "#missing" },
          { kind: "key", key: "Enter" },
        ],
      },
    )
    expect(failed.metadata.error).toContain("target not found")
    const textPart = failed.content[0]
    expect(textPart?.type).toBe("text")
    if (textPart?.type === "text") {
      expect(textPart.text).toContain("Batch failed at step 1/3")
      expect(textPart.text).toContain('[e1] button "Retry"')
    }
  })

  test("fill forwards fields and submit to page.fill", async () => {
    const { channel, calls } = makeChannel(() => ({
      tabId: 8,
      ok: true,
      completed: 3,
      total: 3,
      steps: [
        { index: 0, kind: "type", ok: true, value: "Tabsmith" },
        { index: 1, kind: "type", ok: true, value: "https://example.com/cb" },
        { index: 2, kind: "click", ok: true, target: "Save" },
      ],
    }))
    const res = await browser.fill(
      { channel },
      {
        tabId: 8,
        fields: [
          { target: "App Name", value: "Tabsmith" },
          { target: "#redirect", value: "https://example.com/cb" },
        ],
        submit: "Save",
      },
    )
    expect(calls[0]?.method).toBe("page.fill")
    expect(res.metadata.error).toBeUndefined()
  })

  test("multi-tab reads and multi-url open forward sessionId and tabIds", async () => {
    const { channel, calls } = makeChannel((method) => {
      if (method === "tabs.open") {
        return {
          tabs: [
            { id: 10, url: "https://a.example", groupId: 1 },
            { id: 11, url: "https://b.example", groupId: 1 },
          ],
        }
      }
      if (method === "page.text") {
        return {
          results: [
            { tabId: 10, ok: true, title: "A", url: "https://a.example", text: "Alpha" },
            { tabId: 11, ok: true, title: "B", url: "https://b.example", text: "Beta" },
          ],
        }
      }
      return {
        results: [
          { tabId: 10, ok: true, data: "aW1nMQ==" },
          { tabId: 11, ok: false, error: "tab 11 not found" },
        ],
      }
    })
    const state = { channel, sessionId: "sess-1" }

    const opened = await browser.open(state, undefined, {
      urls: ["https://a.example", "https://b.example"],
    })
    expect(calls[0]?.params).toEqual({
      urls: ["https://a.example", "https://b.example"],
      sessionId: "sess-1",
    })
    expect(opened.content[0]?.type === "text" && opened.content[0].text).toContain("[10]")
    expect(opened.content[0]?.type === "text" && opened.content[0].text).toContain("[11]")

    const texts = await browser.text(state, undefined, { tabIds: [10, 11] })
    expect(calls[1]?.params).toMatchObject({ tabIds: [10, 11], sessionId: "sess-1" })
    expect(texts.content[0]?.type === "text" && texts.content[0].text).toContain("Alpha")
    expect(texts.content[0]?.type === "text" && texts.content[0].text).toContain("Beta")

    const shots = await browser.screenshot(state, undefined, { tabIds: [10, 11] })
    expect(shots.content.filter((part) => part.type === "image")).toHaveLength(1)
  })

  test("status reports loaded vs disk extension version and marks mismatch stale", async () => {
    const channel: PromiseBrowserChannel = {
      mode: "owner",
      status: async () => ({
        mode: "owner",
        port: 47389,
        connected: true,
        paired: true,
        extension: {
          version: "0.1.0",
          versionName: "0.1.0",
          capabilities: [...EXTENSION_CAPABILITIES],
        },
        events: [],
      }),
      pair: async () => ({ code: "123456", expiresAt: Date.now() + 60_000 }),
      request: async <T>(): Promise<T> => ({}) as T,
      stop: async () => undefined,
    }
    const res = await browser.status({ channel })
    expect(res.metadata.stale).toBe(true)
    expect(res.metadata.loadedVersion).toBe("0.1.0")
    expect(typeof res.metadata.diskVersion).toBe("string")
    const textPart = res.content[0]
    expect(textPart?.type).toBe("text")
    if (textPart?.type === "text") {
      expect(textPart.text).toContain("extension loaded version: 0.1.0")
      expect(textPart.text).toContain("extension disk version:")
      expect(textPart.text).toContain("extension is stale")
    }
  })

  test("close forwards tabId, tabIds, all, and sessionId, and tabs renders ownership tags", async () => {
    const { channel, calls } = makeChannel((method) => {
      if (method === "tabs.close") {
        return { closed: [10, 11] }
      }
      return [
        { id: 1, title: "Human", url: "https://human.example", active: true },
        { id: 10, title: "Mine", url: "https://mine.example", agent: true, owned: true },
        { id: 12, title: "Other", url: "https://other.example", agent: true, owned: false },
      ]
    })
    const state = { channel, sessionId: "sess-close" }

    const listed = await browser.tabs(state)
    expect(calls[0]?.params).toEqual({ sessionId: "sess-close" })
    const listText = listed.content[0]?.type === "text" ? listed.content[0].text : ""
    expect(listText).toContain("[10] [yours]")
    expect(listText).toContain("[12] [agent]")

    const closed = await browser.close(state, { all: true })
    expect(calls[1]?.params).toEqual({ sessionId: "sess-close", all: true })
    expect(closed.metadata.closed).toEqual([10, 11])
  })

  test("dialog forwards action/policy and pointer formats pending dialog", async () => {
    const { channel, calls } = makeChannel((method) => {
      if (method === "page.pointer") {
        return {
          tabId: 5,
          x: 20,
          y: 30,
          clicked: true,
          target: "Delete",
          dialog: { type: "confirm", message: "Delete item?", pending: true },
        }
      }
      return {
        tabId: 5,
        handled: true,
        action: "accept",
        dialog: { type: "confirm", message: "Delete item?", handled: true, action: "accept" },
        policy: { action: "dismiss" },
      }
    })
    const clicked = await browser.pointer({ channel }, { tabId: 5, selector: "#del", click: true })
    const clickText = clicked.content[0]?.type === "text" ? clicked.content[0].text : ""
    expect(clickText).toContain("dialog (confirm, pending")
    expect(clickText).toContain("Delete item?")

    const handled = await browser.dialog(
      { channel },
      { tabId: 5, action: "accept", policy: "dismiss" },
    )
    expect(calls[1]?.method).toBe("page.dialog")
    expect(calls[1]?.params).toMatchObject({ tabId: 5, action: "accept", policy: "dismiss" })
    const dialogText = handled.content[0]?.type === "text" ? handled.content[0].text : ""
    expect(dialogText).toContain("Accepted JavaScript dialog")
    expect(dialogText).toContain("auto-handle policy: dismiss")
  })

  test("consoleLogs and networkLogs filter, format, and redact secrets by default", async () => {
    const fakeSecret = ["GOCSPX", "ConsoleSecret1234567890"].join("-")
    const { channel, calls } = makeChannel((method) => {
      if (method === "page.console") {
        return {
          tabId: 7,
          buffered: 2,
          total: 1,
          entries: [
            {
              level: "error",
              text: `failed token=${fakeSecret}`,
              url: "https://app.test/a.js",
              line: 12,
            },
          ],
        }
      }
      return {
        tabId: 7,
        buffered: 3,
        total: 1,
        entries: [
          {
            method: "POST",
            url: `https://api.test/v1?key=${fakeSecret}`,
            type: "Fetch",
            status: 500,
            durationMs: 42,
            failed: true,
          },
        ],
      }
    })
    const con = await browser.consoleLogs({ channel }, { tabId: 7, level: "error", clear: true })
    expect(calls[0]?.method).toBe("page.console")
    expect(calls[0]?.params).toMatchObject({ tabId: 7, level: "error", clear: true })
    const conText = con.content[0]?.type === "text" ? con.content[0].text : ""
    expect(conText).toContain("[ERROR]")
    expect(conText).toContain("GOCSPX-...[redacted]")
    expect(conText).not.toContain(fakeSecret)

    const net = await browser.networkLogs(
      { channel },
      { tabId: 7, failedOnly: true, type: "Fetch" },
    )
    expect(calls[1]?.method).toBe("page.network")
    expect(calls[1]?.params).toMatchObject({ tabId: 7, failedOnly: true, type: "Fetch" })
    const netText = net.content[0]?.type === "text" ? net.content[0].text : ""
    expect(netText).toContain("! 500 POST")
    expect(netText).toContain("42ms")
    expect(netText).not.toContain(fakeSecret)
  })

  test("scroll, history navigate, and scoped text forward options cleanly", async () => {
    const { channel, calls } = makeChannel((method) => {
      if (method === "page.scroll") {
        return {
          tabId: 4,
          direction: "down",
          scrollX: 0,
          scrollY: 600,
          maxScrollX: 0,
          maxScrollY: 1800,
        }
      }
      if (method === "page.navigate") {
        return { tabId: 4, action: "back", url: "https://prev.test/", loaded: true }
      }
      return { title: "Scoped", url: "https://prev.test/", text: "A".repeat(300) }
    })

    const scrolled = await browser.scroll({ channel }, { tabId: 4, direction: "down", amount: 600 })
    expect(calls[0]?.method).toBe("page.scroll")
    expect(scrolled.content[0]?.type === "text" && scrolled.content[0].text).toContain("(0, 600)")

    const backed = await browser.navigate({ channel }, 4, undefined, { action: "back" })
    expect(calls[1]?.params).toEqual({ tabId: 4, action: "back" })
    expect(backed.content[0]?.type === "text" && backed.content[0].text).toContain("(back)")

    const scoped = await browser.text({ channel }, 4, { selector: "#card", maxChars: 120 })
    expect(calls[2]?.params).toEqual({ tabId: 4, selector: "#card", maxChars: 120 })
    expect(scoped.content[0]?.type === "text" && scoped.content[0].text).toContain(
      "180 more characters",
    )
  })

  test("snapshot diff, ax tree, eval, viewport, and networkBody format cleanly", async () => {
    const { channel } = makeChannel((method) => {
      if (method === "page.snapshot") {
        return {
          title: "App",
          url: "https://app.test/",
          diff: true,
          previousCount: 2,
          currentCount: 3,
          added: [{ ref: "e3", tag: "button", text: "Confirm" }],
          removed: [],
          changed: [],
        }
      }
      if (method === "page.eval") {
        return { tabId: 3, type: "object", value: '{"ok":true}' }
      }
      if (method === "page.viewport") {
        return { tabId: 3, width: 390, height: 844, dpr: 3 }
      }
      return {
        tabId: 3,
        requestId: "req-1",
        status: 422,
        url: "https://api.test/submit",
        body: '{"error":"invalid"}',
      }
    })

    const diffRes = await browser.snapshot({ channel }, 3, { diff: true })
    expect(diffRes.content[0]?.type === "text" && diffRes.content[0].text).toContain(
      '+ [e3] button "Confirm"',
    )

    const evalRes = await browser.evalCode({ channel }, { tabId: 3, expression: "({ ok: true })" })
    expect(evalRes.content[0]?.type === "text" && evalRes.content[0].text).toBe('{"ok":true}')

    const vpRes = await browser.viewport({ channel }, { tabId: 3, width: 390, height: 844, dpr: 3 })
    expect(vpRes.content[0]?.type === "text" && vpRes.content[0].text).toContain("390x844 @3x")

    const bodyRes = await browser.networkBody({ channel }, { tabId: 3, requestId: "req-1" })
    expect(bodyRes.content[0]?.type === "text" && bodyRes.content[0].text).toContain("invalid")
  })

  test("injected extension scripts parse cleanly after Biome formatting", async () => {
    const dir = path.resolve("extension/injected")
    for (const name of ["snapshot", "resolve"]) {
      const raw = await readFile(path.join(dir, `${name}.js`), "utf8")
      const stripped = raw.replace(/^\s*;+/, "")
      expect(() => new Function(`return (${stripped})({})`)).not.toThrow()
    }
  })
})
