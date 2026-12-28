import { createHash, randomBytes } from "node:crypto"
import { existsSync, lstatSync, realpathSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { APP_ID, binaryName, binaryPath, dataDir, VERSION } from "./config.ts"

const RELEASES_URL = "https://github.com/rhighs/tabsmith/releases"

const MANIFEST = "latest.json"

const MANIFEST_TIMEOUT_MS = 30_000

const ARCHIVE_TIMEOUT_MS = 600_000

const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const ASSET_FILE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/

const SHA256 = /^[0-9a-f]{64}$/i

const TARGETS: Readonly<Record<string, string>> = {
  "darwin/arm64": "darwin-arm64",
  "darwin/x64": "darwin-x64",
  "linux/x64": "linux-x86_64",
  "linux/arm64": "linux-aarch64",
  "win32/x64": "windows-x64",
  "win32/arm64": "windows-arm64",
}

export type Install = {
  readonly checkout: string | undefined
  readonly binary: string
  readonly extension: string
}

export type Release = {
  readonly version: string
  readonly url: string
  readonly sha256: string
}

const isCheckout = (dir: string): boolean => existsSync(path.join(dir, "src", "cli.ts"))

export const currentInstall = (
  exe: string = process.execPath,
  moduleDir: string = import.meta.dir,
): Install => {
  const binary = realpathSync(exe)
  const checkout = [moduleDir, path.dirname(binary)]
    .map((dir) => path.resolve(dir, ".."))
    .find(isCheckout)
  return {
    checkout,
    binary: checkout === undefined ? binary : binaryPath(),
    extension: path.join(dataDir(), "extension"),
  }
}

export const releaseTarget = (platform: string, arch: string, translated: boolean): string => {
  const target = TARGETS[`${platform}/${translated ? "arm64" : arch}`]
  if (target === undefined) {
    throw new Error(`there is no tabsmith release for ${platform} ${arch}; build it from source`)
  }
  return target
}

const isTranslated = (): boolean =>
  process.platform === "darwin" &&
  process.arch === "x64" &&
  Bun.spawnSync(["/usr/sbin/sysctl", "-n", "sysctl.proc_translated"], { stderr: "ignore" })
    .stdout.toString()
    .trim() === "1"

export const isNewer = (candidate: string, current: string = VERSION): boolean =>
  Bun.semver.order(candidate, current) > 0

const download = async (url: string, timeoutMs: number): Promise<Buffer> => {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": `${APP_ID}/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    return Buffer.from(await res.arrayBuffer())
  } catch (error) {
    throw new Error(
      `cannot download ${url}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

type Manifest = {
  readonly version?: unknown
  readonly assets?: Readonly<
    Record<string, { readonly file?: unknown; readonly sha256?: unknown } | undefined>
  >
}

export const parseManifest = (
  text: string,
  target: string,
): { readonly version: string; readonly file: string; readonly sha256: string } => {
  const manifest = JSON.parse(text) as Manifest
  const asset = manifest.assets?.[target]
  if (typeof manifest.version !== "string" || !RELEASE_VERSION.test(manifest.version)) {
    throw new Error(`${MANIFEST} has no valid version`)
  }
  if (asset === undefined) {
    throw new Error(`release ${manifest.version} has no build for ${target}`)
  }
  if (typeof asset.file !== "string" || !ASSET_FILE.test(asset.file)) {
    throw new Error(`${MANIFEST} has no valid file name for ${target}`)
  }
  if (typeof asset.sha256 !== "string" || !SHA256.test(asset.sha256)) {
    throw new Error(`${MANIFEST} has no valid checksum for ${target}`)
  }
  return { version: manifest.version, file: asset.file, sha256: asset.sha256.toLowerCase() }
}

export const findRelease = async (requested?: string): Promise<Release> => {
  const wanted = requested?.replace(/^v/, "")
  if (wanted !== undefined && !RELEASE_VERSION.test(wanted)) {
    throw new Error(`invalid version ${requested}; expected X.Y.Z`)
  }
  const mirror = process.env.TABSMITH_RELEASE_BASE_URL?.replace(/\/+$/, "") || undefined
  const tagged = (version: string) => mirror ?? `${RELEASES_URL}/download/v${version}`
  const base = wanted === undefined ? (mirror ?? `${RELEASES_URL}/latest/download`) : tagged(wanted)
  const target = releaseTarget(process.platform, process.arch, isTranslated())
  const text = (await download(`${base}/${MANIFEST}`, MANIFEST_TIMEOUT_MS)).toString("utf8")
  const { version, file, sha256 } = parseManifest(text, target)
  if (wanted !== undefined && version !== wanted) {
    throw new Error(`asked for ${wanted}, but ${base} holds ${version}`)
  }
  return { version, url: `${tagged(version)}/${file}`, sha256 }
}

const run = (cmd: string[]): string => {
  const res = Bun.spawnSync(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  if (res.exitCode !== 0) {
    throw new Error(`${cmd[0]} exited with ${res.exitCode}: ${res.stderr.toString().trim()}`)
  }
  return res.stdout.toString().trim()
}

const extractArchive = (archivePath: string, destDir: string, archiveUrl: string): void => {
  const isZip = new URL(archiveUrl).pathname.toLowerCase().endsWith(".zip")
  if (!isZip) {
    run(["tar", "-xzf", archivePath, "-C", destDir])
    return
  }
  if (process.platform === "win32") {
    const tarRes = Bun.spawnSync(["tar", "-xf", archivePath, "-C", destDir], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    if (tarRes.exitCode === 0) {
      return
    }
    const escapedSrc = archivePath.replaceAll("'", "''")
    const escapedDest = destDir.replaceAll("'", "''")
    run([
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDest}' -Force`,
    ])
    return
  }
  run(["python3", "-m", "zipfile", "-e", archivePath, destDir])
}

