import { VERSION } from "./config.ts"
import type {
  ConsoleLevelInput,
  DialogActionInput,
  DialogPolicyInput,
  ObserveMode,
  ScrollDirectionInput,
  WaitForInput,
  WaitForStateInput,
} from "./tools.ts"

const BOOLEAN_FLAGS = new Set([
  "json",
  "verbose",
  "click",
  "clipboard",
  "replace",
  "keystrokes",
  "help",
  "reveal",
  "annotate",
  "full-page",
  "active",
  "keep-open",
  "id",
  "all",
  "force",
  "agent",
  "diff",
  "ax",
  "boxes",
  "accept",
  "dismiss",
  "clear",
  "failed",
  "back",
  "forward",
  "reload",
  "into-view",
  "wheel",
  "mobile",
  "reset",
  "check",
  "no-restart",
])

const KNOWN_FLAGS = new Set([
  ...BOOLEAN_FLAGS,
  "tab",
  "tabs",
  "browser",
  "name",
  "session",
  "scope",
  "filter",
  "limit",
  "selector",
  "max-chars",
  "ref",
  "target",
  "x",
  "y",
  "button",
  "modifiers",
  "click-count",
  "drag-to",
  "text",
  "direction",
  "amount",
  "repeat",
  "dialog",
  "dialog-prompt",
  "prompt",
  "policy",
  "level",
  "status-min",
  "type",
  "url",
  "body",
  "steps",
  "file",
  "env-file",
  "fields",
  "submit",
  "timeout",
  "out",
  "format",
  "quality",
  "observe",
  "wait-selector",
  "wait-text",
  "wait-url",
  "wait-state",
  "wait-timeout",
  "width",
  "height",
  "dpr",
  "color-scheme",
  "version",
])

export type ParsedArgs = {
  readonly flags: Readonly<Record<string, string | true>>
  readonly positionals: readonly string[]
}

export const parseArgs = (argv: readonly string[]): ParsedArgs => {
  const flags: Record<string, string | true> = {}
  const positionals: string[] = []
  let restPositional = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (restPositional) {
      positionals.push(arg)
      continue
    }
    if (arg === "--") {
      restPositional = true
      continue
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg)
      continue
    }
    const body = arg.slice(2)
    const eq = body.indexOf("=")
    const name = eq === -1 ? body : body.slice(0, eq)
    const inline = eq === -1 ? undefined : body.slice(eq + 1)
    if (!KNOWN_FLAGS.has(name)) {
      throw new Error(`unknown flag: --${name}`)
    }
    if (inline !== undefined) {
      flags[name] = inline
      continue
    }
    const next = argv[index + 1]
    if (name === "submit") {
      if (next !== undefined && !next.startsWith("--") && !next.includes("=")) {
        flags[name] = next
        index += 1
      } else {
        flags[name] = true
      }
      continue
    }
    if (!BOOLEAN_FLAGS.has(name)) {
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`--${name} requires a value`)
      }
      flags[name] = next
      index += 1
      continue
    }
    flags[name] = true
  }
  return { flags, positionals }
}

export const numberFlag = (flags: ParsedArgs["flags"], name: string): number | undefined => {
  const raw = flags[name]
  if (raw === undefined || raw === true) {
    return undefined
  }
  const value = Number(raw)
  if (!Number.isInteger(value)) {
    throw new Error(`--${name} must be an integer`)
  }
  return value
}

