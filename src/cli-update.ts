import { bestEffort } from "./best-effort.ts"
import type { ChannelStatus } from "./channel.ts"
import { type ParsedArgs, stringFlag } from "./cli-args.ts"
import { failWith, isBrowserConnected, openChannel, reloadBrowser } from "./cli-commands.ts"
import { VERSION } from "./config.ts"
import { isServiceSupported, readStatus, restart, servicePlan, serviceRuns } from "./service.ts"
import { currentInstall, findRelease, type Install, installRelease, isNewer } from "./update.ts"

const RECONNECT_TIMEOUT_MS = 20_000

const RECONNECT_STEP_MS = 250

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const readChannelStatus = async (): Promise<ChannelStatus> => {
  const channel = await openChannel({})
  try {
    return await channel.status()
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

const reloadWhenConnected = async (browser: string): Promise<void> => {
  const channel = await openChannel({ browser })
  try {
    const deadline = Date.now() + RECONNECT_TIMEOUT_MS
    while (Date.now() < deadline && !(await isBrowserConnected(channel, browser))) {
      await Bun.sleep(RECONNECT_STEP_MS)
    }
    if (!(await reloadBrowser(channel, browser))) {
      throw new Error("it has not reconnected yet")
    }
  } finally {
    await bestEffort("releasing the browser bridge", () => channel.stop())
  }
}

type Applied = {
  readonly daemonRestarted: boolean
  readonly reloaded: readonly string[]
  readonly warnings: readonly string[]
}

const applyUpdate = async (install: Install, before: ChannelStatus): Promise<Applied> => {
  const plan = servicePlan()
  const managed =
    isServiceSupported() && serviceRuns(plan, install.binary) && readStatus(plan).loaded
  const warnings: string[] = []
  if (managed) {
    const result = await restart(plan)
    if (!result.ok) {
      return {
        daemonRestarted: false,
        reloaded: [],
        warnings: [
          `cannot restart the service: ${result.stderr || result.stdout}; run tabsmith service restart, then tabsmith extension reload`,
        ],
      }
    }
  } else if (before.owner !== undefined) {
    warnings.push(
      `the daemon (pid ${before.owner.pid}) still runs the old version; stop it and start tabsmith daemon again`,
    )
  }
  const reloaded: string[] = []
  const connected = (before.browsers ?? []).filter((entry) => entry.connected)
  await Promise.all(
    connected.map(async ({ name }) => {
      try {
        await reloadWhenConnected(name)
        reloaded.push(name)
      } catch (error) {
        warnings.push(
          `cannot reload the extension in ${name}: ${describe(error)}; run tabsmith extension reload --browser ${name}`,
        )
      }
    }),
  )
  return { daemonRestarted: managed, reloaded: reloaded.sort(), warnings }
}

const update = async (flags: ParsedArgs["flags"]): Promise<number> => {
  const json = flags.json === true
  const check = flags.check === true
  const force = flags.force === true
  const requested = stringFlag(flags, "version")
  const install = currentInstall()
  const fromSource = `run git pull && ./scripts/install.sh in ${install.checkout}`
  if (install.checkout !== undefined && !check && !force) {
    return failWith(
      `tabsmith runs from a source checkout; ${fromSource}, or pass --force to replace it with the release`,
      json,
    )
  }

  const release = await findRelease(requested)
  const updateAvailable = isNewer(release.version)
  const facts = {
    ok: true,
    current: VERSION,
    latest: release.version,
    updateAvailable,
    source: install.checkout === undefined ? "release" : "checkout",
  }
  const print = (extra: Readonly<Record<string, unknown>>, lines: readonly string[]) => {
    console.log(json ? JSON.stringify({ ...facts, ...extra }, null, 2) : lines.join("\n"))
    return 0
  }
  if (!updateAvailable && (check || (requested === undefined && !force))) {
    return print({ updated: false }, [`tabsmith ${VERSION} is up to date`])
  }
  if (check) {
    const how = install.checkout === undefined ? "run tabsmith update" : fromSource
    return print({ updated: false }, [
      `tabsmith ${VERSION} -> ${release.version} is available; ${how}`,
    ])
  }

  const before = await readChannelStatus()
  if (!json) {
    console.log(`downloading tabsmith ${release.version}`)
  }
  await installRelease(release, install)
  const applied: Applied =
    flags["no-restart"] === true
      ? { daemonRestarted: false, reloaded: [], warnings: [] }
      : await applyUpdate(install, before)
  for (const warning of applied.warnings) {
    console.error(`warning: ${warning}`)
  }
  return print({ updated: true, binary: install.binary, ...applied }, [
    `updated tabsmith ${VERSION} -> ${release.version} (${install.binary})`,
    ...(applied.daemonRestarted ? ["restarted the daemon"] : []),
    ...(applied.reloaded.length > 0
      ? [`reloaded the extension in ${applied.reloaded.join(", ")}`]
      : []),
  ])
}

export const runUpdate = async (flags: ParsedArgs["flags"]): Promise<number> => {
  try {
    return await update(flags)
  } catch (error) {
    return failWith(describe(error), flags.json === true)
  }
}
