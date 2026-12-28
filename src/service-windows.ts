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
import { APP_ID, dataDir, stateFile } from "./config.ts"

type WindowsCommandResult = {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

type WindowsStatus = {
  readonly loaded: boolean
  readonly state: string
  readonly pid: number | undefined
}

export const WINDOWS_TASK_NAME = "Tabsmith"

const DEFAULT_CONHOST = "C:\\Windows\\System32\\conhost.exe"

const windowsServiceDir = (): string => path.join(dataDir(), "service")

export const windowsTaskXmlPath = (): string => path.join(windowsServiceDir(), `${APP_ID}-task.xml`)

export const windowsEnvPath = (): string => path.join(windowsServiceDir(), "env.json")

const windowsUserId = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackUser: string = os.userInfo().username,
): string => {
  const user = env.USERNAME?.trim() || fallbackUser
  const domain = env.USERDOMAIN?.trim()
  return domain ? `${domain}\\${user}` : user
}

const xmlEscape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

const xmlUnescape = (value: string): string =>
  value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&")

const windowsQuoteArg = (value: string): string => {
  if (value.length > 0 && !/[\s"]/.test(value)) {
    return value
  }
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")
  return `"${escaped}"`
}

const windowsTaskArgs = (program: readonly string[], envFile?: string): string => {
  const args = ["--headless", ...program]
  if (envFile !== undefined) {
    args.push("--env-file", envFile)
  }
  return args.map(windowsQuoteArg).join(" ")
}

export const windowsTaskXml = (options: {
  readonly program: readonly string[]
  readonly userId: string
  readonly envFile?: string | undefined
  readonly conhost?: string | undefined
}): string => {
  const command = options.conhost ?? DEFAULT_CONHOST
  const args = windowsTaskArgs(options.program, options.envFile)
  const userId = xmlEscape(options.userId)
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Tabsmith Browser Bridge Daemon</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${userId}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${userId}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(command)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

export const writeWindowsTaskXml = (xmlPath: string, xml: string): void => {
  const dir = path.dirname(xmlPath)
  mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(xmlPath)}.${randomBytes(6).toString("hex")}.tmp`)
  const encoded = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")])
  writeFileSync(temp, encoded)
  renameSync(temp, xmlPath)
}

export const writeWindowsEnvFile = (
  envPath: string,
  environment: Readonly<Record<string, string>>,
): string | undefined => {
  const entries = Object.entries(environment)
  if (entries.length === 0) {
    if (existsSync(envPath)) {
      unlinkSync(envPath)
    }
    return undefined
  }
  const dir = path.dirname(envPath)
  mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(envPath)}.${randomBytes(6).toString("hex")}.tmp`)
  writeFileSync(temp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, {
    mode: 0o600,
  })
  renameSync(temp, envPath)
  return envPath
}

const removeWindowsTaskFiles = (xmlPath: string, envPath?: string): void => {
  if (existsSync(xmlPath)) {
    unlinkSync(xmlPath)
  }
  if (envPath && existsSync(envPath)) {
    unlinkSync(envPath)
  }
}

export const readWindowsTaskXml = (xmlPath: string): string => {
  const buf = readFileSync(xmlPath)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le")
  }
  return buf.toString("utf8")
}

const parseFirstProgramArg = (argsText: string): string | undefined => {
  const trimmed = argsText.trim()
  const rest = trimmed.startsWith("--headless")
    ? trimmed.slice("--headless".length).trimStart()
    : trimmed
  if (rest.length === 0) {
    return undefined
  }
  if (rest.startsWith('"')) {
    let out = ""
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i]
      if (ch === "\\" && i + 1 < rest.length && rest[i + 1] === '"') {
        out += '"'
        i += 1
        continue
      }
      if (ch === '"') {
        break
      }
      out += ch
    }
    return out.length > 0 ? out : undefined
  }
  const token = rest.split(/\s+/, 1)[0]
  return token && token.length > 0 ? token : undefined
}

export const windowsTaskProgram = (xmlContent: string): string | undefined => {
  const match = /<Arguments>([^<]*)<\/Arguments>/.exec(xmlContent)
  if (!match?.[1]) {
    return undefined
  }
  return parseFirstProgramArg(xmlUnescape(match[1]))
}

export const windowsTaskRuns = (
  xmlPath: string,
  binary: string,
  platform: string = process.platform,
): boolean => {
  if (!existsSync(xmlPath)) {
    return false
  }
  const program = windowsTaskProgram(readWindowsTaskXml(xmlPath))
  if (!program || !existsSync(program) || !existsSync(binary)) {
    return false
  }
  const actual = realpathSync(program)
  const expected = realpathSync(binary)
  return platform === "win32"
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected
}

