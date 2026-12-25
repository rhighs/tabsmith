import { BrowserNameError } from "./browser-registry.ts"

export type PairApproval<TSocket> = {
  readonly socket: TSocket
  readonly token: string
  readonly expiresAt: number
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const STYLE = `
:root{color-scheme:dark;--ink:#f5f5f5;--muted:#9b9b9b;--line:#333;--danger:#ff7b72;--ease:120ms cubic-bezier(.22,1,.36,1)}
*{box-sizing:border-box;margin:0}
body{display:grid;place-items:center;min-height:100vh;padding:24px;background:#0a0a0a;color:var(--ink);font:400 15px/1.5 system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(360px,100%)}
h1{font-size:22px;font-weight:600;line-height:1.25;letter-spacing:-.02em;text-wrap:balance}
p{margin-top:8px;color:var(--muted);overflow-wrap:anywhere}
form{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:28px}
.field{display:grid;grid-column:1/-1;gap:6px;margin-bottom:12px}
label{font-size:13px;font-weight:500}
input,button{height:40px;padding:0 14px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--ink);font:500 14px/1 system-ui,sans-serif}
input{width:100%;font-family:ui-monospace,Menlo,monospace}
input[aria-invalid]{border-color:var(--danger)}
.field p{margin:0;color:var(--danger);font-size:13px}
.field p::first-letter{text-transform:uppercase}
button{cursor:pointer;transition:background-color var(--ease)}
.allow{border-color:var(--ink);background:var(--ink);color:#0a0a0a}
:is(input,button):focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media (hover:hover){.allow:hover{background:#d4d4d4}.deny:hover{background:#1c1c1c}}
`

const pageHtml = (title: string, body: string) => {
  const safeTitle = escapeHtml(title)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title><style>${STYLE}</style></head><body><main><h1>${safeTitle}</h1>${body}</main></body></html>`
}

const htmlResponse = (html: string, status = 200) =>
  new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } })

const nameField = (name: string, nameError: string | undefined) => {
  const value = escapeHtml(name)
  const [state, message] =
    nameError === undefined
      ? ["", ""]
      : [
          ' aria-invalid="true" aria-describedby="name-error" autofocus',
          `<p id="name-error" role="alert">${escapeHtml(nameError)}</p>`,
        ]
  return `<div class="field"><label for="name">Browser name</label><input id="name" name="name" value="${value}" autocomplete="off" autocapitalize="off" spellcheck="false"${state}>${message}</div>`
}

const pairPage = (id: string, token: string, name: string, nameError?: string) =>
  pageHtml(
    "Allow Tabsmith to control this browser?",
    `<p>Agents on this computer can then read and act in any tab of this profile, signed in as you.</p>
<form method="post" action="${escapeHtml(`/pair/${id}`)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
${nameField(name, nameError)}
<button class="allow" name="decision" value="allow">Allow</button>
<button class="deny" name="decision" value="deny">Deny</button>
</form>`,
  )

export async function handlePairApproval<TSocket>(
  request: Request,
  url: URL,
  context: {
    readonly approvals: Map<string, PairApproval<TSocket>>
    readonly now: () => number
    readonly sameSecret: (a: string, b: string) => boolean
    readonly send: (socket: TSocket, payload: unknown) => void
    readonly suggestName: (socket: TSocket) => string
    readonly issueToken: (socket: TSocket, name?: string) => Promise<string>
  },
): Promise<Response> {
  const id = url.pathname.slice("/pair/".length)
  const entry = context.approvals.get(id)
  if (!entry || context.now() > entry.expiresAt) {
    context.approvals.delete(id)
    return htmlResponse(
      pageHtml(
        "This link has expired",
        "<p>Click Connect in the Tabsmith extension to get a new one.</p>",
      ),
      410,
    )
  }

  let presented = url.searchParams.get("token") ?? ""
  let decision: string | undefined
  let name: string | undefined
  if (request.method === "POST") {
    const form = await request.formData().catch(() => undefined)
    if (!form) {
      return new Response("bad request", { status: 400 })
    }
    presented = String(form.get("token") ?? "")
    decision = String(form.get("decision") ?? "")
    name = form.has("name") ? String(form.get("name")).trim() : undefined
  }
  if (!presented || !context.sameSecret(presented, entry.token)) {
    return new Response("forbidden", { status: 403 })
  }

  if (request.method === "GET") {
    const suggested = context.suggestName(entry.socket)
    return htmlResponse(pairPage(id, entry.token, suggested))
  }

  if (decision === "deny") {
    context.approvals.delete(id)
    context.send(entry.socket, { t: "pair-denied" })
    return htmlResponse(pageHtml("Denied", "<p>Nothing was connected. You can close this tab.</p>"))
  }

  if (decision !== "allow") {
    return new Response("bad request", { status: 400 })
  }

  try {
    const paired = await context.issueToken(entry.socket, name)
    context.approvals.delete(id)
    return htmlResponse(
      pageHtml(
        `Connected as ${paired}`,
        "<p>You can close this tab.</p><script>setTimeout(()=>window.close(),1200)</script>",
      ),
    )
  } catch (error) {
    if (!(error instanceof BrowserNameError)) {
      throw error
    }
    return htmlResponse(pairPage(id, entry.token, name ?? "", error.message), 422)
  }
}
