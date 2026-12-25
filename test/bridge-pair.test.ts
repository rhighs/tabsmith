import { describe, expect, test } from "bun:test"
import { createHash, timingSafeEqual } from "node:crypto"
import { handlePairApproval, type PairApproval } from "../src/bridge-pair.ts"

type MockSocket = {
  readonly id: string
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest()

const sameSecret = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b))

function createFixture(options?: {
  readonly id?: string
  readonly token?: string
  readonly now?: number
  readonly expiresAt?: number
}) {
  const socket: MockSocket = { id: "socket-1" }
  const id = options?.id ?? "req-1"
  const token = options?.token ?? "secret-token-123"
  let clock = options?.now ?? 1_000
  const approvals = new Map<string, PairApproval<MockSocket>>([
    [
      id,
      {
        socket,
        token,
        expiresAt: options?.expiresAt ?? 61_000,
      },
    ],
  ])
  const sent: Array<{ readonly socket: MockSocket; readonly payload: unknown }> = []
  const issued: MockSocket[] = []

  const context = {
    approvals,
    now: () => clock,
    sameSecret,
    send: (target: MockSocket, payload: unknown) => {
      sent.push({ socket: target, payload })
    },
    suggestName: () => "chrome",
    issueToken: async (target: MockSocket, name = "chrome") => {
      issued.push(target)
      return name
    },
  }

  return {
    socket,
    id,
    token,
    approvals,
    sent,
    issued,
    context,
    advanceClock(ms: number) {
      clock += ms
    },
  }
}

