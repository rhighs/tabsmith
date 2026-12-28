import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }

export const APP_ID = "tabsmith"

export const VERSION = pkg.version

export const DEFAULT_PORT = 47389

export const EXTENSION_ID = "moobnapcoklddmjmhbgpmpibpmjfimdd"

export const STORE_EXTENSION_IDS: readonly string[] = []

export const EXTENSION_IDS: readonly string[] = [EXTENSION_ID, ...STORE_EXTENSION_IDS]

export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`

export const EXTENSION_ORIGINS: ReadonlySet<string> = new Set(
  EXTENSION_IDS.map((id) => `chrome-extension://${id}`),
)

export function binaryName(platform: string = process.platform): string {
  return platform === "win32" ? `${APP_ID}.exe` : APP_ID
}

export function bridgePort(): number {
  const raw = process.env.TABSMITH_PORT
  if (raw === undefined) {
    return DEFAULT_PORT
  }
  const port = Number(raw)
  return Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_PORT
}

export function defaultSessionId(): string | undefined {
  const raw = process.env.TABSMITH_SESSION?.trim()
  return raw && raw.length > 0 ? raw : undefined
}

export function defaultBrowser(): string | undefined {
  const raw = process.env.TABSMITH_BROWSER?.trim()
  return raw && raw.length > 0 ? raw : undefined
}

export function dataDir(): string {
  const override = process.env.TABSMITH_DATA_DIR
  if (override) {
    return override
  }
  return path.join(os.homedir(), ".local", "share", APP_ID)
}

export function binaryPath(platform: string = process.platform): string {
  const dir = process.env.TABSMITH_INSTALL_DIR?.trim() || path.join(os.homedir(), ".local", "bin")
  return path.join(dir, binaryName(platform))
}

export function stateFile(): string {
  const override = process.env.TABSMITH_STATE_FILE
  if (override) {
    return override
  }
  return path.join(dataDir(), "browser-bridge-owner.json")
}

export function storageFile(): string {
  const override = process.env.TABSMITH_STORAGE_FILE
  if (override) {
    return override
  }
  return path.join(dataDir(), "state.json")
}

export function extensionPath(): string {
  const checkout = path.resolve(import.meta.dir, "..", "extension")
  return existsSync(checkout) ? checkout : path.join(dataDir(), "extension")
}

export function diskExtensionVersion(): string {
  try {
    const manifestPath = path.join(extensionPath(), "manifest.json")
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      version?: string
      version_name?: string
    }
    return parsed.version_name ?? parsed.version ?? VERSION
  } catch {
    return VERSION
  }
}

export function uploadAllowlist(): string[] {
  const override = process.env.TABSMITH_UPLOAD_DIRS
  if (override !== undefined) {
    return override
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
  }
  const home = path.resolve(os.homedir())
  const roots = [path.join(dataDir(), "uploads"), path.join(home, "Downloads")]
  const cwd = path.resolve(process.cwd())
  if (cwd !== path.parse(cwd).root && cwd !== home) {
    roots.push(cwd)
  }
  return roots
}
