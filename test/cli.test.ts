import { describe, expect, test } from "bun:test"
import { parseArgs, parseDragTarget, stringFlag } from "../src/cli-args.ts"

describe("cli-args", () => {
  test("preserves = characters inside --flag=value", () => {
    const parsed = parseArgs([
      '--selector=input[name="email"]',
      "--wait-url=https://app.test/cb?code=123&state=abc",
      "--text=a=b=c",
    ])
    expect(stringFlag(parsed.flags, "selector")).toBe('input[name="email"]')
    expect(stringFlag(parsed.flags, "wait-url")).toBe("https://app.test/cb?code=123&state=abc")
    expect(stringFlag(parsed.flags, "text")).toBe("a=b=c")
  })

  test("fill --submit does not swallow target=value pairs", () => {
    const parsed = parseArgs(["--submit", "App Name=Tabsmith", "#country=Germany"])
    expect(parsed.flags.submit).toBe(true)
    expect(parsed.positionals).toEqual(["App Name=Tabsmith", "#country=Germany"])

    const named = parseArgs(["--submit", "Save", "App Name=Tabsmith"])
    expect(named.flags.submit).toBe("Save")
    expect(named.positionals).toEqual(["App Name=Tabsmith"])
  })

  test("rejects unknown flags and missing flag values", () => {
    expect(() => parseArgs(["--tabId", "5"])).toThrow("unknown flag: --tabId")
    expect(() => parseArgs(["--tab"])).toThrow("--tab requires a value")
    expect(() => parseArgs(["--out", "--json"])).toThrow("--out requires a value")
  })

  test("supports -- separator for positional arguments starting with --", () => {
    const parsed = parseArgs(["--tab", "7", "--", "--literal"])
    expect(parsed.flags.tab).toBe("7")
    expect(parsed.positionals).toEqual(["--literal"])
  })

  test("parses drag-to coordinates, refs, and smart targets", () => {
    expect(parseDragTarget("120,240")).toEqual({ x: 120, y: 240 })
    expect(parseDragTarget("e12")).toEqual({ ref: "e12" })
    expect(parseDragTarget("Drop zone")).toEqual({ smartTarget: "Drop zone" })
  })
})
