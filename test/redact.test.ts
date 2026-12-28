import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PromiseBrowserChannel } from "../src/channel.ts"
import { redactSecrets } from "../src/redact.ts"
import * as browser from "../src/tools.ts"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

const makeChannel = (
  reply: (method: string, params: unknown) => unknown,
): PromiseBrowserChannel => ({
  mode: "owner",
  status: async () => ({
    mode: "owner",
    port: 47389,
    connected: true,
    paired: true,
    events: [],
  }),
  pair: async () => ({ code: "123456", expiresAt: Date.now() + 60_000 }),
  request: async <T>(method: string, params?: unknown): Promise<T> => reply(method, params) as T,
  stop: async () => undefined,
})

describe("secret redaction and copy", () => {
  test("masks provider key prefixes, URL tokens, and high-entropy tokens", () => {
    const google = ["GOCSPX", "9aB3cD4eF5gH6iJ7kL8mN9oP"].join("-")
    const slack = ["xoxb", "1234567890", "abcdef123456"].join("-")
    const openai = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("-")
    const github = ["ghp", "1234567890abcdefABCDEF123456"].join("_")
    const posthog = ["phx", "1234567890abcdefABCDEF123456"].join("_")
    const highEntropy = ["a8F9kLm2Pq7Xr4Zt", "9Vw1Bn6Cy3Dm8Ej4"].join("")
    const sample = `Copy: ${google} | ${slack} | ${openai} | ${github} | ${posthog} | ${highEntropy} | https://app.test/cb#access_token=mySecretAccessToken999`
    const masked = redactSecrets(sample)

    expect(masked).not.toContain(google)
    expect(masked).not.toContain(slack)
    expect(masked).not.toContain(openai)
    expect(masked).not.toContain(github)
    expect(masked).not.toContain(posthog)
    expect(masked).not.toContain(highEntropy)
    expect(masked).not.toContain("mySecretAccessToken999")
    expect(masked).toContain("GOCSPX-...[redacted]")
    expect(masked).toContain("xoxb-...[redacted]")
    expect(masked).toContain("sk-proj-...[redacted]")
    expect(masked).toContain("ghp_...[redacted]")
    expect(masked).toContain("phx_...[redacted]")
    expect(masked).toContain("a8F9...[redacted]")
    expect(masked).toContain("#access_token=myS...[redacted]")
  })

  test("preserves normal text, URLs, kebab-case names, UUIDs, and git SHAs", () => {
    const gitSha = "36a67d0030a1b2c3d4e5f67890123456789abcde"
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    const safe = `Visit https://console.cloud.google.com/apis/credentials id=550e8400-e29b-41d4-a716-446655440000 class=primary-navigation-container-wrapper commit=${gitSha} digest=${sha256}`
    expect(redactSecrets(safe)).toBe(safe)
  })

  test("snapshot and text redact urls, hrefs, and text by default and allow reveal: true", async () => {
    const secret = ["GOCSPX", "9aB3cD4eF5gH6iJ7kL8mN9oP"].join("-")
    const channel = makeChannel((method) => {
      if (method === "page.snapshot") {
        return {
          title: "Credentials",
          url: `https://console.example/creds?token=${secret}`,
          elements: [
            {
              ref: "e1",
              tag: "a",
              text: `Copy to clipboard: ${secret}`,
              href: `https://console.example/reset?api_key=${secret}`,
            },
          ],
        }
      }
      return {
        title: "Credentials",
        url: `https://console.example/creds?token=${secret}`,
        text: `Client secret: ${secret}`,
      }
    })

    const hiddenSnap = await browser.snapshot({ channel }, 1)
    expect(JSON.stringify(hiddenSnap)).not.toContain(secret)
    expect(JSON.stringify(hiddenSnap)).toContain("GOCSPX-...[redacted]")

    const revealedSnap = await browser.snapshot({ channel }, 1, { reveal: true })
    expect(JSON.stringify(revealedSnap)).toContain(secret)

    const hiddenText = await browser.text({ channel }, 1)
    expect(JSON.stringify(hiddenText)).not.toContain(secret)

    const revealedText = await browser.text({ channel }, 1, { reveal: true })
    expect(JSON.stringify(revealedText)).toContain(secret)
  })

  test("browser.copy writes a 0600 file and keeps the secret out of output", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tabsmith-copy-"))
    dirs.push(dir)
    const out = path.join(dir, "secret.txt")
    const secret = ["GOCSPX", "superSecretValue987654321"].join("-")
    const channel = makeChannel(() => ({ tabId: 3, value: secret }))

    const result = await browser.copy({ channel }, { tabId: 3, ref: "e2", out })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(result.metadata.length).toBe(secret.length)
    expect(await readFile(out, "utf8")).toBe(secret)
    if (process.platform !== "win32") {
      const mode = (await stat(out)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })
})
