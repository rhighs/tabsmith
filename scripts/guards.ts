import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

type Files = ReadonlyMap<string, string>

export type GuardResult = {
  readonly ok: boolean
  readonly errors: readonly string[]
}

const result = (errors: string[]): GuardResult => ({ ok: errors.length === 0, errors })

export const MAX_SOURCE_LINES = 600
export const MAX_EXTENSION_LINES = 600
export const MAX_RUNTIME_DEPENDENCIES = 2
export const MAX_COMMENT_LINES = 0

const CLI_STDOUT_FILES = new Set([
  "src/cli.ts",
  "src/cli-commands.ts",
  "src/cli-service.ts",
  "src/cli-doctor.ts",
  "src/cli-update.ts",
])

export const REQUIRED_CLI_COMMANDS = [
  "daemon",
  "service",
  "doctor",
  "update",
  "status",
  "pair",
  "browsers",
  "tabs",
  "open",
  "close",
  "group",
  "activate",
  "snapshot",
  "text",
  "eval",
  "viewport",
  "pointer",
  "scroll",
  "key",
  "dialog",
  "console",
  "network",
  "upload",
  "batch",
  "fill",
  "copy",
  "navigate",
  "screenshot",
  "extension",
] as const

const countNonBlankLines = (content: string): number =>
  content.split("\n").filter((line) => line.trim().length > 0).length

const entries = (files: Files, predicate: (file: string) => boolean) =>
  [...files.entries()].filter(([file]) => predicate(file))

export function checkLoopback(files: Files): GuardResult {
  const errors: string[] = []
  const bridge = files.get("src/bridge.ts")
  if (!bridge) {
    errors.push("src/bridge.ts is missing")
  } else {
    if (!bridge.includes('hostname: "127.0.0.1"')) {
      errors.push("src/bridge.ts must bind the WebSocket server to 127.0.0.1")
    }
    if (!bridge.includes('"/ws"')) {
      errors.push("src/bridge.ts must keep the explicit /ws route")
    }
  }
  for (const [file, content] of entries(files, (file) => file.startsWith("src/"))) {
    if (content.includes("0.0.0.0")) {
      errors.push(`${file} must not bind or reference 0.0.0.0`)
    }
  }
  return result(errors)
}

export function checkStdout(files: Files): GuardResult {
  const errors: string[] = []
  const required = [
    "src/bridge.ts",
    "src/channel.ts",
    "src/config.ts",
    "src/discovery.ts",
    "src/runtime.ts",
    "src/storage.ts",
    "src/tools.ts",
  ]
  for (const file of required) {
    if (!files.has(file)) {
      errors.push(`${file} is missing`)
    }
  }
  for (const [file, content] of entries(files, (file) => file.startsWith("src/"))) {
    if (CLI_STDOUT_FILES.has(file)) {
      continue
    }
    if (content.includes("console.log(")) {
      errors.push(`${file} must log to stderr, not stdout`)
    }
  }
  if (!files.get("src/cli.ts")?.includes("console.log(")) {
    errors.push("src/cli.ts must own the human-readable stdout output")
  }
  if (!files.get("src/runtime.ts")?.includes("console.error(")) {
    errors.push("src/runtime.ts must log daemon messages to stderr")
  }
  return result(errors)
}

export function checkDependenciesBoundary(files: Files): GuardResult {
  const errors: string[] = []
  const banned = ["@modelcontextprotocol/sdk", "zod", "ajv", "joi", "yup", "valibot"]
  for (const [file, content] of entries(files, (file) => file.startsWith("src/"))) {
    for (const library of banned) {
      if (content.includes(`from "${library}"`) || content.includes(`from '${library}'`)) {
        errors.push(`${file} may not import ${library}`)
      }
    }
  }
  return result(errors)
}

export function checkUnsafePatterns(files: Files): GuardResult {
  const errors: string[] = []
  const banned: Array<[RegExp, string]> = [
    [/:\s*any\b/, "any type"],
    [/\bas\s+any\b/, "as any cast"],
    [/\bas\s+unknown\s+as\b/, "forced cast"],
    [/!\.[A-Za-z_]/, "non-null assertion"],
    [/!\)/, "non-null assertion"],
    [/catch\s*\{\s*\}/, "empty catch"],
  ]
  for (const [file, content] of entries(files, (file) =>
    /^(src|scripts|test|extension)\//.test(file),
  )) {
    if (file === "scripts/guards.ts" || file === "test/guards.test.ts") {
      continue
    }
    for (const [pattern, label] of banned) {
      if (pattern.test(content)) {
        errors.push(`${file} contains a banned ${label}`)
      }
    }
  }
  return result(errors)
}