export const floatFlag = (flags: ParsedArgs["flags"], name: string): number | undefined => {
  const raw = flags[name]
  if (raw === undefined || raw === true) {
    return undefined
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} must be a number`)
  }
  return value
}

export const stringFlag = (flags: ParsedArgs["flags"], name: string): string | undefined => {
  const raw = flags[name]
  return raw === undefined || raw === true ? undefined : raw
}

export const numberListFlag = (flags: ParsedArgs["flags"], name: string): number[] | undefined => {
  const raw = stringFlag(flags, name)
  if (raw === undefined) {
    return undefined
  }
  const values = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const n = Number(part)
      if (!Number.isInteger(n)) {
        throw new Error(`--${name} must be comma-separated integers`)
      }
      return n
    })
  return values.length > 0 ? values : undefined
}

const waitStateFlag = (flags: ParsedArgs["flags"]): WaitForStateInput | undefined => {
  const raw = stringFlag(flags, "wait-state")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "attached" || raw === "visible" || raw === "hidden" || raw === "detached") {
    return raw
  }
  throw new Error("--wait-state must be attached, visible, hidden, or detached")
}

export const waitForFlags = (flags: ParsedArgs["flags"]): WaitForInput | undefined => {
  const selector = stringFlag(flags, "wait-selector")
  const text = stringFlag(flags, "wait-text")
  const url = stringFlag(flags, "wait-url")
  const state = waitStateFlag(flags)
  const timeoutMs = numberFlag(flags, "wait-timeout")
  if (selector === undefined && text === undefined && url === undefined) {
    return undefined
  }
  return { selector, text, url, state, timeoutMs }
}

export const observeFlag = (flags: ParsedArgs["flags"]): ObserveMode | undefined => {
  const raw = stringFlag(flags, "observe")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "none" || raw === "snapshot" || raw === "text" || raw === "screenshot") {
    return raw
  }
  throw new Error("--observe must be none, snapshot, text, or screenshot")
}

export const buttonFlag = (flags: ParsedArgs["flags"]): "left" | "right" | "middle" | undefined => {
  const raw = stringFlag(flags, "button")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "left" || raw === "right" || raw === "middle") {
    return raw
  }
  throw new Error("--button must be left, right, or middle")
}

export const imageFormatFlag = (
  flags: ParsedArgs["flags"],
): "png" | "jpeg" | "webp" | undefined => {
  const raw = stringFlag(flags, "format")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "png" || raw === "jpeg" || raw === "webp") {
    return raw
  }
  throw new Error("--format must be png, jpeg, or webp")
}

export const dialogFlag = (flags: ParsedArgs["flags"]): DialogActionInput | undefined => {
  const raw = stringFlag(flags, "dialog")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "accept" || raw === "dismiss") {
    return raw
  }
  throw new Error("--dialog must be accept or dismiss")
}

export const dialogPolicyFlag = (flags: ParsedArgs["flags"]): DialogPolicyInput | undefined => {
  const raw = stringFlag(flags, "policy")
  if (raw === undefined) {
    return undefined
  }
  if (raw === "accept" || raw === "dismiss" || raw === "none") {
    return raw
  }
  throw new Error("--policy must be accept, dismiss, or none")
}

export const consoleLevelFlag = (flags: ParsedArgs["flags"]): ConsoleLevelInput | undefined => {
  const raw = stringFlag(flags, "level")
  if (raw === undefined) {
    return undefined
  }
  if (
    raw === "all" ||
    raw === "error" ||
    raw === "warn" ||
    raw === "info" ||
    raw === "log" ||
    raw === "debug"
  ) {
    return raw
  }
  throw new Error("--level must be all, error, warn, info, log, or debug")
}

export const scrollDirectionFlag = (
  flags: ParsedArgs["flags"],
  positional?: string,
): ScrollDirectionInput | undefined => {
  const raw = stringFlag(flags, "direction") ?? positional
  if (raw === undefined) {
    return undefined
  }
  if (
    raw === "up" ||
    raw === "down" ||
    raw === "left" ||
    raw === "right" ||
    raw === "top" ||
    raw === "bottom"
  ) {
    return raw
  }
  throw new Error("--direction must be up, down, left, right, top, or bottom")
}

export const parseDragTarget = (
  raw: string | undefined,
):
  | { ref?: string; selector?: string; smartTarget?: string; x?: number; y?: number }
  | undefined => {
  if (raw === undefined) {
    return undefined
  }
  const coords = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(raw.trim())
  if (coords) {
    return { x: Number(coords[1]), y: Number(coords[2]) }
  }
  if (/^e\d{1,5}$/.test(raw.trim())) {
    return { ref: raw.trim() }
  }
  return { smartTarget: raw.trim() }
}

export const usage = `tabsmith ${VERSION}

Usage:
  tabsmith daemon          Run the local bridge daemon on 127.0.0.1
  tabsmith service [install|start|stop|restart|uninstall|status] [--json]
                           Manage the bridge daemon (launchd, systemd, or Windows logon task)
  tabsmith doctor [--json] Check daemon, service, binary freshness, and extension health
  tabsmith update [--check] [--version X.Y.Z] [--force] [--no-restart] [--json]
                           Install the latest release, then restart the daemon and reload the
                           extension
  tabsmith status [--json] Show bridge and extension state
  tabsmith pair [--name name]
                           Print a pairing code, wait for that pairing, and name the browser
  tabsmith browsers [--json]
                           List paired browsers, connected or not
  tabsmith browsers remove <name>
                           Unpair one browser
  tabsmith tabs [--agent] [--filter text] [--limit n] [--reveal]
                           List open Chrome tabs
  tabsmith open <url...> [--active] [--keep-open] [--id]
                           Open URL(s) in background agent tabs
  tabsmith close [--tab n | --tabs n,m | --all] [--force]
                           Close one, several, or session agent tabs
  tabsmith group [--tab n] Move a tab into the Tabsmith group
  tabsmith activate [--tab n]
                           Focus a tab and its Chrome window
  tabsmith snapshot [--tab n | --tabs n,m] [--scope css] [--filter text] [--limit n] [--diff] [--ax] [--boxes] [--reveal]
                           List interactive elements, accessibility tree (--ax), or delta (--diff)
  tabsmith text [--tab n | --tabs n,m] [--selector css] [--max-chars n] [--reveal]
                           Read visible page text (pierces shadow DOM and same-origin iframes)
  tabsmith eval <expr> [--tab n] [--out file] [--reveal]
                           Evaluate JavaScript in page context
  tabsmith pointer (--ref e1 | --selector css | --target text | --x n --y n)
                   [--click] [--button left|right|middle] [--modifiers Mod+...] [--click-count 2|3]
                   [--drag-to ref|css|x,y] [--clipboard] [--text s] [--replace] [--keystrokes]
                   [--dialog accept|dismiss] [--dialog-prompt s] [--observe mode] [--tab n]
                           Move, click, drag, type, or select native <select> options
  tabsmith scroll [up|down|left|right|top|bottom] [--amount n] [--wheel] [--ref e1 | --selector css] [--into-view] [--observe mode] [--tab n]
                           Scroll the viewport or an element, or dispatch CDP wheel events
  tabsmith key <chord> [--repeat n] [--ref e1 | --selector css] [--dialog accept|dismiss] [--observe mode] [--tab n]
                           Press a named key or chord (Enter, ArrowDown, Meta+A, Meta+Shift+Z)
  tabsmith dialog [--accept | --dismiss] [--prompt text] [--policy accept|dismiss|none] [--tab n]
                           Inspect or handle an open JS dialog, or set per-tab policy
  tabsmith console [--level error|warn|info|log|debug] [--filter text] [--limit n] [--clear] [--tab n | --tabs n,m]
                           Read buffered console logs, exceptions, and browser log entries
  tabsmith network [--failed] [--status-min n] [--type Fetch,XHR] [--url text] [--body reqId] [--limit n] [--clear] [--tab n | --tabs n,m]
                           Read buffered network requests or fetch one response body (--body)
  tabsmith upload <file...> [--ref e1 | --selector css] [--observe mode] [--tab n]
                           Attach allow-listed local file(s) to a file input
  tabsmith batch (--steps json | --file path|-) [--dialog accept|dismiss] [--observe mode] [--timeout ms] [--tab n]
                           Run up to 50 ordered steps in one round trip
  tabsmith fill (--fields json | target=value...) [--submit [target]] [--dialog accept|dismiss] [--observe mode] [--tab n]
                           Fill multiple form fields and optionally submit
  tabsmith copy (--ref e1 | --selector css) --out <file|-> [--tab n]
                           Copy a raw element value/text to a 0600 file (or stdout with --out -)
  tabsmith navigate (<url> | --back | --forward | --reload) [--dialog accept|dismiss] [--observe mode] [--tab n]
                           Load a URL or navigate tab history
  tabsmith screenshot [--tab n | --tabs n,m] [--annotate] [--full-page] [--ref e1 | --selector css] [--format png|jpeg|webp] [--quality n] [--out file|-]
                           Capture the tab(s) as an image
  tabsmith viewport [--width n --height n] [--dpr n] [--mobile] [--color-scheme dark|light|none] [--reset] [--tab n]
                           Emulate viewport dimensions, device pixel ratio, or color scheme
  tabsmith extension <reload|path>
                           Reload the extension service worker or print its unpacked path

Global flags:
  --browser <name>         Use this paired browser (or set TABSMITH_BROWSER). Needed when several
                           are connected, and with a tab id when several are paired
  --session <id>           Isolate tab ownership for parallel agents (or set TABSMITH_SESSION)
  --json                   Print structured JSON on stdout
  --verbose                Log bridge connection diagnostics to stderr
  --reveal                 Do not redact secret-looking values in output
  --observe <mode>         Return snapshot, text, or screenshot after an action
  --wait-selector <css>    Wait for a CSS selector
  --wait-text <text>       Wait for visible text
  --wait-url <pattern>     Wait for the tab URL (substring, * glob, or re:<pattern>)
  --wait-state <state>     Wait condition state: attached, visible, hidden, or detached
  --wait-timeout <ms>      Timeout for --wait-* flags (default 8000)

Environment:
  TABSMITH_PORT            Bridge port (default 47389)
  TABSMITH_BROWSER         Default browser name; --browser wins
  TABSMITH_SESSION         Default session ID for parallel CLI isolation
  TABSMITH_UPLOAD_DIRS     Colon-separated allow-listed directories for upload
  TABSMITH_DATA_DIR        State directory (default ~/.local/share/tabsmith)
`
