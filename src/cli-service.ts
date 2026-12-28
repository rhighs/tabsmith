import { usage } from "./cli-args.ts"
import {
  installService,
  isServiceSupported,
  readStatus,
  restart,
  servicePlan,
  startService,
  stopService,
  uninstallService,
} from "./service.ts"

export const runServiceCommand = async (action: string, json: boolean): Promise<number> => {
  if (!isServiceSupported()) {
    console.error(
      "tabsmith service supports macOS launchd, Linux systemd, and Windows Task Scheduler",
    )
    return 1
  }
  const plan = servicePlan()

  const present = (
    status: {
      readonly loaded: boolean
      readonly state: string
      readonly pid: number | undefined
    },
    extra: Record<string, unknown> = {},
  ) => {
    if (json) {
      const target =
        plan.backend === "launchd"
          ? { plist: plan.plistPath }
          : plan.backend === "systemd"
            ? { unit: plan.configPath }
            : { task: plan.label, configPath: plan.configPath }
      console.log(
        JSON.stringify(
          {
            backend: plan.backend,
            label: plan.label,
            ...target,
            program: plan.program,
            ...status,
            ...extra,
          },
          null,
          2,
        ),
      )
      return
    }
    console.log(`backend: ${plan.backend}`)
    console.log(`label: ${plan.label}`)
    if (plan.backend === "launchd") {
      console.log(`plist: ${plan.plistPath}`)
    } else if (plan.backend === "systemd") {
      console.log(`unit: ${plan.configPath}`)
    } else {
      console.log(`task xml: ${plan.configPath}`)
    }
    console.log(`program: ${plan.program.join(" ")}`)
    console.log(`state: ${status.state}${status.pid === undefined ? "" : ` (pid ${status.pid})`}`)
    if (plan.backend === "launchd") {
      console.log(`stdout log: ${plan.stdoutPath}`)
      console.log(`stderr log: ${plan.stderrPath}`)
    } else if (plan.backend === "systemd") {
      console.log(`logs: journalctl --user -u ${plan.label}`)
    }
  }

  let exitCode = 0
  switch (action) {
    case "install": {
      const result = await installService(plan)
      if (!json) {
        console.log(`wrote ${plan.configPath}`)
      }
      if (!result.ok) {
        console.error(
          `failed to install the ${plan.backend} service: ${result.stderr || result.stdout}`,
        )
        exitCode = 1
      }
      break
    }
    case "start": {
      const result = await startService(plan)
      if (!result.ok) {
        console.error(
          `failed to start the ${plan.backend} service: ${result.stderr || result.stdout}`,
        )
        exitCode = 1
      }
      break
    }
    case "restart": {
      const result = await restart(plan)
      if (!result.ok) {
        console.error(
          `failed to restart the ${plan.backend} service: ${result.stderr || result.stdout}`,
        )
        exitCode = 1
      }
      break
    }
    case "stop": {
      const result = await stopService(plan)
      const status = readStatus(plan)
      const stopped = plan.backend === "launchd" ? !status.loaded : status.state !== "running"
      if (json) {
        present(status, { ok: stopped, stopped })
      } else {
        console.log("stopped. Remove the service with: tabsmith service uninstall")
      }
      if (!result.ok && !stopped) {
        console.error(
          `failed to stop the ${plan.backend} service: ${result.stderr || result.stdout}`,
        )
        return 1
      }
      return 0
    }
    case "uninstall": {
      await uninstallService(plan)
      const status = readStatus(plan)
      if (json) {
        present(status, { ok: true, removed: true })
      } else {
        console.log(`removed ${plan.configPath}`)
      }
      return 0
    }
    case "status":
      break
    default:
      console.error(`Unknown service action: ${action}`)
      console.error(usage)
      return 1
  }

  present(readStatus(plan))
  return exitCode
}
