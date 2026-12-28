import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { APP_ID } from "./config.ts"

type SystemdCommandResult = {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

type SystemdStatus = {
  readonly loaded: boolean
  readonly state: string
  readonly pid: number | undefined
}

export const SYSTEMD_UNIT_NAME = `${APP_ID}.service`

export const systemdUnitPath = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = os.homedir(),
): string => {
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config")
  return path.join(configHome, "systemd", "user", SYSTEMD_UNIT_NAME)
}

const escapeSpecifiers = (value: string): string => value.replaceAll("%", "%%")

const escapeSystemdArg = (value: string): string => {
  const safe = escapeSpecifiers(value)
  if (safe.length > 0 && !/[\s"'\\;]/.test(safe)) {
    return safe
  }
  const escaped = safe.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
  return `"${escaped}"`
}

const escapeSystemdEnv = (key: string, value: string): string => {
  const escaped = escapeSpecifiers(`${key}=${value}`)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
  return `"${escaped}"`
}

export const systemdUnit = (plan: {
  readonly program: readonly string[]
  readonly environment: Readonly<Record<string, string>>
}): string => {
  const execStart = plan.program.map(escapeSystemdArg).join(" ")
  const envLines = Object.entries(plan.environment).map(
    ([key, value]) => `Environment=${escapeSystemdEnv(key, value)}`,
  )
  return [
    "[Unit]",
    "Description=Tabsmith Browser Bridge Daemon",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    ...envLines,
    "Restart=always",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
}

export const writeSystemdUnit = (unitPath: string, content: string): void => {
  const dir = path.dirname(unitPath)
  mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(unitPath)}.${randomBytes(6).toString("hex")}.tmp`)
  writeFileSync(temp, content, "utf8")
  renameSync(temp, unitPath)
}

const removeSystemdUnit = (unitPath: string): void => {
  if (existsSync(unitPath)) {
    unlinkSync(unitPath)
  }
}

const unquoteSystemdFirstArg = (raw: string): string => {
  const trimmed = raw.trimStart()
  if (trimmed.length === 0) {
    return ""
  }
  if (trimmed.startsWith('"')) {
    let out = ""
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]
      if (ch === "\\" && i + 1 < trimmed.length) {
        out += trimmed[i + 1]
        i += 1
        continue
      }
      if (ch === '"') {
        break
      }
      out += ch
    }
    return out.replaceAll("%%", "%")
  }
  const token = trimmed.split(/\s+/, 1)[0] ?? ""
  return token.replaceAll("%%", "%")
}

export const systemdExecProgram = (unitContent: string): string | undefined => {
  const match = /^ExecStart=(.+)$/m.exec(unitContent)
  if (!match?.[1]) {
    return undefined
  }
  const program = unquoteSystemdFirstArg(match[1])
  return program.length > 0 ? program : undefined
}

export const systemdServiceRuns = (unitPath: string, binary: string): boolean => {
  if (!existsSync(unitPath)) {
    return false
  }
  const program = systemdExecProgram(readFileSync(unitPath, "utf8"))
  if (!program || !existsSync(program) || !existsSync(binary)) {
    return false
  }
  return realpathSync(program) === realpathSync(binary)
}

const runSystemctl = (args: readonly string[]): SystemdCommandResult => {
  const result = Bun.spawnSync(["systemctl", "--user", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const decode = (value: Uint8Array | undefined): string =>
    value === undefined ? "" : new TextDecoder().decode(value)
  return {
    ok: result.exitCode === 0,
    stdout: decode(result.stdout).trim(),
    stderr: decode(result.stderr).trim(),
  }
}

export const parseSystemdShow = (output: string): SystemdStatus => {
  const props = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const idx = line.indexOf("=")
    if (idx > 0) {
      props.set(line.slice(0, idx), line.slice(idx + 1))
    }
  }
  const loadState = props.get("LoadState") ?? ""
  const activeState = props.get("ActiveState") ?? ""
  const subState = props.get("SubState") ?? ""
  const loaded = loadState === "loaded"
  const state = !loaded
    ? "not loaded"
    : activeState === "active" && subState === "running"
      ? "running"
      : activeState === "inactive"
        ? "stopped"
        : activeState || "unknown"
  const rawPid = Number(props.get("MainPID"))
  const pid = loaded && Number.isFinite(rawPid) && rawPid > 0 ? rawPid : undefined
  return { loaded, state, pid }
}

export const systemdStatus = (): SystemdStatus => {
  const result = runSystemctl([
    "show",
    SYSTEMD_UNIT_NAME,
    "--property=LoadState,ActiveState,SubState,MainPID",
    "--no-pager",
  ])
  if (!result.ok) {
    return { loaded: false, state: "not loaded", pid: undefined }
  }
  return parseSystemdShow(result.stdout)
}

export const systemdInstall = (
  unitPath: string,
  plan: {
    readonly program: readonly string[]
    readonly environment: Readonly<Record<string, string>>
  },
): SystemdCommandResult => {
  writeSystemdUnit(unitPath, systemdUnit(plan))
  const reloaded = runSystemctl(["daemon-reload"])
  if (!reloaded.ok) {
    return reloaded
  }
  const enabled = runSystemctl(["enable", SYSTEMD_UNIT_NAME])
  if (!enabled.ok) {
    return enabled
  }
  return runSystemctl(["restart", SYSTEMD_UNIT_NAME])
}

export const systemdStart = (unitPath: string): SystemdCommandResult => {
  if (!existsSync(unitPath)) {
    return {
      ok: false,
      stdout: "",
      stderr: "no systemd user service installed; run tabsmith service install first",
    }
  }
  return runSystemctl(["start", SYSTEMD_UNIT_NAME])
}

export const systemdRestart = (unitPath: string): SystemdCommandResult => {
  if (!existsSync(unitPath)) {
    return {
      ok: false,
      stdout: "",
      stderr: "no systemd user service installed; run tabsmith service install first",
    }
  }
  const reloaded = runSystemctl(["daemon-reload"])
  if (!reloaded.ok) {
    return reloaded
  }
  return runSystemctl(["restart", SYSTEMD_UNIT_NAME])
}

export const systemdStop = (): SystemdCommandResult => runSystemctl(["stop", SYSTEMD_UNIT_NAME])

export const systemdUninstall = (unitPath: string): SystemdCommandResult => {
  runSystemctl(["disable", "--now", SYSTEMD_UNIT_NAME])
  removeSystemdUnit(unitPath)
  const reloaded = runSystemctl(["daemon-reload"])
  return reloaded.ok ? reloaded : { ok: true, stdout: "", stderr: "" }
}