const runCommand = (cmd: readonly string[]): WindowsCommandResult => {
  const result = Bun.spawnSync([...cmd], { stdout: "pipe", stderr: "pipe" })
  const decode = (value: Uint8Array | undefined): string =>
    value === undefined ? "" : new TextDecoder().decode(value)
  return {
    ok: result.exitCode === 0,
    stdout: decode(result.stdout).trim(),
    stderr: decode(result.stderr).trim(),
  }
}

export const parseWindowsTaskState = (
  output: string,
): { readonly loaded: boolean; readonly state: string } => {
  const state = output.trim().toLowerCase()
  if (!state) {
    return { loaded: false, state: "not loaded" }
  }
  if (state === "running") {
    return { loaded: true, state: "running" }
  }
  if (state === "ready") {
    return { loaded: true, state: "stopped" }
  }
  if (state === "queued") {
    return { loaded: true, state: "starting" }
  }
  return { loaded: true, state }
}

const readOwnerPid = (): number | undefined => {
  try {
    const raw = readFileSync(stateFile(), "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === "object" && "pid" in parsed) {
      const pid = Number(parsed.pid)
      return Number.isInteger(pid) && pid > 0 ? pid : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

export const windowsStatus = (): WindowsStatus => {
  const ps = runCommand([
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$t = Get-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -ErrorAction SilentlyContinue; if ($t) { $t.State.ToString() }`,
  ])
  if (ps.ok) {
    const parsed = parseWindowsTaskState(ps.stdout)
    return {
      loaded: parsed.loaded,
      state: parsed.state,
      pid: parsed.state === "running" ? readOwnerPid() : undefined,
    }
  }
  const query = runCommand(["schtasks.exe", "/Query", "/TN", WINDOWS_TASK_NAME])
  if (!query.ok) {
    return { loaded: false, state: "not loaded", pid: undefined }
  }
  return { loaded: true, state: "unknown", pid: readOwnerPid() }
}

export const windowsStop = async (): Promise<WindowsCommandResult> => {
  const result = runCommand(["schtasks.exe", "/End", "/TN", WINDOWS_TASK_NAME])
  const pid = readOwnerPid()
  if (pid !== undefined) {
    try {
      process.kill(pid)
    } catch {
      void 0
    }
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && windowsStatus().state === "running") {
    await Bun.sleep(100)
  }
  return result
}

export const windowsStart = (xmlPath: string): WindowsCommandResult => {
  if (!existsSync(xmlPath)) {
    return {
      ok: false,
      stdout: "",
      stderr: "no Windows scheduled task installed; run tabsmith service install first",
    }
  }
  return runCommand(["schtasks.exe", "/Run", "/TN", WINDOWS_TASK_NAME])
}

export const windowsRestart = async (xmlPath: string): Promise<WindowsCommandResult> => {
  if (!existsSync(xmlPath)) {
    return {
      ok: false,
      stdout: "",
      stderr: "no Windows scheduled task installed; run tabsmith service install first",
    }
  }
  await windowsStop()
  await Bun.sleep(150)
  return runCommand(["schtasks.exe", "/Run", "/TN", WINDOWS_TASK_NAME])
}

export const windowsInstall = async (
  xmlPath: string,
  envPath: string,
  plan: {
    readonly program: readonly string[]
    readonly environment: Readonly<Record<string, string>>
  },
): Promise<WindowsCommandResult> => {
  const writtenEnv = writeWindowsEnvFile(envPath, plan.environment)
  const conhost = path.join(
    process.env.SystemRoot?.trim() || "C:\\Windows",
    "System32",
    "conhost.exe",
  )
  writeWindowsTaskXml(
    xmlPath,
    windowsTaskXml({
      program: plan.program,
      userId: windowsUserId(),
      ...(writtenEnv === undefined ? {} : { envFile: writtenEnv }),
      conhost,
    }),
  )
  await windowsStop()
  const created = runCommand([
    "schtasks.exe",
    "/Create",
    "/TN",
    WINDOWS_TASK_NAME,
    "/XML",
    xmlPath,
    "/F",
  ])
  if (!created.ok) {
    return created
  }
  return runCommand(["schtasks.exe", "/Run", "/TN", WINDOWS_TASK_NAME])
}

export const windowsUninstall = async (
  xmlPath: string,
  envPath: string,
): Promise<WindowsCommandResult> => {
  await windowsStop()
  runCommand(["schtasks.exe", "/Delete", "/TN", WINDOWS_TASK_NAME, "/F"])
  removeWindowsTaskFiles(xmlPath, envPath)
  return { ok: true, stdout: "", stderr: "" }
}
