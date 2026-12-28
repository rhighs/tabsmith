import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { binaryName, VERSION } from "../src/config.ts"
import { plist, servicePlan, serviceRuns } from "../src/service.ts"
import { systemdUnit, writeSystemdUnit } from "../src/service-linux.ts"
import { windowsTaskXml, writeWindowsTaskXml } from "../src/service-windows.ts"
import {
  currentInstall,
  installRelease,
  isNewer,
  parseManifest,
  releaseTarget,
  replaceBinary,
} from "../src/update.ts"
import { A, authenticate, cleanups, runCleanups, spawnCli, startDaemon } from "./cli-harness.ts"

afterEach(runCleanups)

const NEXT = "99.0.0"

const TARGET = releaseTarget(process.platform, process.arch, false)

const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "tabsmith-update-")))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const writeProgram = (file: string, output: string) => {
  mkdirSync(path.dirname(file), { recursive: true })
  if (process.platform === "win32") {
    const src = `${file}.ts`
    writeFileSync(src, `console.log(${JSON.stringify(output)})\n`)
    Bun.spawnSync(["bun", "build", "--compile", src, "--outfile", file])
    rmSync(src, { force: true })
    return
  }
  writeFileSync(file, `#!/bin/sh\necho ${output}\n`)
  chmodSync(file, 0o755)
}

const writeExtension = (dir: string, version: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version }))
}

const serveRelease = (
  options: {
    readonly version?: string
    readonly reports?: string
    readonly sha256?: string
    readonly zip?: boolean
  } = {},
): string => {
  const { version = NEXT } = options
  const useZip = options.zip ?? process.platform === "win32"
  const binFile = binaryName()
  const dir = tempDir()
  writeProgram(path.join(dir, binFile), options.reports ?? version)
  writeExtension(path.join(dir, "extension"), version)
  const file = useZip ? `tabsmith-${TARGET}.zip` : `tabsmith-${TARGET}.tar.gz`
  if (useZip) {
    Bun.spawnSync(["python3", "-m", "zipfile", "-c", file, binFile, "extension"], { cwd: dir })
  } else {
    Bun.spawnSync(["tar", "-czf", file, binFile, "extension"], { cwd: dir })
  }
  const archive = readFileSync(path.join(dir, file))
  const sha256 = options.sha256 ?? createHash("sha256").update(archive).digest("hex")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url)
      if (pathname === "/latest.json") {
        return Response.json({ version, assets: { [TARGET]: { file, sha256 } } })
      }
      return pathname === `/${file}`
        ? new Response(archive)
        : new Response("missing", { status: 404 })
    },
  })
  cleanups.push(() => server.stop(true))
  return `http://127.0.0.1:${server.port}`
}

const sandbox = (mirror: string) => {
  const binFile = binaryName()
  const home = tempDir()
  const checkout = path.join(home, "checkout")
  writeProgram(path.join(checkout, "dist", binFile), "checkout")
  writeExtension(path.join(checkout, "extension"), "0.0.1")
  const binary = path.join(home, "bin", binFile)
  const extension = path.join(home, "data", "extension")
  mkdirSync(path.dirname(binary))
  mkdirSync(path.dirname(extension))
  if (process.platform === "win32") {
    writeProgram(binary, "checkout")
    writeExtension(extension, "0.0.1")
  } else {
    symlinkSync(path.join(checkout, "dist", binFile), binary)
    symlinkSync(path.join(checkout, "extension"), extension)
  }
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TABSMITH_PORT: "1",
    TABSMITH_DATA_DIR: path.dirname(extension),
    TABSMITH_INSTALL_DIR: path.dirname(binary),
    TABSMITH_RELEASE_BASE_URL: mirror,
  }
  const run = async (...args: string[]) => {
    const child = spawnCli(["update", ...args], env)
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { out, err, code }
  }
  const isUntouched = () =>
    (process.platform === "win32"
      ? lstatSync(binary).isFile() && lstatSync(extension).isDirectory()
      : lstatSync(binary).isSymbolicLink() && lstatSync(extension).isSymbolicLink()) &&
    readdirSync(path.dirname(binary)).length === 1 &&
    readdirSync(path.dirname(extension)).length === 1
  return { home, checkout, binary, extension, env, run, isUntouched }
}