describe("bridge-pair", () => {
  test("GET asks for approval and keeps the request open", async () => {
    const fixture = createFixture()
    const url = new URL(`http://127.0.0.1:47389/pair/${fixture.id}?token=${fixture.token}`)
    const response = await handlePairApproval(
      new Request(url, { method: "GET" }),
      url,
      fixture.context,
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")

    const html = await response.text()
    expect(html).toContain("<h1>Allow Tabsmith to control this browser?</h1>")
    expect(html).toContain("read and act in any tab of this profile, signed in as you")
    expect(html).toContain(`<form method="post" action="/pair/${fixture.id}">`)
    expect(html).toContain(`<input type="hidden" name="token" value="${fixture.token}">`)
    expect(html).toContain('<button class="allow" name="decision" value="allow">Allow</button>')
    expect(html).toContain('<button class="deny" name="decision" value="deny">Deny</button>')

    expect(fixture.approvals.has(fixture.id)).toBe(true)
    expect(fixture.issued).toEqual([])
    expect(fixture.sent).toEqual([])
  })

  test("GET escapes interpolated attributes", async () => {
    const unsafeToken = 'tok"en<script>&1'
    const fixture = createFixture({ id: "req-escape", token: unsafeToken })
    const url = new URL(
      `http://127.0.0.1/pair/${fixture.id}?token=${encodeURIComponent(unsafeToken)}`,
    )
    const response = await handlePairApproval(
      new Request(url, { method: "GET" }),
      url,
      fixture.context,
    )

    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('value="tok&quot;en&lt;script&gt;&amp;1"')
    expect(html).not.toContain(unsafeToken)
  })

  test("POST allow names the browser, issues token, and removes approval entry", async () => {
    const fixture = createFixture()
    const url = new URL(`http://127.0.0.1:47389/pair/${fixture.id}`)
    const request = new Request(url, {
      method: "POST",
      body: new URLSearchParams({ token: fixture.token, decision: "allow" }),
    })

    const response = await handlePairApproval(request, url, fixture.context)

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")

    const html = await response.text()
    expect(html).toContain("<h1>Connected as chrome</h1>")
    expect(html).toContain("You can close this tab.")
    expect(fixture.issued).toEqual([fixture.socket])
    expect(fixture.sent).toEqual([])
    expect(fixture.approvals.has(fixture.id)).toBe(false)
  })

  test("POST deny says so, notifies socket, and removes approval entry", async () => {
    const fixture = createFixture()
    const url = new URL(`http://127.0.0.1:47389/pair/${fixture.id}`)
    const request = new Request(url, {
      method: "POST",
      body: new URLSearchParams({ token: fixture.token, decision: "deny" }),
    })

    const response = await handlePairApproval(request, url, fixture.context)

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")

    const html = await response.text()
    expect(html).toContain("<h1>Denied</h1>")
    expect(html).toContain("Nothing was connected.")
    expect(fixture.sent).toEqual([{ socket: fixture.socket, payload: { t: "pair-denied" } }])
    expect(fixture.issued).toEqual([])
    expect(fixture.approvals.has(fixture.id)).toBe(false)
  })

  test("returns 410 and deletes an expired entry", async () => {
    const fixture = createFixture({ now: 1_000, expiresAt: 5_000 })
    fixture.advanceClock(4_001)
    const url = new URL(`http://127.0.0.1:47389/pair/${fixture.id}?token=${fixture.token}`)

    const response = await handlePairApproval(
      new Request(url, { method: "GET" }),
      url,
      fixture.context,
    )

    expect(response.status).toBe(410)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")

    const html = await response.text()
    expect(html).toContain("<h1>This link has expired</h1>")
    expect(html).toContain("Click Connect in the Tabsmith extension")
    expect(fixture.approvals.has(fixture.id)).toBe(false)
    expect(fixture.issued).toEqual([])
    expect(fixture.sent).toEqual([])
  })

  test("returns 410 for unknown pairing links", async () => {
    const fixture = createFixture()
    const url = new URL(`http://127.0.0.1:47389/pair/missing-id?token=${fixture.token}`)

    const response = await handlePairApproval(
      new Request(url, { method: "GET" }),
      url,
      fixture.context,
    )

    expect(response.status).toBe(410)
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")

    expect(await response.text()).toContain("<h1>This link has expired</h1>")
    expect(fixture.approvals.has(fixture.id)).toBe(true)
  })

  test("returns 403 for missing or invalid token on GET and POST without modifying approval state", async () => {
    const fixture = createFixture()

    const missingGetUrl = new URL(`http://127.0.0.1:47389/pair/${fixture.id}`)
    const missingGet = await handlePairApproval(
      new Request(missingGetUrl, { method: "GET" }),
      missingGetUrl,
      fixture.context,
    )
    expect(missingGet.status).toBe(403)
    expect(await missingGet.text()).toBe("forbidden")

    const wrongGetUrl = new URL(`http://127.0.0.1:47389/pair/${fixture.id}?token=wrong-token`)
    const wrongGet = await handlePairApproval(
      new Request(wrongGetUrl, { method: "GET" }),
      wrongGetUrl,
      fixture.context,
    )
    expect(wrongGet.status).toBe(403)

    const postUrl = new URL(`http://127.0.0.1:47389/pair/${fixture.id}`)
    const missingPost = await handlePairApproval(
      new Request(postUrl, {
        method: "POST",
        body: new URLSearchParams({ decision: "allow" }),
      }),
      postUrl,
      fixture.context,
    )
    expect(missingPost.status).toBe(403)

    const wrongPost = await handlePairApproval(
      new Request(postUrl, {
        method: "POST",
        body: new URLSearchParams({ token: "wrong-token", decision: "allow" }),
      }),
      postUrl,
      fixture.context,
    )
    expect(wrongPost.status).toBe(403)

    expect(fixture.approvals.has(fixture.id)).toBe(true)
    expect(fixture.issued).toEqual([])
    expect(fixture.sent).toEqual([])
  })

  test("returns 400 for invalid POST decision or unreadable form body without removing approval entry", async () => {
    const fixture = createFixture()
    const url = new URL(`http://127.0.0.1:47389/pair/${fixture.id}`)

    const badDecision = await handlePairApproval(
      new Request(url, {
        method: "POST",
        body: new URLSearchParams({ token: fixture.token, decision: "maybe" }),
      }),
      url,
      fixture.context,
    )
    expect(badDecision.status).toBe(400)
    expect(await badDecision.text()).toBe("bad request")

    const badBody = await handlePairApproval(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: fixture.token, decision: "allow" }),
      }),
      url,
      fixture.context,
    )
    expect(badBody.status).toBe(400)
    expect(await badBody.text()).toBe("bad request")

    expect(fixture.approvals.has(fixture.id)).toBe(true)
    expect(fixture.issued).toEqual([])
    expect(fixture.sent).toEqual([])
  })
})
