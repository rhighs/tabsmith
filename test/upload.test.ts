import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PromiseBrowserChannel } from "../src/channel.ts"
import * as browser from "../src/tools.ts"
import { isInsideRoot, validateUploadFiles } from "../src/upload.ts"

const dirs: string[] = []

afterEach(async () => {
  delete process.env.TABSMITH_UPLOAD_DIRS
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

describe("upload allowlist and key tool", () => {
  test("allows files inside the allow-listed directory and rejects outside paths and escaping symlinks", async () => {
    const allowedDir = await mkdtemp(path.join(tmpdir(), "tabsmith-up-ok-"))
    const outsideDir = await mkdtemp(path.join(tmpdir(), "tabsmith-up-no-"))
    dirs.push(allowedDir, outsideDir)

    const goodFile = path.join(allowedDir, "icon.png")
    const badFile = path.join(outsideDir, "secret.txt")
    const escapeLink = path.join(allowedDir, "escape.txt")
    await writeFile(goodFile, "png-bytes")
    await writeFile(badFile, "outside-secret")
    let symlinkCreated = false
    try {
      await symlink(badFile, escapeLink)
      symlinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== "win32" || code !== "EPERM") {
        throw error
      }
    }

    const validated = await validateUploadFiles([goodFile], [allowedDir])
    expect(validated).toHaveLength(1)
    expect(validated[0]?.endsWith("icon.png")).toBe(true)

    await expect(validateUploadFiles([badFile], [allowedDir])).rejects.toThrow(
      "outside allow-listed directories",
    )
    await expect(
      validateUploadFiles(
        [path.join(allowedDir, "..", path.basename(outsideDir), "secret.txt")],
        [allowedDir],
      ),
    ).rejects.toThrow("outside allow-listed directories")
    if (symlinkCreated) {
      await expect(validateUploadFiles([escapeLink], [allowedDir])).rejects.toThrow(
        "outside allow-listed directories",
      )
    }
  })

  test("matches allow-listed roots case-insensitively on Windows paths without sibling bleed", () => {
    const win = { sep: "\\", caseInsensitive: true }
    expect(isInsideRoot("c:\\Users\\Rob\\Downloads\\a.png", "C:\\users\\rob\\downloads", win)).toBe(
      true,
    )
    expect(isInsideRoot("C:\\a.png", "C:\\", win)).toBe(true)
    expect(
      isInsideRoot("C:\\Users\\Rob\\Downloads2\\a.png", "C:\\Users\\Rob\\Downloads", win),
    ).toBe(false)
    expect(
      isInsideRoot("/tmp/allowed2/a.png", "/tmp/allowed", { sep: "/", caseInsensitive: false }),
    ).toBe(false)
  })

  test("browser.upload validates files via TABSMITH_UPLOAD_DIRS before dispatching", async () => {
    const allowedDir = await mkdtemp(path.join(tmpdir(), "tabsmith-up-tool-"))
    dirs.push(allowedDir)
    const file = path.join(allowedDir, "logo.png")
    await writeFile(file, "png")
    process.env.TABSMITH_UPLOAD_DIRS = allowedDir

    let seen: unknown
    const channel = makeChannel((_method, params) => {
      seen = params
      return { tabId: 2, files: ["logo.png"], count: 1 }
    })

    const result = await browser.upload({ channel }, { tabId: 2, selector: "#file", files: [file] })
    expect(result.metadata.error).toBeUndefined()
    expect(seen).toMatchObject({ tabId: 2, selector: "#file" })
  })

  test("browser.key forwards key chord and repeat", async () => {
    let seen: unknown
    const channel = makeChannel((_method, params) => {
      seen = params
      return { tabId: 3, key: "ArrowDown", code: "ArrowDown", repeat: 2, urlChanged: false }
    })
    const result = await browser.key({ channel }, { tabId: 3, key: "ArrowDown", repeat: 2 })
    expect(seen).toMatchObject({ tabId: 3, key: "ArrowDown", repeat: 2 })
    expect(result.content[0]?.type).toBe("text")
    if (result.content[0]?.type === "text") {
      expect(result.content[0].text).toContain("Pressed ArrowDown x2")
    }
  })
})
