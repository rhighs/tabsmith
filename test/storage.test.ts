import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createFileStorage } from "../src/storage.ts"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe("file storage", () => {
  test("serializes concurrent set() calls without lost updates and writes mode 0600", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tabsmith-store-"))
    dirs.push(dir)
    const file = path.join(dir, "state.json")
    const storage = createFileStorage(file)

    await Promise.all([storage.set("a", 1), storage.set("b", 2), storage.set("c", 3)])

    expect(await storage.get("a")).toBe(1)
    expect(await storage.get("b")).toBe(2)
    expect(await storage.get("c")).toBe(3)
    if (process.platform !== "win32") {
      const mode = (await stat(file)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })
})