export function checkComments(files: Files): GuardResult {
  const errors: string[] = []
  for (const [file, content] of entries(files, (file) =>
    /^(src|scripts|script|test|extension)\/.*\.(ts|js|mjs)$/.test(file),
  )) {
    let commentLines = 0
    let inBlock = false
    for (const line of content.split("\n")) {
      if (inBlock) {
        commentLines += 1
        if (line.includes("*/")) {
          inBlock = false
        }
        continue
      }
      if (/^\s*\/\*/.test(line)) {
        commentLines += 1
        if (!line.includes("*/")) {
          inBlock = true
        }
        continue
      }
      if (/^\s*\/\//.test(line)) {
        commentLines += 1
      }
    }
    if (commentLines > MAX_COMMENT_LINES) {
      errors.push(
        `${file}: ${commentLines} comment line(s) exceeds the ${MAX_COMMENT_LINES} ceiling (GEN-CS-001)`,
      )
    }
  }
  if (!files.get("src/bridge.ts")?.includes("timingSafeEqual")) {
    errors.push("src/bridge.ts must compare secrets with timingSafeEqual")
  }
  return result(errors)
}

export function checkCeilings(files: Files, dependencies: readonly string[]): GuardResult {
  const errors: string[] = []
  for (const [file, content] of entries(
    files,
    (file) => file.startsWith("src/") || file.startsWith("scripts/"),
  )) {
    const lines = countNonBlankLines(content)
    if (lines > MAX_SOURCE_LINES) {
      errors.push(`${file}: ${lines} non-blank lines exceeds the ${MAX_SOURCE_LINES}-line ceiling`)
    }
  }
  for (const [file, content] of entries(
    files,
    (file) => file.startsWith("extension/") && file.endsWith(".js"),
  )) {
    const lines = countNonBlankLines(content)
    if (lines > MAX_EXTENSION_LINES) {
      errors.push(
        `${file}: ${lines} non-blank lines exceeds the ${MAX_EXTENSION_LINES}-line ceiling`,
      )
    }
  }
  if (dependencies.length > MAX_RUNTIME_DEPENDENCIES) {
    errors.push(
      `${dependencies.length} runtime dependencies exceeds the ${MAX_RUNTIME_DEPENDENCIES} ceiling`,
    )
  }
  const pkg = parseJson(files.get("package.json"))
  const scripts =
    pkg && typeof pkg.scripts === "object" && pkg.scripts !== null ? pkg.scripts : null
  if (scripts) {
    for (const hook of ["preinstall", "install", "postinstall"]) {
      if (hook in scripts) {
        errors.push(`package.json must not declare a ${hook} lifecycle script (GEN-EP-025)`)
      }
    }
  }
  const bunfig = files.get("bunfig.toml")
  if (bunfig !== undefined && !/minimumReleaseAge\s*=\s*604800/.test(bunfig)) {
    errors.push("bunfig.toml must set minimumReleaseAge = 604800 (GEN-EP-026)")
  }
  if (!files.get("src/storage.ts")?.includes("0o600")) {
    errors.push("src/storage.ts must write state with mode 0o600")
  }
  return result(errors)
}

