import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { bestEffort } from "./best-effort.ts"
import { isStaleExtension } from "./bridge.ts"
import { openChannel } from "./cli-commands.ts"
import {
  diskExtensionVersion,
  extensionPath,
  stateFile,
  storageFile,
  uploadAllowlist,
  VERSION,
} from "./config.ts"
import { readStatus, servicePlan } from "./service.ts"

type CheckItem = {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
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

export const runDoctor = async (json: boolean): Promise<number> => {
  const checks: CheckItem[] = []
  const repoRoot = path.resolve(import.meta.dir, "..")
  const distBin = path.join(repoRoot, "dist", "tabsmith")
  if (existsSync(distBin)) {
    const binMs = statSync(distBin).mtimeMs
    const srcMs = newestSrcMtime(repoRoot)
    const staleBin = srcMs > binMs + 1000
    checks.push({
      name: "binary",
      ok: !staleBin,
      detail: staleBin
        ? `dist/tabsmith is older than src/ files; rebuild with ./scripts/install.sh`
        : `dist/tabsmith is up to date (v${VERSION})`,
    })
  }

  if (process.platform === "darwin") {
    const plan = servicePlan()
    const svc = readStatus(plan)
    checks.push({
      name: "launchd",
      ok: svc.loaded && svc.state === "running",
      detail: svc.loaded
        ? `${plan.label} is ${svc.state}${svc.pid ? ` (pid ${svc.pid})` : ""}`
        : `${plan.label} is not loaded; run tabsmith service install`,
    })
    if (existsSync(plan.plistPath)) {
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

  const channel = await openChannel({ proxyOnly: true, verbose: false })
  try {
    const status = await channel.status()
    const diskVersion = diskExtensionVersion()
    const loadedVersion = status.extension?.versionName ?? status.extension?.version
    const staleExt = status.connected && isStaleExtension(status.extension, diskVersion)
    checks.push({
      name: "daemon",
      ok: status.mode === "proxy" || status.mode === "owner",
      detail:
        status.mode === "unavailable"
          ? `bridge daemon not running on 127.0.0.1:${status.port}; run tabsmith service start or tabsmith daemon`
          : `reachable on 127.0.0.1:${status.port}${status.owner ? ` (pid ${status.owner.pid})` : ""}`,
    })
    checks.push({
      name: "extension",
      ok: status.connected && status.paired && !staleExt,
      detail: !status.paired
        ? "not paired; run tabsmith pair or click Connect in Chrome"
        : !status.connected
          ? "paired but not connected; open Chrome and click Reconnect in Tabsmith Browser Bridge"
          : staleExt
            ? `stale loaded extension (${loadedVersion ?? "unknown"} != ${diskVersion}); run tabsmith extension reload`
            : `connected (v${loadedVersion ?? diskVersion})`,
    })
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }

  checks.push({
    name: "state",
    ok: true,
    detail: `owner=${stateFile()}, token=${storageFile()}, uploads=${uploadAllowlist().join(":")}`,
  })

  const ok = checks.every((item) => item.ok)
  if (json) {
    console.log(JSON.stringify({ ok, version: VERSION, checks }, null, 2))
    return ok ? 0 : 1
  }
  for (const item of checks) {
    console.log(`${item.ok ? "ok" : "FAIL"} ${item.name}: ${item.detail}`)
  }
  return ok ? 0 : 1
}
