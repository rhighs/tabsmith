import {
  BROWSER_NAME_RULE,
  type BrowserStatus,
  type ExtensionInfo,
  FORWARDABLE,
  isBrowserName,
  isRecord,
} from "./bridge-protocol.ts"

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const json = (payload: unknown, status = 200) => Response.json(payload, { status })

const badName = (field: string) =>
  json({ ok: false, error: `invalid ${field}: ${BROWSER_NAME_RULE}` }, 400)

export type ControlContext = {
  readonly controlToken: string | undefined
  readonly sameSecret: (a: string, b: string) => boolean
  readonly getStatus: () => {
    readonly port: number
    readonly connected: boolean
    readonly paired: boolean
    readonly pairGeneration: number
    readonly extension?: ExtensionInfo
    readonly browsers: readonly BrowserStatus[]
    readonly events: readonly string[]
  }
  readonly issuePairing: (name?: string) => { readonly code: string; readonly expiresAt: number }
  readonly unpair: (browser: string) => Promise<void>
  readonly dispatch: (
    method: string,
    params?: unknown,
    timeoutMs?: number,
    browser?: string,
  ) => Promise<unknown>
}

export async function handleControlRequest(
  request: Request,
  context: ControlContext,
): Promise<Response> {
  const controlToken = context.controlToken
  if (!controlToken) {
    return new Response("not found", { status: 404 })
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405)
  }
  const header = request.headers.get("authorization") ?? ""
  const presented = header.startsWith("Bearer ") ? header.slice(7) : ""
  if (!presented || !context.sameSecret(presented, controlToken)) {
    return json({ ok: false, error: "unauthorized" }, 401)
  }
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json({ ok: false, error: "unsupported media type" }, 415)
  }

  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!isRecord(parsed)) {
      return json({ ok: false, error: "bad request" }, 400)
    }
    body = parsed
  } catch {
    return json({ ok: false, error: "bad request" }, 400)
  }

  if (body.op === "status") {
    return json({ ok: true, result: context.getStatus() })
  }

  if (body.op === "pair") {
    const name = body.name
    if (name !== undefined && !isBrowserName(name)) {
      return badName("name")
    }
    return json({ ok: true, result: context.issuePairing(name) })
  }

  if (body.op === "unpair") {
    const browser = body.browser
    if (!isBrowserName(browser)) {
      return badName("browser")
    }
    try {
      await context.unpair(browser)
      return json({ ok: true, result: { browser } })
    } catch (error) {
      return json({ ok: false, error: describe(error) })
    }
  }

  if (body.op === "request") {
    const method = typeof body.method === "string" ? body.method : ""
    if (!FORWARDABLE.has(method)) {
      return json({ ok: false, error: `method not allowed: ${method}` }, 400)
    }
    const browser = body.browser
    if (browser !== undefined && !isBrowserName(browser)) {
      return badName("browser")
    }
    const timeoutMs =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
        ? Math.min(Math.round(body.timeoutMs), 120_000)
        : undefined
    try {
      return json({
        ok: true,
        result: await context.dispatch(method, body.params, timeoutMs, browser),
      })
    } catch (error) {
      return json({ ok: false, error: describe(error) })
    }
  }

  return json({ ok: false, error: "unknown op" }, 400)
}
