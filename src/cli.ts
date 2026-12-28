#!/usr/bin/env bun
import path from "node:path"
import {
  buttonFlag,
  consoleLevelFlag,
  dialogFlag,
  dialogPolicyFlag,
  floatFlag,
  imageFormatFlag,
  numberFlag,
  numberListFlag,
  observeFlag,
  parseArgs,
  parseDragTarget,
  scrollDirectionFlag,
  stringFlag,
  usage,
  waitForFlags,
} from "./cli-args.ts"
import {
  failCommand,
  listBrowsers,
  parseFillFields,
  parseJsonSteps,
  printStatus,
  reloadExtension,
  removeBrowser,
  runCopy,
  runPair,
  withObservedTool,
  withTool,
} from "./cli-commands.ts"
import { runDoctor } from "./cli-doctor.ts"
import { runServiceCommand } from "./cli-service.ts"
import { runUpdate } from "./cli-update.ts"
import { extensionPath, VERSION } from "./config.ts"
import { startDaemon } from "./runtime.ts"
import * as browser from "./tools.ts"

const run = async (): Promise<number> => {
  const command = process.argv[2] ?? "--help"
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(usage)
    return 0
  }
  if (command === "version" || command === "--version") {
    console.log(VERSION)
    return 0
  }

  const { flags, positionals } = parseArgs(process.argv.slice(3))
  if (flags.help === true) {
    console.log(usage)
    return 0
  }
  const json = flags.json === true
  const reveal = flags.reveal === true
  const tabId = numberFlag(flags, "tab")
  const tabIds = numberListFlag(flags, "tabs")

  switch (command) {
    case "daemon":
      await startDaemon({ envFile: stringFlag(flags, "env-file") })
      return 0
    case "doctor":
      return runDoctor(flags)
    case "update":
      return runUpdate(flags)
    case "pair":
      return runPair(flags)
    case "browsers": {
      const [action, name] = positionals
      if (action === undefined) {
        return listBrowsers(flags)
      }
      if (action !== "remove") {
        return failCommand(`Unknown browsers action: ${action}`)
      }
      return name === undefined
        ? failCommand("browsers remove needs a browser name")
        : removeBrowser(flags, name)
    }
    case "status":
      return printStatus(flags)
    case "tabs":
      return withTool(flags, (state) =>
        browser.tabs(state, {
          agentOnly: flags.agent === true,
          filter: stringFlag(flags, "filter"),
          limit: numberFlag(flags, "limit"),
          reveal,
        }),
      )
    case "open": {
      if (positionals.length === 0) {
        return failCommand("open needs at least one URL")
      }
      const active = flags.active === true ? true : undefined
      const keepOpen = flags["keep-open"] === true ? true : undefined
      const idOnly = flags.id === true ? true : undefined
      return withTool(flags, (state) =>
        positionals.length > 1
          ? browser.open(state, undefined, { urls: positionals, active, keepOpen, idOnly })
          : browser.open(state, positionals[0], { active, keepOpen, idOnly }),
      )
    }
    case "close":
      return withTool(flags, (state) =>
        browser.close(state, {
          tabId,
          tabIds,
          all: flags.all === true,
          force: flags.force === true,
        }),
      )
    case "group":
      return withTool(flags, (state) => browser.group(state, tabId))
    case "activate":
      return withTool(flags, (state) => browser.activate(state, tabId))
    case "snapshot":
      return withTool(flags, (state) =>
        browser.snapshot(state, tabId, {
          tabIds,
          scope: stringFlag(flags, "scope"),
          filter: stringFlag(flags, "filter"),
          limit: numberFlag(flags, "limit"),
          diff: flags.diff === true,
          ax: flags.ax === true,
          boxes: flags.boxes === true,
          waitFor: waitForFlags(flags),
          reveal,
        }),
      )
    case "text":
      return withTool(flags, (state) =>
        browser.text(state, tabId, {
          tabIds,
          selector: stringFlag(flags, "selector"),
          maxChars: numberFlag(flags, "max-chars"),
          waitFor: waitForFlags(flags),
          reveal,
        }),
      )
    case "eval": {
      const expression = positionals.join(" ").trim()
      if (!expression) {
        return failCommand("eval needs a JavaScript expression")
      }
      return withTool(flags, (state) =>
        browser.evalCode(state, {
          tabId,
          expression,
          out: stringFlag(flags, "out"),
          reveal,
        }),
      )
    }
    case "viewport":
      return withTool(flags, (state) =>
        browser.viewport(state, {
          tabId,
          width: numberFlag(flags, "width"),
          height: numberFlag(flags, "height"),
          dpr: floatFlag(flags, "dpr"),
          mobile: flags.mobile === true,
          colorScheme: stringFlag(flags, "color-scheme"),
          reset: flags.reset === true,
        }),
      )
    case "copy":
      return runCopy(flags, tabId)
    case "navigate": {
      const url = positionals[0]
      const action =
        flags.back === true
          ? "back"
          : flags.forward === true
            ? "forward"
            : flags.reload === true
              ? "reload"
              : undefined
      if (url === undefined && action === undefined) {
        return failCommand("navigate needs a URL or --back / --forward / --reload")
      }
      return withObservedTool(flags, tabId, (state) =>
        browser.navigate(state, tabId, url, {
          action,
          dialog: dialogFlag(flags),
          dialogPrompt: stringFlag(flags, "dialog-prompt"),
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    }
    case "pointer": {
      const ref = stringFlag(flags, "ref")
      const selector = stringFlag(flags, "selector")
      const smartTarget = stringFlag(flags, "target")
      const x = floatFlag(flags, "x")
      const y = floatFlag(flags, "y")
      if (
        ref === undefined &&
        selector === undefined &&
        smartTarget === undefined &&
        (x === undefined || y === undefined)
      ) {
        return failCommand("pointer needs --ref, --selector, --target, or both --x and --y")
      }
      return withObservedTool(flags, tabId, (state) =>
        browser.pointer(state, {
          tabId,
          ref,
          selector,
          smartTarget,
          x,
          y,
          click: flags.click === true,
          button: buttonFlag(flags),
          modifiers: stringFlag(flags, "modifiers"),
          clickCount: numberFlag(flags, "click-count"),
          dragTo: parseDragTarget(stringFlag(flags, "drag-to")),
          clipboard: flags.clipboard === true,
          text: stringFlag(flags, "text"),
          replace: flags.replace === true,
          keystrokes: flags.keystrokes === true,
          dialog: dialogFlag(flags),
          dialogPrompt: stringFlag(flags, "dialog-prompt"),
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    }
    case "scroll":
      return withObservedTool(flags, tabId, (state) =>
        browser.scroll(state, {
          tabId,
          direction: scrollDirectionFlag(flags, positionals[0]),
          amount: numberFlag(flags, "amount"),
          wheel: flags.wheel === true,
          ref: stringFlag(flags, "ref"),
          selector: stringFlag(flags, "selector"),
          intoView: flags["into-view"] === true,
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    case "key": {
      const chord = positionals[0]
      if (chord === undefined) {
        return failCommand("key needs a key name or chord (e.g. Enter, ArrowDown, Meta+A)")
      }
      return withObservedTool(flags, tabId, (state) =>
        browser.key(state, {
          tabId,
          key: chord,
          repeat: numberFlag(flags, "repeat"),
          ref: stringFlag(flags, "ref"),
          selector: stringFlag(flags, "selector"),
          dialog: dialogFlag(flags),
          dialogPrompt: stringFlag(flags, "dialog-prompt"),
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    }
    case "dialog": {
      const action =
        flags.accept === true ? "accept" : flags.dismiss === true ? "dismiss" : dialogFlag(flags)
      return withObservedTool(flags, tabId, (state) =>
        browser.dialog(state, {
          tabId,
          action,
          promptText: stringFlag(flags, "prompt"),
          policy: dialogPolicyFlag(flags),
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    }
    case "console":
      return withTool(flags, (state) =>
        browser.consoleLogs(state, {
          tabId,
          tabIds,
          level: consoleLevelFlag(flags),
          filter: stringFlag(flags, "filter"),
          limit: numberFlag(flags, "limit"),
          clear: flags.clear === true,
          reveal,
        }),
      )
    case "network": {
      const bodyId = stringFlag(flags, "body")
      if (bodyId !== undefined) {
        return withTool(flags, (state) =>
          browser.networkBody(state, { tabId, requestId: bodyId, reveal }),
        )
      }
      return withTool(flags, (state) =>
        browser.networkLogs(state, {
          tabId,
          tabIds,
          failedOnly: flags.failed === true,
          statusMin: numberFlag(flags, "status-min"),
          type: stringFlag(flags, "type"),
          urlFilter: stringFlag(flags, "url"),
          limit: numberFlag(flags, "limit"),
          clear: flags.clear === true,
          reveal,
        }),
      )
    }
    case "upload": {
      if (positionals.length === 0) {
        return failCommand("upload needs at least one file path")
      }
      return withObservedTool(flags, tabId, (state) =>
        browser.upload(state, {
          tabId,
          ref: stringFlag(flags, "ref"),
          selector: stringFlag(flags, "selector"),
          files: positionals,
          waitFor: waitForFlags(flags),
          observe: observeFlag(flags),
          reveal,
        }),
      )
    }
    case "batch": {
      const steps = await parseJsonSteps(flags)
      return withObservedTool(flags, tabId, (state) =>
        browser.batch(state, {
          tabId,
          steps,
          observe: observeFlag(flags),
          dialog: dialogFlag(flags),
          dialogPrompt: stringFlag(flags, "dialog-prompt"),
          timeoutMs: numberFlag(flags, "timeout"),
          reveal,
        }),
      )
    }
    case "fill": {
      const fields = parseFillFields(flags, positionals)
      const rawSubmit = flags.submit
      const submit =
        rawSubmit === true ? true : typeof rawSubmit === "string" ? rawSubmit : undefined
      return withObservedTool(flags, tabId, (state) =>
        browser.fill(state, {
          tabId,
          fields,
          submit,
          observe: observeFlag(flags),
          dialog: dialogFlag(flags),
          dialogPrompt: stringFlag(flags, "dialog-prompt"),
          timeoutMs: numberFlag(flags, "timeout"),
          reveal,
        }),
      )
    }
    case "screenshot":
      return withObservedTool(flags, tabId, (state) =>
        browser.screenshot(state, tabId, {
          tabIds,
          annotate: flags.annotate === true,
          fullPage: flags["full-page"] === true,
          format: imageFormatFlag(flags),
          quality: numberFlag(flags, "quality"),
          ref: stringFlag(flags, "ref"),
          selector: stringFlag(flags, "selector"),
          waitFor: waitForFlags(flags),
          reveal,
        }),
      )
    case "service":
      return runServiceCommand(positionals[0] ?? "status", json)
    case "extension": {
      const action = positionals[0]
      if (action === "reload") {
        return reloadExtension(flags)
      }
      if (action === "path") {
        console.log(path.resolve(extensionPath()))
        return 0
      }
      return failCommand(`Unknown extension action: ${action ?? "(missing)"}`)
    }
    case "extension-path":
      console.log(path.resolve(extensionPath()))
      return 0
    default:
      return failCommand(`Unknown command: ${command}`)
  }
}

try {
  process.exitCode = await run()
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