const extensionVersion = (dir: string): unknown =>
  JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")).version

describe("tabsmith update", () => {
  test("--check names the newer release and installs nothing", async () => {
    const box = sandbox(serveRelease())
    const [text, json] = await Promise.all([box.run("--check"), box.run("--check", "--json")])
    expect(text.code).toBe(0)
    expect(text.out).toContain(`tabsmith ${VERSION} -> ${NEXT} is available`)
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      current: VERSION,
      latest: NEXT,
      updateAvailable: true,
      source: "checkout",
      updated: false,
    })
    expect(box.isUntouched()).toBe(true)
  })

  test("says so when the installed version is the latest", async () => {
    const box = sandbox(serveRelease({ version: VERSION }))
    const { code, out } = await box.run("--check")
    expect([code, out]).toEqual([0, `tabsmith ${VERSION} is up to date\n`])
  })

  test("leaves a source checkout alone without --force", async () => {
    const box = sandbox(serveRelease())
    const { code, err } = await box.run()
    expect(code).toBe(1)
    expect(err).toContain("git pull && ./scripts/install.sh")
    expect(box.isUntouched()).toBe(true)
  })

  test("--force replaces the links and keeps the checkout they pointed to", async () => {
    const box = sandbox(serveRelease())
    const { code, out, err } = await box.run("--force")
    expect([code, err]).toEqual([0, ""])
    expect(out).toContain(`updated tabsmith ${VERSION} -> ${NEXT} (${box.binary})`)
    expect(lstatSync(box.binary).isFile()).toBe(true)
    expect(Bun.spawnSync([box.binary, "--version"]).stdout.toString()).toBe(`${NEXT}\n`)
    expect(lstatSync(box.extension).isDirectory()).toBe(true)
    expect(extensionVersion(box.extension)).toBe(NEXT)
    expect(extensionVersion(path.join(box.checkout, "extension"))).toBe("0.0.1")
    expect(existsSync(path.join(box.checkout, "dist", binaryName()))).toBe(true)
    expect(readdirSync(path.dirname(box.binary))).toEqual([binaryName()])
    expect(readdirSync(path.dirname(box.extension))).toEqual(["extension"])
  })

  test("replaces a dangling extension link", async () => {
    const box = sandbox(serveRelease())
    rmSync(path.join(box.checkout, "extension"), { recursive: true })
    expect((await box.run("--force")).code).toBe(0)
    expect(extensionVersion(box.extension)).toBe(NEXT)
  })

  test("refuses a download whose checksum or version is wrong", async () => {
    const tampered = sandbox(serveRelease({ sha256: "0".repeat(64) }))
    const mislabeled = sandbox(serveRelease({ reports: "98.0.0" }))
    const [first, second] = await Promise.all([
      tampered.run("--force", "--json"),
      mislabeled.run("--force"),
    ])
    expect(first.code).toBe(1)
    expect(JSON.parse(first.out).error).toContain("checksum mismatch")
    expect(second.code).toBe(1)
    expect(second.err).toContain("reports 98.0.0, not 99.0.0")
    expect([tampered.isUntouched(), mislabeled.isUntouched()]).toEqual([true, true])
  })

  test("--version installs that release and no other", async () => {
    const box = sandbox(serveRelease({ version: "0.0.9" }))
    const other = await box.run("--version", "0.0.8", "--force")
    expect(other.code).toBe(1)
    expect(other.err).toContain("asked for 0.0.8")
    expect((await box.run("--version", "../../evil", "--force")).err).toContain("invalid version")
    expect(box.isUntouched()).toBe(true)
    expect((await box.run("--version", "v0.0.9", "--force")).code).toBe(0)
    expect(extensionVersion(box.extension)).toBe("0.0.9")
  })

  test("reloads connected browsers and names a daemon it cannot restart", async () => {
    const box = sandbox(serveRelease())
    const { port, env, run } = await startDaemon([A])
    const before = await authenticate(port, A)
    const install = {
      HOME: box.home,
      TABSMITH_INSTALL_DIR: box.env.TABSMITH_INSTALL_DIR,
      TABSMITH_RELEASE_BASE_URL: box.env.TABSMITH_RELEASE_BASE_URL,
    }
    const updating = run(["update", "--force", "--json"], install)
    await before.waitFor((msg) => msg.method === "extension.reload")
    before.close()
    await before.closed
    await Bun.sleep(500)
    const after = await authenticate(port, A, NEXT)
    const { code, out, err } = await updating
    expect(code).toBe(0)
    expect(JSON.parse(out)).toMatchObject({
      updated: true,
      daemonRestarted: false,
      reloaded: ["a"],
    })
    expect(err).toMatch(/the daemon \(pid \d+\) still runs the old version/)
    expect(extensionVersion(path.join(String(env.TABSMITH_DATA_DIR), "extension"))).toBe(NEXT)

    const quiet = await run(["update", "--force", "--no-restart", "--json"], install)
    expect([quiet.code, quiet.err]).toEqual([0, ""])
    expect(after.requests()).toEqual([])
  })
})

