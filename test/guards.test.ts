import { describe, expect, test } from "bun:test"
import {
  checkBrand,
  checkCeilings,
  checkCliSurface,
  checkComments,
  checkDependenciesBoundary,
  checkLoopback,
  checkStdout,
  checkUnsafePatterns,
  checkVersion,
  MAX_RUNTIME_DEPENDENCIES,
  MAX_SOURCE_LINES,
  REQUIRED_CLI_COMMANDS,
} from "../scripts/guards.ts"

const cliWithAllCommands = () =>
  `console.log('x')\n${REQUIRED_CLI_COMMANDS.map((cmd) => `case "${cmd}":`).join("\n")}`

const base = (): Map<string, string> =>
  new Map([
    ["src/bridge.ts", 'hostname: "127.0.0.1"\nurl.pathname === "/ws"\ntimingSafeEqual(a, b)\n'],
    ["src/channel.ts", "console.error('x')\n"],
    ["src/config.ts", "export const x = 1\n"],
    ["src/discovery.ts", "export const x = 1\n"],
    ["src/runtime.ts", "console.error('x')\n"],
    ["src/storage.ts", "writeFile(file, data, { mode: 0o600 })\n"],
    ["src/tools.ts", "export const x = 1\n"],
    ["src/cli.ts", cliWithAllCommands()],
    ["bunfig.toml", "[install]\nminimumReleaseAge = 604800\n"],
    [
      "extension/manifest.json",
      JSON.stringify({
        manifest_version: 3,
        name: "Tabsmith Browser Bridge",
        permissions: ["tabs"],
        background: { service_worker: "background.js", type: "module" },
        icons: {
          "16": "icons/icon-16.png",
          "32": "icons/icon-32.png",
          "48": "icons/icon-48.png",
          "128": "icons/icon-128.png",
        },
      }),
    ],
    ["extension/icons/icon-16.png", ""],
    ["extension/icons/icon-32.png", ""],
    ["extension/icons/icon-48.png", ""],
    ["extension/icons/icon-128.png", ""],
    ["extension/background.js", "const name = 'tabsmith'\n"],
  ])

const withFile = (file: string, content: string) => {
  const files = base()
  files.set(file, content)
  return files
}

describe("guards", () => {
  test("loopback requires the loopback bind and rejects wildcard binds", () => {
    expect(checkLoopback(base()).ok).toBe(true)
    expect(checkLoopback(withFile("src/bridge.ts", 'hostname: "0.0.0.0"')).ok).toBe(false)
  })

  test("stdout reserves stdout for CLI modules", () => {
    expect(checkStdout(base()).ok).toBe(true)
    expect(checkStdout(withFile("src/runtime.ts", "console.log('x')\nconsole.error('y')")).ok).toBe(
      false,
    )
  })

  test("banned schema and MCP libraries are refused", () => {
    expect(checkDependenciesBoundary(base()).ok).toBe(true)
    expect(checkDependenciesBoundary(withFile("src/bridge.ts", 'import { z } from "zod"')).ok).toBe(
      false,
    )
    expect(
      checkDependenciesBoundary(
        withFile("src/runtime.ts", 'import { McpServer } from "@modelcontextprotocol/sdk"'),
      ).ok,
    ).toBe(false)
  })

  test("unsafe patterns are refused across src and extension", () => {
    expect(checkUnsafePatterns(base()).ok).toBe(true)
    expect(checkUnsafePatterns(withFile("src/tools.ts", "const x: any = 1")).ok).toBe(false)
    expect(checkUnsafePatterns(withFile("src/tools.ts", "value as unknown as string")).ok).toBe(
      false,
    )
    expect(checkUnsafePatterns(withFile("extension/tabs.js", "try { a() } catch {}")).ok).toBe(
      false,
    )
  })

  test("comments are refused (GEN-CS-001)", () => {
    expect(checkComments(base()).ok).toBe(true)
    expect(checkComments(withFile("src/tools.ts", "// explanation")).ok).toBe(false)
    expect(checkComments(withFile("extension/background.js", "/* block */")).ok).toBe(false)
  })

  test("ceilings fail over line limit, dependency limit, lifecycle scripts, or missing bunfig release age", () => {
    const long = `${"x\n".repeat(MAX_SOURCE_LINES + 1)}`
    const withBlankPadding = `${"x\n\n".repeat(MAX_SOURCE_LINES)}`
    const atLimit = Array.from({ length: MAX_RUNTIME_DEPENDENCIES }, (_, i) => `dep-${i}`)
    const overLimit = [...atLimit, "extra"]
    expect(checkCeilings(base(), atLimit).ok).toBe(true)
    expect(checkCeilings(base(), overLimit).ok).toBe(false)
    expect(checkCeilings(withFile("src/tools.ts", withBlankPadding), atLimit).ok).toBe(true)
    expect(checkCeilings(withFile("src/tools.ts", long), atLimit).ok).toBe(false)
    expect(
      checkCeilings(
        withFile("package.json", JSON.stringify({ scripts: { postinstall: "echo bad" } })),
        ["effect"],
      ).ok,
    ).toBe(false)
    expect(checkCeilings(withFile("bunfig.toml", "[install]\n"), ["effect"]).ok).toBe(false)
  })

  test("cli surface requires every command", () => {
    expect(checkCliSurface(base()).ok).toBe(true)
    expect(checkCliSurface(withFile("src/cli.ts", 'case "status":')).ok).toBe(false)
  })

  test("brand requires MV3, Tabsmith manifest, tabs permission, and icons", () => {
    expect(checkBrand(base()).ok).toBe(true)
    const files = base()
    const manifest = JSON.parse(files.get("extension/manifest.json") ?? "{}")
    manifest.name = "Old Name"
    files.set("extension/manifest.json", JSON.stringify(manifest))
    expect(checkBrand(files).ok).toBe(false)
    const missingIcon = base()
    missingIcon.delete("extension/icons/icon-16.png")
    expect(checkBrand(missingIcon).ok).toBe(false)
  })

  test("version keeps package.json and the manifest in step", () => {
    const files = (pkg: string, version: string, name: string) =>
      new Map([
        ["package.json", JSON.stringify({ version: pkg })],
        ["extension/manifest.json", JSON.stringify({ version, version_name: name })],
      ])
    expect(checkVersion(files("0.4.0-rc.1", "0.4.0", "0.4.0-rc.1")).ok).toBe(true)
    expect(checkVersion(files("0.4.0", "0.4.0", "0.4.0")).ok).toBe(true)
    expect(checkVersion(files("0.4.0-beta.1", "0.4.0", "0.4.0-beta.1")).ok).toBe(true)
    expect(checkVersion(files("0.4.0-rc.1", "0.4.0.1", "0.4.0-rc.1")).ok).toBe(false)
    expect(checkVersion(files("0.4.0-rc.2", "0.4.0", "0.4.0-rc.1")).ok).toBe(false)
    expect(checkVersion(files("0.4", "0.4.0", "0.4")).ok).toBe(false)
  })
})
