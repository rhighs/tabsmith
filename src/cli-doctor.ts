import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { isStaleExtension } from "./bridge.ts"
import type { ChannelStatus } from "./channel.ts"
import type { ParsedArgs } from "./cli-args.ts"
import {
  browserFromFlags,
  browserHealth,
  hasSeveralBrowsers,
  loadedVersionOf,
  openChannel,
  shownBrowsers,
  staleDetail,
  unknownBrowser,
} from "./cli-commands.ts"
import {
  binaryName,
  diskExtensionVersion,
  extensionPath,
  stateFile,
  storageFile,
  uploadAllowlist,
  VERSION,
} from "./config.ts"
import { isServiceSupported, readStatus, servicePlan } from "./service.ts"

export type CheckItem = {
  readonly name: string
  readonly ok: boolean
  readonly skipped?: boolean
  readonly detail: string
}

export const doctorChannelChecks = (
  status: ChannelStatus,
  diskVersion: string,
  name?: string,
): CheckItem[] => {
  if (status.mode === "unavailable") {
    return [
      {
        name: "daemon",
        ok: false,
        detail: `bridge daemon not running on 127.0.0.1:${status.port}; run tabsmith service start or tabsmith daemon`,
      },
      {
        name: "extension",
        ok: false,
        skipped: true,
        detail: "unavailable (daemon not running)",
      },
    ]
  }
  const daemon: CheckItem = {
    name: "daemon",
    ok: true,
    detail: `reachable on 127.0.0.1:${status.port}${status.owner ? ` (pid ${status.owner.pid})` : ""}`,
  }
  const unknown = unknownBrowser(status, name)
  if (unknown !== undefined) {
    return [daemon, { name: `extension ${name}`, ok: false, detail: unknown }]
  }
  if (hasSeveralBrowsers(status)) {
    return [
      daemon,
      ...shownBrowsers(status, name).map((entry) => ({
        name: `extension ${entry.name}`,
        ...browserHealth(entry, diskVersion),
      })),
    ]
  }

  const loadedVersion = loadedVersionOf(status.extension)
  const staleExt = status.connected && isStaleExtension(status.extension, diskVersion)
  return [
    daemon,
    {
      name: "extension",
      ok: status.connected && status.paired && !staleExt,
      detail: !status.paired
        ? "not paired; run tabsmith pair or click Connect in Chrome"
        : !status.connected
          ? "paired but not connected; open Chrome and click Reconnect in Tabsmith Browser Bridge"
          : staleExt
            ? `stale extension (${staleDetail(loadedVersion, diskVersion)}); run tabsmith extension reload`
            : `connected (v${loadedVersion ?? diskVersion})`,
    },
  ]
}

export const formatCheckItem = (item: CheckItem): string => {
  const label = item.skipped === true ? "SKIP" : item.ok ? "ok" : "FAIL"
  return `${label} ${item.name}: ${item.detail}`
}

const newestSrcMtime = (root: string): number => {
  const srcDir = path.join(root, "src")
  if (!existsSync(srcDir)) {
    return 0
  }
  let max = 0
  for (const entry of readdirSync(srcDir)) {
    if (!entry.endsWith(".ts")) {
      continue
    }
    const ms = statSync(path.join(srcDir, entry)).mtimeMs
    if (ms > max) {
      max = ms
    }
  }
  return max
}

export const runDoctor = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const browser = browserFromFlags(flags)
  const checks: CheckItem[] = []
  const repoRoot = path.resolve(import.meta.dir, "..")
  const distBin = path.join(repoRoot, "dist", binaryName())
  if (existsSync(distBin)) {
    const binMs = statSync(distBin).mtimeMs
    const srcMs = newestSrcMtime(repoRoot)
    const staleBin = srcMs > binMs + 1000
    checks.push({
      name: "binary",
      ok: !staleBin,
      detail: staleBin
        ? `dist/${binaryName()} is older than src/ files; rebuild with ./scripts/install.sh`
        : `dist/${binaryName()} is up to date (v${VERSION})`,
    })
  }

  if (isServiceSupported()) {
    const plan = servicePlan()
    const svc = readStatus(plan)
    const checkName =
      plan.backend === "launchd"
        ? "launchd"
        : plan.backend === "systemd"
          ? "systemd"
          : "task-scheduler"
    checks.push({
      name: checkName,
      ok: svc.loaded && svc.state === "running",
      detail: svc.loaded
        ? `${plan.label} is ${svc.state}${svc.pid ? ` (pid ${svc.pid})` : ""}`
        : `${plan.label} is not loaded; run tabsmith service install`,
    })
    if (plan.backend === "launchd" && existsSync(plan.plistPath)) {
      const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", plan.plistPath], {
        stdout: "pipe",
        stderr: "pipe",
      })
      checks.push({
        name: "plist",
        ok: lint.exitCode === 0,
        detail:
          lint.exitCode === 0
            ? `${plan.plistPath} is valid XML`
            : `invalid plist at ${plan.plistPath}; run tabsmith service install`,
      })
    }
  }

  const extDir = path.resolve(extensionPath())
  checks.push({
    name: "extension-files",
    ok: existsSync(path.join(extDir, "manifest.json")),
    detail: `${extDir} (v${diskExtensionVersion()})`,
  })

  const channel = await openChannel(flags)
  try {
    const status = await channel.status()
    checks.push(...doctorChannelChecks(status, diskExtensionVersion(), browser))
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }

  checks.push({
    name: "state",
    ok: true,
    detail: `owner=${stateFile()}, token=${storageFile()}, uploads=${uploadAllowlist().join(path.delimiter)}`,
  })

  const ok = checks.every((item) => item.ok)
  if (json) {
    console.log(JSON.stringify({ ok, version: VERSION, checks }, null, 2))
    return ok ? 0 : 1
  }
  for (const item of checks) {
    console.log(formatCheckItem(item))
  }
  return ok ? 0 : 1
}
