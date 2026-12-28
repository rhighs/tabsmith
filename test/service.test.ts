import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyDaemonEnvFile } from "../src/runtime.ts"
import { plist, SERVICE_LABEL, serviceBackend, servicePlan, writePlist } from "../src/service.ts"
import {
  parseSystemdShow,
  SYSTEMD_UNIT_NAME,
  systemdExecProgram,
  systemdServiceRuns,
  systemdUnit,
  systemdUnitPath,
  writeSystemdUnit,
} from "../src/service-linux.ts"
import {
  parseWindowsTaskState,
  readWindowsTaskXml,
  WINDOWS_TASK_NAME,
  windowsTaskProgram,
  windowsTaskRuns,
  windowsTaskXml,
  writeWindowsEnvFile,
  writeWindowsTaskXml,
} from "../src/service-windows.ts"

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

describe("service backends", () => {
  test("maps darwin, linux, and win32 to launchd, systemd, and windows", () => {
    expect(serviceBackend("darwin")).toBe("launchd")
    expect(serviceBackend("linux")).toBe("systemd")
    expect(serviceBackend("win32")).toBe("windows")
    expect(serviceBackend("freebsd")).toBe("unsupported")
  })
})

describe("launchd service", () => {
  test("the plan targets the LaunchAgent domain with daemon program", () => {
    const plan = servicePlan({
      backend: "launchd",
      program: ["/tmp/tabsmith", "daemon"],
      environment: {},
    })
    expect(plan.backend).toBe("launchd")
    expect(plan.label).toBe(SERVICE_LABEL)
    expect(plan.plistPath.endsWith(`${SERVICE_LABEL}.plist`)).toBe(true)
    expect(path.isAbsolute(plan.stdoutPath)).toBe(true)
    expect(path.isAbsolute(plan.stderrPath)).toBe(true)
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
      backend: "launchd",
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
        backend: "launchd",
        program: ["/tmp/tabsmith", "daemon"],
        environment: { TABSMITH_PORT: "47389" },
      }),
      plistPath,
      configPath: plistPath,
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

describe("systemd user service", () => {
  test("resolves the unit path under XDG_CONFIG_HOME or ~/.config", () => {
    expect(systemdUnitPath({ XDG_CONFIG_HOME: "/xdg/cfg" }, "/home/alice")).toBe(
      path.join("/xdg/cfg", "systemd", "user", SYSTEMD_UNIT_NAME),
    )
    expect(systemdUnitPath({}, "/home/alice")).toBe(
      path.join("/home/alice", ".config", "systemd", "user", SYSTEMD_UNIT_NAME),
    )
  })

  test("emits a systemd unit with escaped ExecStart and TABSMITH_* env vars", () => {
    const unit = systemdUnit({
      program: ["/opt/my app/100%/tabsmith", "daemon"],
      environment: { TABSMITH_PORT: "47999", TABSMITH_UPLOAD_DIRS: "/tmp/a%b" },
    })
    expect(unit).toContain("[Unit]\nDescription=Tabsmith Browser Bridge Daemon")
    expect(unit).toContain('ExecStart="/opt/my app/100%%/tabsmith" daemon')
    expect(unit).toContain('Environment="TABSMITH_PORT=47999"')
    expect(unit).toContain('Environment="TABSMITH_UPLOAD_DIRS=/tmp/a%%b"')
    expect(unit).toContain("Restart=always")
    expect(unit).toContain("WantedBy=default.target")
    expect(systemdExecProgram(unit)).toBe("/opt/my app/100%/tabsmith")
  })

  test("parses systemctl show output into ServiceStatus", () => {
    expect(
      parseSystemdShow("MainPID=4242\nLoadState=loaded\nActiveState=active\nSubState=running\n"),
    ).toEqual({ loaded: true, state: "running", pid: 4242 })
    expect(
      parseSystemdShow("MainPID=0\nLoadState=loaded\nActiveState=inactive\nSubState=dead\n"),
    ).toEqual({ loaded: true, state: "stopped", pid: undefined })
    expect(
      parseSystemdShow("MainPID=0\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n"),
    ).toEqual({ loaded: false, state: "not loaded", pid: undefined })
  })

  test("systemdServiceRuns matches only the installed binary", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tabsmith-systemd-"))
    dirs.push(dir)
    const bin = path.join(dir, "tabsmith")
    const other = path.join(dir, "other")
    writeFileSync(bin, "bin")
    writeFileSync(other, "other")
    const unitPath = path.join(dir, SYSTEMD_UNIT_NAME)
    writeSystemdUnit(unitPath, systemdUnit({ program: [bin, "daemon"], environment: {} }))
    expect(systemdServiceRuns(unitPath, bin)).toBe(true)
    expect(systemdServiceRuns(unitPath, other)).toBe(false)
  })
})

describe("windows logon task service", () => {
  test("emits headless Task Scheduler XML with user logon trigger and no time limit", () => {
    const xml = windowsTaskXml({
      program: ["C:\\Users\\rob\\.local\\bin\\tabsmith.exe", "daemon"],
      userId: "WORKSTATION\\rob",
      envFile: "C:\\Users\\rob\\.local\\share\\tabsmith\\service\\env.json",
    })
    expect(xml).toContain('encoding="UTF-16"')
    expect(xml).toContain("<LogonTrigger>")
    expect(xml).toContain("<UserId>WORKSTATION\\rob</UserId>")
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>")
    expect(xml).toContain("<Hidden>true</Hidden>")
    expect(xml).toContain("<Command>C:\\Windows\\System32\\conhost.exe</Command>")
    expect(xml).toContain("--headless")
    expect(xml).toContain("--env-file")
    expect(windowsTaskProgram(xml)).toBe("C:\\Users\\rob\\.local\\bin\\tabsmith.exe")
  })

  test("writes UTF-16LE BOM XML, matches binary, and loads TABSMITH_* env file safely", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tabsmith-win-svc-"))
    dirs.push(dir)
    const bin = path.join(dir, "dir with space", "tabsmith.exe")
    const other = path.join(dir, "other.exe")
    const xmlPath = path.join(dir, "task.xml")
    const envPath = path.join(dir, "env.json")
    mkdirSync(path.dirname(bin), { recursive: true })
    writeFileSync(bin, "exe")
    writeFileSync(other, "other")

    const writtenEnv = writeWindowsEnvFile(envPath, {
      TABSMITH_TEST_ENV_ONE: "alpha",
      IGNORED_KEY: "nope",
    })
    expect(writtenEnv).toBe(envPath)
    writeWindowsTaskXml(
      xmlPath,
      windowsTaskXml({
        program: [bin, "daemon"],
        userId: "PC\\rob",
        envFile: writtenEnv,
      }),
    )
    const bytes = readFileSync(xmlPath)
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe])
    expect(windowsTaskProgram(readWindowsTaskXml(xmlPath))).toBe(bin)
    expect(windowsTaskRuns(xmlPath, bin)).toBe(true)
    expect(windowsTaskRuns(xmlPath, other)).toBe(false)

    envKeys.push("TABSMITH_TEST_ENV_ONE")
    applyDaemonEnvFile(envPath)
    expect(process.env.TABSMITH_TEST_ENV_ONE).toBe("alpha")
    expect(process.env.IGNORED_KEY).toBeUndefined()
  })

  test("parses PowerShell ScheduledTask states", () => {
    expect(WINDOWS_TASK_NAME).toBe("Tabsmith")
    expect(parseWindowsTaskState("Running\r\n")).toEqual({ loaded: true, state: "running" })
    expect(parseWindowsTaskState("Ready")).toEqual({ loaded: true, state: "stopped" })
    expect(parseWindowsTaskState("Queued")).toEqual({ loaded: true, state: "starting" })
    expect(parseWindowsTaskState("Disabled")).toEqual({ loaded: true, state: "disabled" })
    expect(parseWindowsTaskState("")).toEqual({ loaded: false, state: "not loaded" })
  })
})
