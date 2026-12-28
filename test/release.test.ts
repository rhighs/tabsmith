import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  bumpManifest,
  bumpPackage,
  checkTag,
  isSemver,
  manifestVersions,
  packageVersion,
  RELEASE_FILES,
} from "../scripts/release-prepare.ts"
import { binaryName } from "../src/config.ts"

describe("release build", () => {
  test("the binary ignores bunfig.toml and .env in the folder it runs from", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tabsmith-build-"))
    try {
      const bin = path.join(dir, binaryName())
      const build = Bun.spawnSync(["bun", "run", "build", "--outfile", bin])
      expect(build.exitCode).toBe(0)
      writeFileSync(path.join(dir, "bunfig.toml"), 'preload = ["./planted.ts"]\n')
      writeFileSync(path.join(dir, "planted.ts"), 'console.log("planted code ran")\n')
      writeFileSync(path.join(dir, ".env"), "TABSMITH_DATA_DIR=/planted\n")
      const { TABSMITH_DATA_DIR: _, ...env } = process.env
      const res = Bun.spawnSync([bin, "extension-path"], { cwd: dir, env })
      expect(res.exitCode).toBe(0)
      expect(res.stdout.toString()).not.toContain("planted")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("release-prepare", () => {
  test("isSemver accepts standard semver and rejects invalid forms", () => {
    expect(isSemver("0.4.0")).toBe(true)
    expect(isSemver("1.2.3-rc.1")).toBe(true)
    expect(isSemver("1.0.0-alpha.1+build.42")).toBe(true)
    for (const bad of ["v0.4.0", "0.4", "01.0.0", "x", ""]) {
      expect(isSemver(bad)).toBe(false)
    }
  })

  test("bumpPackage and bumpManifest keep core version and version_name aligned", () => {
    const pkg = JSON.stringify({ name: "tabsmith", version: "0.4.0-rc.1" }, null, 2)
    const manifest = JSON.stringify(
      {
        manifest_version: 3,
        name: "Tabsmith Browser Bridge",
        version: "0.4.0",
        version_name: "0.4.0-rc.1",
      },
      null,
      2,
    )

    const nextPkg = bumpPackage(pkg, "0.5.0")
    expect(packageVersion(nextPkg)).toBe("0.5.0")

    const nextManifest = bumpManifest(manifest, "0.5.0-beta.2")
    expect(manifestVersions(nextManifest)).toEqual({
      version: "0.5.0",
      versionName: "0.5.0-beta.2",
    })
  })

  test("checkTag catches version drift between tag, package.json, and manifest", () => {
    expect(checkTag("v0.5.0", "0.5.0", { version: "0.5.0", versionName: "0.5.0" })).toEqual([])
    expect(
      checkTag("v0.5.0", "0.5.0", { version: "0.4.0", versionName: "0.5.0" }).length,
    ).toBeGreaterThan(0)
    expect(
      checkTag("v0.5.0", "0.4.0", { version: "0.5.0", versionName: "0.5.0" }).length,
    ).toBeGreaterThan(0)
    expect(
      checkTag("v999.0.0", "0.5.0", { version: "0.5.0", versionName: "0.5.0" }).length,
    ).toBeGreaterThan(0)
  })

  test("real manifests match and --check-tag CLI enforces tag alignment", () => {
    const pkgVer = packageVersion(readFileSync("package.json", "utf8"))
    const manifest = manifestVersions(readFileSync("extension/manifest.json", "utf8"))
    expect(RELEASE_FILES).toContain("package.json")
    expect(RELEASE_FILES).toContain("extension/manifest.json")
    expect(checkTag(`v${pkgVer}`, pkgVer, manifest)).toEqual([])

    const cur = Bun.spawnSync(["bun", "run", "scripts/release-prepare.ts", "--current"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(cur.exitCode).toBe(0)
    expect(cur.stdout.toString().trim()).toBe(pkgVer)

    const ok = Bun.spawnSync(
      ["bun", "run", "scripts/release-prepare.ts", "--check-tag", `v${pkgVer}`],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(ok.exitCode).toBe(0)

    const bad = Bun.spawnSync(
      ["bun", "run", "scripts/release-prepare.ts", "--check-tag", "v999.0.0"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(bad.exitCode).toBe(1)
    expect(bad.stderr.toString()).toContain("v999.0.0")
  })
})