const cleanupStaleBackups = async (target: string): Promise<void> => {
  const dir = path.dirname(target)
  const prefix = `${path.basename(target)}.`
  const entries = await readdir(dir).catch(() => [])
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".old"))
      .map((entry) => rm(path.join(dir, entry), { force: true }).catch(() => undefined)),
  )
}

export const replaceBinary = async (
  source: string,
  target: string,
  platform: string = process.platform,
): Promise<void> => {
  if (platform !== "win32") {
    await rename(source, target)
    return
  }
  await cleanupStaleBackups(target)
  const exists = lstatSync(target, { throwIfNoEntry: false }) !== undefined
  if (!exists) {
    await rename(source, target)
    return
  }
  const backup = `${target}.${randomBytes(4).toString("hex")}.old`
  await rename(target, backup)
  try {
    await rename(source, target)
  } catch (error) {
    await rename(backup, target).catch(() => undefined)
    throw error
  }
  await rm(backup, { force: true }).catch(() => undefined)
}

export const installRelease = async (release: Release, install: Install): Promise<void> => {
  const archive = await download(release.url, ARCHIVE_TIMEOUT_MS)
  const actual = createHash("sha256").update(archive).digest("hex")
  if (actual !== release.sha256) {
    throw new Error(
      `checksum mismatch for ${release.url}: expected ${release.sha256}, got ${actual}; nothing was installed`,
    )
  }
  const binDir = path.dirname(install.binary)
  const extensionParent = path.dirname(install.extension)
  await mkdir(binDir, { recursive: true })
  await mkdir(extensionParent, { recursive: true })
  const binStage = await mkdtemp(path.join(binDir, `.${APP_ID}-update-`))
  const extensionStage = await mkdtemp(path.join(extensionParent, ".extension-update-"))
  try {
    const ext = new URL(release.url).pathname.toLowerCase().endsWith(".zip") ? "zip" : "tar.gz"
    const file = path.join(binStage, `release.${ext}`)
    await writeFile(file, archive)
    extractArchive(file, binStage, release.url)
    const binary = path.join(binStage, binaryName())
    if (ext === "zip" && process.platform !== "win32") {
      await chmod(binary, 0o755)
    }
    const reported = run([binary, "--version"])
    if (reported !== release.version) {
      throw new Error(
        `the downloaded binary reports ${reported}, not ${release.version}; nothing was installed`,
      )
    }
    const extension = path.join(extensionStage, "new")
    await cp(path.join(binStage, "extension"), extension, { recursive: true })
    await replaceBinary(binary, install.binary)
    const oldExtension = path.join(extensionStage, "old")
    const hadExtension = lstatSync(install.extension, { throwIfNoEntry: false }) !== undefined
    if (hadExtension) {
      await rename(install.extension, oldExtension)
    }
    try {
      await rename(extension, install.extension)
    } catch (error) {
      if (hadExtension) {
        await rename(oldExtension, install.extension).catch(() => undefined)
      }
      throw error
    }
  } finally {
    await rm(binStage, { recursive: true, force: true })
    await rm(extensionStage, { recursive: true, force: true })
  }
}
