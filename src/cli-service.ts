import { existsSync } from "node:fs"
import { usage } from "./cli-args.ts"
import { readStatus, removePlist, restart, servicePlan, unload, writePlist } from "./service.ts"

export const runServiceCommand = async (action: string, json: boolean): Promise<number> => {
  if (process.platform !== "darwin") {
    console.error("tabsmith service runs under macOS launchd")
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
      console.log(
        JSON.stringify(
          { label: plan.label, plist: plan.plistPath, program: plan.program, ...status, ...extra },
          null,
          2,
        ),
      )
      return
    }
    console.log(`label: ${plan.label}`)
    console.log(`plist: ${plan.plistPath}`)
    console.log(`program: ${plan.program.join(" ")}`)
    console.log(`state: ${status.state}${status.pid === undefined ? "" : ` (pid ${status.pid})`}`)
    console.log(`stdout log: ${plan.stdoutPath}`)
    console.log(`stderr log: ${plan.stderrPath}`)
  }

  const start = async (): Promise<number> => {
    if (!existsSync(plan.plistPath)) {
      console.error("no launchd service installed; run tabsmith service install first")
      return 1
    }
    const result = await restart(plan)
    if (result.ok) {
      return 0
    }
    console.error(`failed to load the launchd service: ${result.stderr || result.stdout}`)
    return 1
  }

  let exitCode = 0
  switch (action) {
    case "install":
      unload(plan)
      writePlist(plan)
      if (!json) {
        console.log(`wrote ${plan.plistPath}`)
      }
      exitCode = await start()
      break
    case "start":
    case "restart":
      exitCode = await start()
      break
    case "stop": {
      const result = unload(plan)
      const status = readStatus(plan)
      if (json) {
        present(status, { ok: !status.loaded, stopped: !status.loaded })
      } else {
        console.log("stopped. Remove the plist with: tabsmith service uninstall")
      }
      if (!result.ok && status.loaded) {
        console.error(`failed to stop the launchd service: ${result.stderr || result.stdout}`)
        return 1
      }
      return 0
    }
    case "uninstall": {
      unload(plan)
      removePlist(plan)
      const status = readStatus(plan)
      if (json) {
        present(status, { ok: true, removed: true })
      } else {
        console.log(`removed ${plan.plistPath}`)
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
