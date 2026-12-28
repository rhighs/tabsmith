import { randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { createSerialQueue } from "./serial-queue.ts"

type Store = Record<string, unknown>

export type Storage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

const readStore = async (file: string): Promise<Store> => {
  const raw = await readFile(file, "utf8").catch(() => undefined)
  if (raw === undefined) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Store)
      : {}
  } catch {
    return {}
  }
}

const atomicWriteJson = async (file: string, data: Store): Promise<void> => {
  const dir = path.dirname(file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    if (process.platform !== "win32") {
      await bestEffort("tightening the state file permissions", () => chmod(temp, 0o600))
    }
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

export function createFileStorage(file: string): Storage {
  const enqueue = createSerialQueue()

  return {
    async get(key) {
      return (await readStore(file))[key]
    },
    set(key, value) {
      return enqueue(async () => {
        const store = await readStore(file)
        store[key] = value
        await atomicWriteJson(file, store)
      })
    },

    remove(key) {
      return enqueue(async () => {
        const store = await readStore(file)
        if (!(key in store)) {
          return
        }
        delete store[key]
        await atomicWriteJson(file, store)
      })
    },
  }
}
