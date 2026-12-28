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
import { APP_ID, binaryPath } from "./config.ts"
import {
  SYSTEMD_UNIT_NAME,
  systemdInstall,
  systemdRestart,
  systemdServiceRuns,
  systemdStart,
  systemdStatus,
  systemdStop,
  systemdUninstall,
  systemdUnitPath,
} from "./service-linux.ts"
import {
  WINDOWS_TASK_NAME,
  windowsEnvPath,
  windowsInstall,
  windowsRestart,
  windowsStart,
  windowsStatus,
  windowsStop,
  windowsTaskRuns,
  windowsTaskXmlPath,
  windowsUninstall,
} from "./service-windows.ts"

export type ServiceBackend = "launchd" | "systemd" | "windows" | "unsupported"

export type ServicePlan = {
  readonly backend: ServiceBackend
  readonly label: string
  readonly configPath: string
  readonly plistPath: string
  readonly stdoutPath: string
  readonly stderrPath: string
  readonly envPath?: string
  readonly program: readonly string[]
  readonly environment: Readonly<Record<string, string>>
}

export const SERVICE_LABEL = `com.superaligned.${APP_ID}`

export const serviceBackend = (platform: string = process.platform): ServiceBackend => {
  if (platform === "darwin") {
    return "launchd"
  }
  if (platform === "linux") {
    return "systemd"
  }
  if (platform === "win32") {
    return "windows"
  }
  return "unsupported"
}

export const isServiceSupported = (platform: string = process.platform): boolean =>
  serviceBackend(platform) !== "unsupported"

const servicePlistPath = (): string =>
  path.join(os.homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`)

const serviceStdoutPath = (): string =>
  path.join(os.homedir(), "Library", "Logs", `${APP_ID}.stdout.log`)

const serviceStderrPath = (): string =>
  path.join(os.homedir(), "Library", "Logs", `${APP_ID}.stderr.log`)

const localBinary = (): string | undefined => {
  const binary = binaryPath()
  return existsSync(binary) ? binary : undefined
}

const sourceEntry = (): string | undefined => {
  const script = process.argv[1]
  return script?.endsWith("cli.ts") ? path.resolve(script) : undefined
}

const environment = (): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[0].startsWith("TABSMITH_") && entry[1] !== undefined,
    ),
  )

export const servicePlan = (
  overrides: {
    readonly backend?: ServiceBackend
    readonly program?: readonly string[]
    readonly environment?: Readonly<Record<string, string>>
  } = {},
): ServicePlan => {
  const backend = overrides.backend ?? serviceBackend()
  const plistPath = servicePlistPath()
  const label =
    backend === "systemd"
      ? SYSTEMD_UNIT_NAME
      : backend === "windows"
        ? WINDOWS_TASK_NAME
        : SERVICE_LABEL
  const configPath =
    backend === "systemd"
      ? systemdUnitPath()
      : backend === "windows"
        ? windowsTaskXmlPath()
        : plistPath
  return {
    backend,
    label,
    configPath,
    plistPath,
    stdoutPath: serviceStdoutPath(),
    stderrPath: serviceStderrPath(),
    ...(backend === "windows" ? { envPath: windowsEnvPath() } : {}),
    program:
      overrides.program ??
      (localBinary() !== undefined
        ? [String(localBinary()), "daemon"]
        : sourceEntry() !== undefined
          ? [process.execPath, String(sourceEntry()), "daemon"]
          : [process.execPath, "daemon"]),
    environment: overrides.environment ?? environment(),
  }
}

const xmlEscape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

export const plist = (plan: ServicePlan): string => {
  const args = plan.program.map((item) => `      <string>${xmlEscape(item)}</string>`).join("\n")
  const env = Object.entries(plan.environment)
    .map(
      ([key, value]) =>
        `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`,
    )
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8" ?>
<!DOCTYPE plist>
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xmlEscape(plan.label)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin</string>${env ? `\n${env}` : ""}
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${xmlEscape(plan.stdoutPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(plan.stderrPath)}</string>
  </dict>
</plist>
`
}

