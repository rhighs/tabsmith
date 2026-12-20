import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { plist, SERVICE_LABEL, servicePlan, writePlist } from "../src/service.ts"

const envKeys: string[] = []
const dirs: string[] = []

const withEnv = (key: string, value: string) => {
  envKeys.push(key)
  process.env[key] = value
}

afterEach(() => {
  for (const key of envKeys.splice(0)) {
    delete process.env[key]
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("launchd service", () => {
  test("the plan targets the LaunchAgent domain with daemon program", () => {
    const plan = servicePlan({ program: ["/tmp/tabsmith", "daemon"], environment: {} })
    expect(plan.label).toBe(SERVICE_LABEL)
    expect(plan.plistPath.endsWith(`${SERVICE_LABEL}.plist`)).toBe(true)
    expect(plan.stdoutPath.startsWith("/")).toBe(true)
    expect(plan.stderrPath.startsWith("/")).toBe(true)
    expect(plan.program).toEqual(["/tmp/tabsmith", "daemon"])
  })

  test("the plan captures TABSMITH_* overrides", () => {
    withEnv("TABSMITH_PORT", "47999")
    const plan = servicePlan()
    expect(plan.environment.TABSMITH_PORT).toBe("47999")
    expect(Object.keys(plan.environment).every((key) => key.startsWith("TABSMITH_"))).toBe(true)
  })

  test("the plist emits valid <key>/<string> entries for TABSMITH_* env vars", () => {
    const plan = servicePlan({
      program: ["/tmp/dir with space/tabsmith", "&", "daemon"],
      environment: { TABSMITH_PORT: "47389", TABSMITH_UPLOAD_DIRS: "/tmp/a>b" },
    })
    const xml = plist(plan)
    expect(xml.trimStart().startsWith("<?xml")).toBe(true)
    expect(xml).toContain("<string>com.superaligned.tabsmith</string>")
    expect(xml).toContain("KeepAlive</key>\n    <true/>")
    expect(xml).toContain("<string>/tmp/dir with space/tabsmith</string>")
    expect(xml).toContain("<key>TABSMITH_PORT</key>\n      <string>47389</string>")
    expect(xml).toContain("<key>TABSMITH_UPLOAD_DIRS</key>\n      <string>/tmp/a&gt;b</string>")
    expect(xml).toContain("&amp;")
    for (const key of ["Label", "ProgramArguments", "EnvironmentVariables", "StandardErrorPath"]) {
      expect(xml).toContain(`<key>${key}</key>`)
    }
  })

  test("writePlist writes atomically and passes plutil -lint on macOS", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tabsmith-plist-"))
    dirs.push(dir)
    const plistPath = path.join(dir, "LaunchAgents", `${SERVICE_LABEL}.plist`)
    const plan = {
      ...servicePlan({
        program: ["/tmp/tabsmith", "daemon"],
        environment: { TABSMITH_PORT: "47389" },
      }),
      plistPath,
      stdoutPath: path.join(dir, "Logs", "out.log"),
      stderrPath: path.join(dir, "Logs", "err.log"),
    }
    writePlist(plan)
    const written = readFileSync(plistPath, "utf8")
    expect(written).toContain("<key>TABSMITH_PORT</key>")
    if (process.platform === "darwin") {
      const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", plistPath], {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(lint.exitCode).toBe(0)
    }
  })
})
