import { type ExtensionInfo, FORWARDABLE } from "./bridge-protocol.ts"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const json = (payload: unknown, status = 200) => Response.json(payload, { status })

export type ControlContext = {
  readonly controlToken: string | undefined
  readonly sameSecret: (a: string, b: string) => boolean
  readonly getStatus: () => {
    readonly port: number
    readonly connected: boolean
    readonly paired: boolean
    readonly pairGeneration: number
    readonly extension?: ExtensionInfo
    readonly events: readonly string[]
  }
  readonly issuePairing: () => { readonly code: string; readonly expiresAt: number }
  readonly dispatch: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>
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
    return json({ ok: true, result: context.issuePairing() })
  }

  if (body.op === "request") {
    const method = typeof body.method === "string" ? body.method : ""
    if (!FORWARDABLE.has(method)) {
      return json({ ok: false, error: `method not allowed: ${method}` }, 400)
    }
    const timeoutMs =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
        ? Math.min(Math.round(body.timeoutMs), 120_000)
        : undefined
    try {
      return json({ ok: true, result: await context.dispatch(method, body.params, timeoutMs) })
    } catch (error) {
      return json({ ok: false, error: describe(error) })
    }
  }

  return json({ ok: false, error: "unknown op" }, 400)
}