export function checkCliSurface(files: Files): GuardResult {
  const errors: string[] = []
  const cli = files.get("src/cli.ts")
  if (cli === undefined) {
    return result(["src/cli.ts is missing"])
  }
  const commands = new Set([...cli.matchAll(/case "([^"]+)":/g)].map((match) => match[1] ?? ""))
  for (const command of REQUIRED_CLI_COMMANDS) {
    if (!commands.has(command)) {
      errors.push(`CLI command "${command}" is missing from src/cli.ts`)
    }
  }
  return result(errors)
}

export function checkBrand(files: Files): GuardResult {
  const errors: string[] = []
  const manifestText = files.get("extension/manifest.json")
  if (!manifestText) {
    return result(["extension/manifest.json is missing"])
  }
  let manifest: {
    manifest_version?: number
    name?: string
    icons?: Record<string, string>
    permissions?: string[]
    background?: { service_worker?: string; scripts?: string[] }
  }
  try {
    manifest = JSON.parse(manifestText) as typeof manifest
  } catch {
    return result(["extension/manifest.json is not valid JSON"])
  }
  if (manifest.manifest_version !== 3) {
    errors.push("extension manifest must use manifest_version 3 (WEB-EXT-001)")
  }
  if (!manifest.background?.service_worker || manifest.background.scripts) {
    errors.push(
      "extension manifest must declare background.service_worker without scripts (WEB-EXT-001)",
    )
  }
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes("tabs")) {
    errors.push("extension manifest must declare the tabs permission (WEB-EXT-008)")
  }
  if (manifest.name !== "Tabsmith Browser Bridge") {
    errors.push("extension manifest name must be Tabsmith Browser Bridge")
  }
  for (const icon of ["16", "32", "48", "128"]) {
    const expected = `icons/icon-${icon}.png`
    if (manifest.icons?.[icon] !== expected) {
      errors.push(`extension manifest must declare the ${icon}px icon`)
    } else if (!files.has(`extension/${expected}`)) {
      errors.push(`extension icon file extension/${expected} is missing (WEB-EXT-002)`)
    }
  }
  for (const [file, content] of entries(
    files,
    (file) => file.startsWith("src/") || file.startsWith("extension/"),
  )) {
    if (/supercode|plasma/i.test(content)) {
      errors.push(`${file} still contains an old product name`)
    }
  }
  return result(errors)
}

export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const parseJson = (text: string | undefined): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(text ?? "")
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function checkVersion(files: Files): GuardResult {
  const pkg = parseJson(files.get("package.json"))
  const manifest = parseJson(files.get("extension/manifest.json"))
  if (!pkg || !manifest) {
    return result(["package.json and extension/manifest.json must be JSON"])
  }
  const version = String(pkg.version)
  const match = SEMVER.exec(version)
  if (!match) {
    return result([`package.json version ${version} must be valid SemVer (X.Y.Z)`])
  }
  const errors: string[] = []
  const core = `${match[1]}.${match[2]}.${match[3]}`
  if (manifest.version !== core) {
    errors.push(`extension manifest version must be ${core}`)
  }
  if (manifest.version_name !== version) {
    errors.push(`extension manifest version_name must be ${version}`)
  }
  return result(errors)
}

async function walk(root: string, prefix = ""): Promise<Files> {
  const files = new Map<string, string>()
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") {
      continue
    }
    const relative = path.join(prefix, entry.name)
    if (entry.isDirectory()) {
      for (const [file, content] of await walk(root, relative)) {
        files.set(file, content)
      }
    } else if (/\.(ts|js|mjs|json|toml)$/.test(entry.name)) {
      files.set(relative.replaceAll("\\", "/"), await readFile(path.join(root, relative), "utf8"))
    } else if (/^extension\/icons\/.*\.png$/.test(relative.replaceAll("\\", "/"))) {
      files.set(relative.replaceAll("\\", "/"), "")
    }
  }
  return files
}

const main = async () => {
  const root = process.cwd()
  const files = await walk(root)
  const packageJson = JSON.parse(files.get("package.json") ?? "{}") as {
    dependencies?: Record<string, string>
  }
  const dependencies = Object.keys(packageJson.dependencies ?? {})
  const checks = [
    ["loopback", checkLoopback(files)],
    ["stdout", checkStdout(files)],
    ["dependencies boundary", checkDependenciesBoundary(files)],
    ["unsafe patterns", checkUnsafePatterns(files)],
    ["comments", checkComments(files)],
    ["ceilings", checkCeilings(files, dependencies)],
    ["cli surface", checkCliSurface(files)],
    ["brand", checkBrand(files)],
    ["version", checkVersion(files)],
  ] as const

  let failed = false
  for (const [name, outcome] of checks) {
    if (outcome.ok) {
      console.log(`ok ${name}`)
      continue
    }
    failed = true
    for (const error of outcome.errors) {
      console.error(`fail ${name}: ${error}`)
    }
  }
  if (failed) {
    process.exitCode = 1
  }
}

if (import.meta.main) {
  await main()
}
