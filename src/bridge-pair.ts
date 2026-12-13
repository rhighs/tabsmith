export type PairApproval<TSocket> = {
  readonly socket: TSocket
  readonly token: string
  readonly expiresAt: number
}

const approvalHtml = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Tabsmith</title>
<style>
:root{color-scheme:light dark;--backdrop:#e9e9ec;--ground:#fafaf8;--sheet:#ffffff;--white:#ffffff;--ink:#18181b;--strong:#3f3f46;--sec:#52525b;--muted:#68686f;--edge:#e4e4e7;--w-rest:rgba(24,24,27,.05);--w-hover:rgba(42,55,135,.074);--cobalt:#3d5afe;--cobalt-wash:rgba(61,90,254,.06);--accent-fg:#2843d6;--for:#126e44;--for-wash:rgba(22,121,76,.08);--ease:cubic-bezier(.22,1,.36,1);--font-display:"Bricolage Grotesque",system-ui,sans-serif;--font-text:"Instrument Sans",system-ui,-apple-system,sans-serif;--font-mono:"JetBrains Mono",ui-monospace,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--backdrop:#0d0d0f;--ground:#141416;--sheet:#1c1c1f;--white:#1f1f23;--ink:#ececee;--strong:#d4d4d8;--sec:#b4b4bb;--muted:#9a9aa3;--edge:#2c2c31;--w-rest:rgba(255,255,255,.06);--w-hover:rgba(160,175,255,.1);--cobalt:#4f68f5;--cobalt-wash:rgba(79,104,245,.12);--accent-fg:#9eacff;--for:#52c98e;--for-wash:rgba(82,201,142,.1)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--ground);color:var(--ink);font:400 15px/1.55 var(--font-text);-webkit-font-smoothing:antialiased}
main{width:min(440px,calc(100% - 40px));padding:28px;border:1px solid var(--edge);border-radius:16px;background:var(--sheet)}
.eyebrow{display:inline-flex;align-items:center;gap:6px;margin:0 0 12px;padding:3px 9px;border-radius:999px;background:var(--cobalt-wash);color:var(--accent-fg);font:500 11.5px/1.2 var(--font-mono);letter-spacing:.02em}
.eyebrow i{width:6px;height:6px;border-radius:999px;background:var(--cobalt);display:inline-block}
h1{font-family:var(--font-display);font-size:22px;font-weight:600;letter-spacing:-.02em;line-height:1.2;margin:0 0 8px}
p{color:var(--sec);margin:0 0 20px}
.hint{margin:18px 0 0;font-size:13px;color:var(--muted)}
form{display:flex;gap:8px;flex-wrap:wrap}
button{height:38px;padding:0 16px;border-radius:8px;border:0;font:500 14px/1 var(--font-text);cursor:pointer;transition:background-color 150ms var(--ease),color 150ms var(--ease),transform 150ms var(--ease)}
button:active{transform:scale(.97)}
button:focus-visible{outline:2px solid var(--cobalt);outline-offset:2px}
.allow{background:var(--ink);color:var(--white)}
.allow:hover{background:var(--strong)}
.deny{background:var(--w-rest);color:var(--ink)}
.deny:hover{background:var(--w-hover)}
code{font-family:var(--font-mono);font-size:.88em;color:var(--accent-fg);background:var(--cobalt-wash);padding:1px 5px;border-radius:4px}
.ok{margin:0;padding:12px 14px;border-radius:10px;background:var(--for-wash);color:var(--for);font-weight:500}
</style></head><body><main><div class="eyebrow"><i></i>Tabsmith Browser Bridge</div><h1>${title}</h1>${body}</main></body></html>`

const pairPage = (id: string, token: string, message = "") => {
  const action = `/pair/${id}`
  const body = `${message}
<p>The Tabsmith Browser Bridge extension is asking to control this Chrome profile. It will be able to open tabs, click, type, and read pages you are signed into.</p>
<form method="post" action="${action}">
<input type="hidden" name="token" value="${token}">
<button class="allow" name="decision" value="allow">Allow Tabsmith</button>
<button class="deny" name="decision" value="deny">Deny</button>
</form>
<p class="hint">Only approve if you just clicked Connect in the Tabsmith extension.</p>`
  return approvalHtml("Connect Tabsmith", body)
}

export async function handlePairApproval<TSocket>(
  request: Request,
  url: URL,
  context: {
    readonly approvals: Map<string, PairApproval<TSocket>>
    readonly now: () => number
    readonly sameSecret: (a: string, b: string) => boolean
    readonly send: (socket: TSocket, payload: unknown) => void
    readonly issueToken: (socket: TSocket) => Promise<string>
  },
): Promise<Response> {
  const id = url.pathname.slice("/pair/".length)
  const entry = context.approvals.get(id)
  if (!entry || context.now() > entry.expiresAt) {
    context.approvals.delete(id)
    return new Response(
      approvalHtml(
        "Link expired",
        "<p>This pairing link is no longer valid. Click Connect in the extension again.</p>",
      ),
      {
        status: 410,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    )
  }

  let presented = url.searchParams.get("token") ?? ""
  let decision: string | undefined
  if (request.method === "POST") {
    const form = await request.formData().catch(() => undefined)
    if (!form) {
      return new Response("bad request", { status: 400 })
    }
    presented = String(form.get("token") ?? "")
    decision = String(form.get("decision") ?? "")
  }
  if (!presented || !context.sameSecret(presented, entry.token)) {
    return new Response("forbidden", { status: 403 })
  }

  if (request.method === "GET") {
    return new Response(pairPage(id, entry.token), {
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }

  if (decision === "deny") {
    context.send(entry.socket, { t: "pair-denied" })
    context.approvals.delete(id)
    return new Response(
      approvalHtml(
        "Request denied",
        '<p class="ok">The extension was not connected. You can close this tab.</p>',
      ),
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  }

  if (decision !== "allow") {
    return new Response("bad request", { status: 400 })
  }

  await context.issueToken(entry.socket)
  context.approvals.delete(id)
  return new Response(
    approvalHtml(
      "Connected",
      '<p class="ok">Tabsmith is connected. You can close this tab.</p><script>setTimeout(()=>window.close(),1200)</script>',
    ),
    { headers: { "content-type": "text/html; charset=utf-8" } },
  )
}
