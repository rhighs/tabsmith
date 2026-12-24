import { BrowserNameError } from "./browser-registry.ts"

export type PairApproval<TSocket> = {
  readonly socket: TSocket
  readonly token: string
  readonly expiresAt: number
}

type PairTone = "pending" | "connected" | "denied" | "expired"

const TONE_EYEBROW: Record<PairTone, string> = {
  pending: "Pending approval",
  connected: "Connected",
  denied: "Denied",
  expired: "Expired",
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const formatEndpoint = (url: URL): string =>
  url.port ? url.host : `${url.hostname}:${url.protocol === "https:" ? "443" : "80"}`

const approvalHtml = (tone: PairTone, title: string, body: string) => {
  const safeTitle = escapeHtml(title)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle} · Tabsmith</title>
<style>
:root{color-scheme:light dark;--backdrop:#e9e9ec;--ground:#fafaf8;--sheet:#ffffff;--white:#ffffff;--ink:#18181b;--strong:#3f3f46;--sec:#52525b;--muted:#68686f;--faint:#a1a1aa;--edge:#e4e4e7;--w-rest:rgba(24,24,27,.05);--w-hover:rgba(42,55,135,.074);--cobalt:#3d5afe;--cobalt-wash:rgba(61,90,254,.06);--cobalt-edge:rgba(61,90,254,.24);--accent-fg:#2843d6;--for:#126e44;--for-wash:rgba(22,121,76,.08);--for-edge:rgba(18,110,68,.24);--caution:#8a5a16;--caution-wash:rgba(138,90,22,.08);--caution-edge:rgba(138,90,22,.26);--against:#c03838;--ease:cubic-bezier(.22,1,.36,1);--font-display:"Bricolage Grotesque",system-ui,sans-serif;--font-text:"Instrument Sans",system-ui,-apple-system,sans-serif;--font-mono:"JetBrains Mono",ui-monospace,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--backdrop:#0d0d0f;--ground:#141416;--sheet:#1c1c1f;--white:#1f1f23;--ink:#ececee;--strong:#d4d4d8;--sec:#b4b4bb;--muted:#9a9aa3;--faint:#6e6e78;--edge:#2c2c31;--w-rest:rgba(255,255,255,.06);--w-hover:rgba(160,175,255,.11);--cobalt:#4f68f5;--cobalt-wash:rgba(79,104,245,.12);--cobalt-edge:rgba(79,104,245,.32);--accent-fg:#9eacff;--for:#52c98e;--for-wash:rgba(82,201,142,.11);--for-edge:rgba(82,201,142,.3);--caution:#e3ad62;--caution-wash:rgba(227,173,98,.11);--caution-edge:rgba(227,173,98,.3);--against:#f07a7a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--ground);color:var(--ink);font:400 15px/1.55 var(--font-text);-webkit-font-smoothing:antialiased}
main{width:min(440px,calc(100% - 40px));padding:28px;border:1px solid var(--edge);border-radius:16px;background:var(--sheet)}
main[data-tone="pending"]{border-color:var(--cobalt-edge)}
main[data-tone="connected"]{border-color:var(--for-edge)}
main[data-tone="denied"]{border-color:var(--edge)}
main[data-tone="expired"]{border-color:var(--caution-edge)}
.eyebrow{display:inline-flex;align-items:center;gap:6px;margin:0 0 12px;padding:3px 9px;border-radius:999px;background:var(--w-rest);color:var(--sec);font:500 11.5px/1.2 var(--font-mono);letter-spacing:.02em}
.eyebrow i{width:6px;height:6px;border-radius:999px;background:var(--faint);display:inline-block;flex-shrink:0}
.eyebrow[data-tone="pending"]{background:var(--cobalt-wash);color:var(--accent-fg)}
.eyebrow[data-tone="pending"] i{background:var(--cobalt)}
.eyebrow[data-tone="connected"]{background:var(--for-wash);color:var(--for)}
.eyebrow[data-tone="connected"] i{background:var(--for)}
.eyebrow[data-tone="denied"]{background:var(--w-rest);color:var(--sec)}
.eyebrow[data-tone="denied"] i{background:var(--faint)}
.eyebrow[data-tone="expired"]{background:var(--caution-wash);color:var(--caution)}
.eyebrow[data-tone="expired"] i{background:var(--caution)}
h1{font-family:var(--font-display);font-size:22px;font-weight:600;letter-spacing:-.02em;line-height:1.2;margin:0 0 8px}
p{color:var(--sec);margin:0 0 16px}
.endpoint{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 20px;padding:10px 12px;border:1px solid var(--cobalt-edge);border-radius:10px;background:var(--cobalt-wash)}
.endpoint-label{font-size:12.5px;font-weight:500;color:var(--sec)}
form{display:flex;gap:8px;flex-wrap:wrap}
.field{display:grid;gap:6px;width:100%;margin:0 0 12px}
.field label{font-size:12.5px;font-weight:500;color:var(--sec)}
.field input{width:100%;height:38px;padding:0 12px;border:1px solid var(--edge);border-radius:8px;background:var(--ground);color:var(--ink);font:400 14px/1 var(--font-mono);transition:border-color 150ms var(--ease)}
.field input:focus-visible{border-color:var(--cobalt);outline:2px solid var(--cobalt);outline-offset:1px}
.field input[aria-invalid]{border-color:var(--against)}
.field-error{margin:0;color:var(--against);font-size:13px;line-height:1.45;overflow-wrap:anywhere}
.field-error::first-letter{text-transform:uppercase}
button{height:38px;padding:0 16px;border-radius:8px;border:0;font:500 14px/1 var(--font-text);cursor:pointer;transition:background-color 150ms var(--ease),color 150ms var(--ease),transform 150ms var(--ease)}
button:active{transform:scale(.97)}
button:focus-visible{outline:2px solid var(--cobalt);outline-offset:2px}
.allow{background:var(--ink);color:var(--white)}
.allow:hover{background:var(--strong)}
.deny{background:var(--w-rest);color:var(--ink)}
.deny:hover{background:var(--w-hover)}
code{font-family:var(--font-mono);font-size:.88em;color:var(--accent-fg);background:var(--cobalt-wash);padding:2px 6px;border-radius:5px;font-variant-numeric:tabular-nums}
.endpoint code{background:var(--sheet);border:1px solid var(--cobalt-edge)}
.ok{margin:0;overflow-wrap:anywhere;padding:12px 14px;border:1px solid var(--for-edge);border-radius:10px;background:var(--for-wash);color:var(--for);font-weight:500}
.denied{margin:0;padding:12px 14px;border:1px solid var(--edge);border-radius:10px;background:var(--w-rest);color:var(--sec);font-weight:500}
.expired{margin:0;padding:12px 14px;border:1px solid var(--caution-edge);border-radius:10px;background:var(--caution-wash);color:var(--caution);font-weight:500}
</style></head><body><main data-tone="${tone}"><div class="eyebrow" data-tone="${tone}"><i></i>${TONE_EYEBROW[tone]}</div><h1>${safeTitle}</h1>${body}</main></body></html>`
}

const nameField = (name: string, nameError: string | undefined) => {
  const value = escapeHtml(name)
  const [state, message] =
    nameError === undefined
      ? ["", ""]
      : [
          ' aria-invalid="true" aria-describedby="name-error" autofocus',
          `<p id="name-error" class="field-error" role="alert">${escapeHtml(nameError)}</p>`,
        ]
  return `<div class="field"><label for="name">Browser name</label><input id="name" name="name" value="${value}" autocomplete="off" autocapitalize="off" spellcheck="false"${state}>${message}</div>`
}

const pairPage = (
  id: string,
  token: string,
  endpoint: string,
  name: string,
  nameError?: string,
) => {
  const action = escapeHtml(`/pair/${id}`)
  const safeToken = escapeHtml(token)
  const safeEndpoint = escapeHtml(endpoint)
  const body = `<p>Allow Tabsmith to control tabs and pages in this browser profile.</p>
<div class="endpoint"><span class="endpoint-label">Local bridge</span><code>${safeEndpoint}</code></div>
<form method="post" action="${action}">
<input type="hidden" name="token" value="${safeToken}">
${nameField(name, nameError)}
<button class="allow" name="decision" value="allow">Allow Tabsmith</button>
<button class="deny" name="decision" value="deny">Deny</button>
</form>`
  return approvalHtml("pending", "Connect Tabsmith", body)
}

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
    return new Response(
      approvalHtml(
        "expired",
        "Link expired",
        '<p class="expired">This pairing link is no longer valid. Click Connect in the extension again.</p>',
      ),
      {
        status: 410,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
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
    return new Response(pairPage(id, entry.token, formatEndpoint(url), suggested), {
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }

  if (decision === "deny") {
    context.approvals.delete(id)
    context.send(entry.socket, { t: "pair-denied" })
    return new Response(
      approvalHtml(
        "denied",
        "Request denied",
        '<p class="denied">The extension was not connected. You can close this tab.</p>',
      ),
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  }

  if (decision !== "allow") {
    return new Response("bad request", { status: 400 })
  }

  try {
    const paired = await context.issueToken(entry.socket, name)
    context.approvals.delete(id)
    return new Response(
      approvalHtml(
        "connected",
        "Connected",
        `<p class="ok">Tabsmith is connected as ${escapeHtml(paired)}. You can close this tab.</p><script>setTimeout(()=>window.close(),1200)</script>`,
      ),
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  } catch (error) {
    if (!(error instanceof BrowserNameError)) {
      throw error
    }
    return new Response(pairPage(id, entry.token, formatEndpoint(url), name ?? "", error.message), {
      status: 422,
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }
}