export type LaunchResult = {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

const run = (args: readonly string[]): LaunchResult => {
  const result = Bun.spawnSync(["/bin/launchctl", ...args], { stdout: "pipe", stderr: "pipe" })
  const decode = (value: Uint8Array | undefined): string =>
    value === undefined ? "" : new TextDecoder().decode(value)
  return {
    ok: result.exitCode === 0,
    stdout: decode(result.stdout).trim(),
    stderr: decode(result.stderr).trim(),
  }
}

const domain = (): string => `gui/${os.userInfo().uid}`

const load = (plan: ServicePlan): LaunchResult => run(["bootstrap", domain(), plan.plistPath])

const unload = (plan: ServicePlan): LaunchResult => run(["bootout", `${domain()}/${plan.label}`])

const printState = (plan: ServicePlan): LaunchResult => run(["print", `${domain()}/${plan.label}`])

export type ServiceStatus = {
  readonly loaded: boolean
  readonly state: string
  readonly pid: number | undefined
}

const readLaunchdStatus = (plan: ServicePlan): ServiceStatus => {
  const result = printState(plan)
  const loaded = result.ok
  const state = loaded
    ? (/state = ([A-Za-z.]+)/.exec(result.stdout)?.[1] ?? "unknown")
    : "not loaded"
  const pid = loaded ? Number(/pid = (\d+)/.exec(result.stdout)?.[1]) : Number.NaN
  return { loaded, state, pid: Number.isFinite(pid) ? pid : undefined }
}

export const readStatus = (plan: ServicePlan): ServiceStatus => {
  switch (plan.backend) {
    case "launchd":
      return readLaunchdStatus(plan)
    case "systemd":
      return systemdStatus()
    case "windows":
      return windowsStatus()
    default:
      return { loaded: false, state: "unsupported", pid: undefined }
  }
}

const restartLaunchd = async (plan: ServicePlan): Promise<LaunchResult> => {
  unload(plan)
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && readLaunchdStatus(plan).loaded) {
    await Bun.sleep(100)
  }
  await Bun.sleep(150)
  let result = load(plan)
  for (let attempt = 1; !result.ok && attempt < 4; attempt += 1) {
    await Bun.sleep(attempt * 300)
    result = load(plan)
  }
  return result
}

export const restart = async (plan: ServicePlan): Promise<LaunchResult> => {
  switch (plan.backend) {
    case "launchd":
      return restartLaunchd(plan)
    case "systemd":
      return systemdRestart(plan.configPath)
    case "windows":
      return windowsRestart(plan.configPath)
    default:
      return { ok: false, stdout: "", stderr: "tabsmith service is not supported on this platform" }
  }
}

export const installService = async (plan: ServicePlan): Promise<LaunchResult> => {
  switch (plan.backend) {
    case "launchd":
      unload(plan)
      writePlist(plan)
      return restartLaunchd(plan)
    case "systemd":
      return systemdInstall(plan.configPath, plan)
    case "windows":
      return windowsInstall(plan.configPath, plan.envPath ?? windowsEnvPath(), plan)
    default:
      return { ok: false, stdout: "", stderr: "tabsmith service is not supported on this platform" }
  }
}

export const startService = async (plan: ServicePlan): Promise<LaunchResult> => {
  switch (plan.backend) {
    case "launchd":
      if (!existsSync(plan.plistPath)) {
        return {
          ok: false,
          stdout: "",
          stderr: "no launchd service installed; run tabsmith service install first",
        }
      }
      return restartLaunchd(plan)
    case "systemd":
      return systemdStart(plan.configPath)
    case "windows":
      return windowsStart(plan.configPath)
    default:
      return { ok: false, stdout: "", stderr: "tabsmith service is not supported on this platform" }
  }
}

export const stopService = async (plan: ServicePlan): Promise<LaunchResult> => {
  switch (plan.backend) {
    case "launchd":
      return unload(plan)
    case "systemd":
      return systemdStop()
    case "windows":
      return windowsStop()
    default:
      return { ok: false, stdout: "", stderr: "tabsmith service is not supported on this platform" }
  }
}

export const uninstallService = async (plan: ServicePlan): Promise<LaunchResult> => {
  switch (plan.backend) {
    case "launchd":
      unload(plan)
      removePlist(plan)
      return { ok: true, stdout: "", stderr: "" }
    case "systemd":
      return systemdUninstall(plan.configPath)
    case "windows":
      return windowsUninstall(plan.configPath, plan.envPath ?? windowsEnvPath())
    default:
      return { ok: false, stdout: "", stderr: "tabsmith service is not supported on this platform" }
  }
}

export const writePlist = (plan: ServicePlan): void => {
  const dir = path.dirname(plan.plistPath)
  mkdirSync(dir, { recursive: true })
  mkdirSync(path.dirname(plan.stdoutPath), { recursive: true })
  mkdirSync(path.dirname(plan.stderrPath), { recursive: true })
  const temp = path.join(
    dir,
    `.${path.basename(plan.plistPath)}.${randomBytes(6).toString("hex")}.tmp`,
  )
  writeFileSync(temp, plist(plan), "utf8")
  renameSync(temp, plan.plistPath)
}

export const serviceRuns = (plan: ServicePlan, binary: string): boolean => {
  if (plan.backend === "systemd") {
    return systemdServiceRuns(plan.configPath, binary)
  }
  if (plan.backend === "windows") {
    return windowsTaskRuns(plan.configPath, binary)
  }
  if (!existsSync(plan.plistPath)) {
    return false
  }
  const program =
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
      readFileSync(plan.plistPath, "utf8"),
    )?.[1] ?? ""
  return existsSync(program) && existsSync(binary) && realpathSync(program) === realpathSync(binary)
}

const removePlist = (plan: ServicePlan): void => {
  if (existsSync(plan.plistPath)) {
    unlinkSync(plan.plistPath)
  }
}