describe("update helpers", () => {
  test("maps platforms to release builds, and Rosetta to Apple silicon", () => {
    expect(releaseTarget("darwin", "arm64", false)).toBe("darwin-arm64")
    expect(releaseTarget("darwin", "x64", false)).toBe("darwin-x64")
    expect(releaseTarget("darwin", "x64", true)).toBe("darwin-arm64")
    expect(releaseTarget("linux", "x64", false)).toBe("linux-x86_64")
    expect(releaseTarget("linux", "arm64", false)).toBe("linux-aarch64")
    expect(releaseTarget("win32", "x64", false)).toBe("windows-x64")
    expect(releaseTarget("win32", "arm64", false)).toBe("windows-arm64")
    expect(() => releaseTarget("freebsd", "x64", false)).toThrow("no tabsmith release for freebsd")
  })

  test("replaceBinary renames old Windows binary aside, cleans stale backups, and rolls back on failure", async () => {
    const dir = tempDir()
    const target = path.join(dir, "tabsmith.exe")
    const source = path.join(dir, "tabsmith-new.exe")
    const stale = path.join(dir, "tabsmith.exe.deadbeef.old")
    writeFileSync(target, "old-binary")
    writeFileSync(source, "new-binary")
    writeFileSync(stale, "stale-binary")

    await replaceBinary(source, target, "win32")
    expect(readFileSync(target, "utf8")).toBe("new-binary")
    expect(existsSync(stale)).toBe(false)
    expect(readdirSync(dir)).toEqual(["tabsmith.exe"])

    await expect(replaceBinary(path.join(dir, "missing.exe"), target, "win32")).rejects.toThrow()
    expect(readFileSync(target, "utf8")).toBe("new-binary")
  })

  test("installRelease unpacks zip archives as well as tarballs", async () => {
    const mirror = serveRelease({ zip: true })
    const manifest: {
      readonly version: string
      readonly assets: Record<string, { readonly file: string; readonly sha256: string }>
    } = await (await fetch(`${mirror}/latest.json`)).json()
    const asset = manifest.assets[TARGET]
    if (!asset) {
      throw new Error(`missing asset for ${TARGET}`)
    }
    const dir = tempDir()
    const install = {
      checkout: undefined,
      binary: path.join(dir, "bin", binaryName()),
      extension: path.join(dir, "data", "extension"),
    }
    await installRelease(
      { version: manifest.version, url: `${mirror}/${asset.file}`, sha256: asset.sha256 },
      install,
    )
    expect(extensionVersion(install.extension)).toBe(NEXT)
    expect(Bun.spawnSync([install.binary, "--version"]).stdout.toString().trim()).toBe(NEXT)
  })

  test("orders versions by SemVer", () => {
    expect(isNewer("0.10.0", "0.9.0")).toBe(true)
    expect(isNewer("0.5.0", "0.5.0-rc.1")).toBe(true)
    expect(isNewer("0.5.0-rc.1", "0.5.0")).toBe(false)
    expect(isNewer("0.5.0", "0.5.0")).toBe(false)
  })

  test("rejects a manifest with a bad version, file name, or checksum", () => {
    const manifest = (version: unknown, file: unknown, sha256: unknown) =>
      JSON.stringify({ version, assets: { t: { file, sha256 } } })
    const sha = "A".repeat(64)
    expect(parseManifest(manifest("1.2.3", "a.tar.gz", sha), "t").sha256).toBe("a".repeat(64))
    expect(() => parseManifest(manifest("1/../2", "a.tar.gz", sha), "t")).toThrow("version")
    expect(() => parseManifest(manifest("1.2.3", "../a", sha), "t")).toThrow("file name")
    expect(() => parseManifest(manifest("1.2.3", "a.tar.gz", "abc"), "t")).toThrow("checksum")
    expect(() => parseManifest(manifest("1.2.3", "a.tar.gz", sha), "u")).toThrow("no build for u")
  })

  test("tells a release install from a source checkout", () => {
    const { checkout, home } = sandbox("")
    const released = path.join(home, "opt", binaryName())
    writeProgram(released, NEXT)
    if (process.platform === "win32") {
      expect(currentInstall(released, "/$bunfs/root")).toMatchObject({
        checkout: undefined,
        binary: released,
      })
    } else {
      const link = path.join(home, "link")
      symlinkSync(released, link)
      expect(currentInstall(link, "/$bunfs/root")).toMatchObject({
        checkout: undefined,
        binary: released,
      })
    }
    mkdirSync(path.join(checkout, "src"))
    writeFileSync(path.join(checkout, "src", "cli.ts"), "")
    expect(currentInstall(path.join(checkout, "dist", binaryName()), "/$bunfs/root").checkout).toBe(
      checkout,
    )
  })

  test("only claims a managed service that runs the updated binary", () => {
    const { binary, checkout, home } = sandbox("")
    const other = path.join(home, "other", binaryName())
    writeProgram(other, NEXT)
    const launchdPlan = {
      ...servicePlan({ backend: "launchd", program: [binary, "daemon"], environment: {} }),
      plistPath: path.join(home, "service.plist"),
    }
    expect(serviceRuns(launchdPlan, binary)).toBe(false)
    writeFileSync(launchdPlan.plistPath, plist(launchdPlan))
    expect(serviceRuns(launchdPlan, binary)).toBe(true)
    if (process.platform !== "win32") {
      expect(serviceRuns(launchdPlan, path.join(checkout, "dist", binaryName()))).toBe(true)
    }
    expect(serviceRuns(launchdPlan, other)).toBe(false)

    const systemdPath = path.join(home, "tabsmith.service")
    const systemdPlan = {
      ...servicePlan({ backend: "systemd", program: [binary, "daemon"], environment: {} }),
      configPath: systemdPath,
    }
    expect(serviceRuns(systemdPlan, binary)).toBe(false)
    writeSystemdUnit(systemdPath, systemdUnit(systemdPlan))
    expect(serviceRuns(systemdPlan, binary)).toBe(true)
    expect(serviceRuns(systemdPlan, other)).toBe(false)

    const winXmlPath = path.join(home, "tabsmith-task.xml")
    const winPlan = {
      ...servicePlan({ backend: "windows", program: [binary, "daemon"], environment: {} }),
      configPath: winXmlPath,
    }
    expect(serviceRuns(winPlan, binary)).toBe(false)
    writeWindowsTaskXml(winXmlPath, windowsTaskXml({ program: winPlan.program, userId: "PC\\u" }))
    expect(serviceRuns(winPlan, binary)).toBe(true)
    expect(serviceRuns(winPlan, other)).toBe(false)
  })
})
