import { describe, expect, test } from "bun:test"
import { EXTENSION_CAPABILITIES } from "../src/bridge.ts"
import type { ChannelStatus } from "../src/channel.ts"
import { formatStatusLines } from "../src/cli-commands.ts"
import { doctorChannelChecks, formatCheckItem } from "../src/cli-doctor.ts"

const DISK_VERSION = "0.4.2"

describe("cli-state", () => {
  test("unavailable daemon reports skipped extension in doctor and unknown without paired in status", () => {
    const status: ChannelStatus = {
      mode: "unavailable",
      port: 47389,
      connected: false,
      paired: false,
      events: [],
      error: "no running bridge daemon on 127.0.0.1:47389",
    }

    const checks = doctorChannelChecks(status, DISK_VERSION)
    expect(checks).toHaveLength(2)
    expect(checks[0]).toEqual({
      name: "daemon",
      ok: false,
      detail:
        "bridge daemon not running on 127.0.0.1:47389; run tabsmith service start or tabsmith daemon",
    })
    expect(checks[1]).toEqual({
      name: "extension",
      ok: false,
      skipped: true,
      detail: "unavailable (daemon not running)",
    })

    const formattedChecks = checks.map(formatCheckItem)
    expect(formattedChecks).toEqual([
      "FAIL daemon: bridge daemon not running on 127.0.0.1:47389; run tabsmith service start or tabsmith daemon",
      "SKIP extension: unavailable (daemon not running)",
    ])
    expect(formattedChecks.join("\n")).not.toContain("not paired")

    const lines = formatStatusLines(status, DISK_VERSION)
    expect(lines).toEqual([
      "mode: unavailable",
      "port: 47389",
      "extension: unknown (daemon not running)",
      `extension disk version: ${DISK_VERSION}`,
      "hint: start the daemon with tabsmith service start (or tabsmith daemon)",
      "error: no running bridge daemon on 127.0.0.1:47389",
    ])
    expect(lines.some((line) => line.startsWith("paired:"))).toBe(false)
    expect(lines.join("\n")).not.toContain("not paired")
  })

  test("unpaired reachable daemon reports not paired in doctor and paired: no in status", () => {
    const status: ChannelStatus = {
      mode: "proxy",
      port: 47389,
      connected: false,
      paired: false,
      owner: { pid: 1234 },
      events: ["bridge started"],
    }

    const checks = doctorChannelChecks(status, DISK_VERSION)
    expect(checks).toEqual([
      {
        name: "daemon",
        ok: true,
        detail: "reachable on 127.0.0.1:47389 (pid 1234)",
      },
      {
        name: "extension",
        ok: false,
        detail: "not paired; run tabsmith pair or click Connect in Chrome",
      },
    ])
    expect(checks.map(formatCheckItem)).toEqual([
      "ok daemon: reachable on 127.0.0.1:47389 (pid 1234)",
      "FAIL extension: not paired; run tabsmith pair or click Connect in Chrome",
    ])

    const lines = formatStatusLines(status, DISK_VERSION)
    expect(lines).toEqual([
      "mode: proxy",
      "port: 47389",
      "daemon pid: 1234",
      "extension: not connected",
      "paired: no",
      `extension disk version: ${DISK_VERSION}`,
      "hint: run tabsmith pair or click Connect in Tabsmith Browser Bridge",
      "event: bridge started",
    ])
  })

  test("paired but disconnected extension reports reconnect guidance in doctor and status", () => {
    const status: ChannelStatus = {
      mode: "proxy",
      port: 47389,
      connected: false,
      paired: true,
      owner: { pid: 2345 },
      events: ["socket closed"],
    }

    const checks = doctorChannelChecks(status, DISK_VERSION)
    expect(checks).toEqual([
      {
        name: "daemon",
        ok: true,
        detail: "reachable on 127.0.0.1:47389 (pid 2345)",
      },
      {
        name: "extension",
        ok: false,
        detail:
          "paired but not connected; open Chrome and click Reconnect in Tabsmith Browser Bridge",
      },
    ])
    expect(checks.map(formatCheckItem)).toEqual([
      "ok daemon: reachable on 127.0.0.1:47389 (pid 2345)",
      "FAIL extension: paired but not connected; open Chrome and click Reconnect in Tabsmith Browser Bridge",
    ])

    const lines = formatStatusLines(status, DISK_VERSION)
    expect(lines).toEqual([
      "mode: proxy",
      "port: 47389",
      "daemon pid: 2345",
      "extension: not connected",
      "paired: yes",
      `extension disk version: ${DISK_VERSION}`,
      "hint: check Chrome is open and click Reconnect in Tabsmith Browser Bridge",
      "event: socket closed",
    ])
  })

  test("stale connected extension reports reload warning in doctor and stale line in status", () => {
    const status: ChannelStatus = {
      mode: "proxy",
      port: 47389,
      connected: true,
      paired: true,
      owner: { pid: 3456 },
      extension: {
        version: "0.4.1",
        versionName: "0.4.1",
        capabilities: [...EXTENSION_CAPABILITIES],
      },
      events: ["extension authenticated"],
    }

    const checks = doctorChannelChecks(status, DISK_VERSION)
    expect(checks).toEqual([
      {
        name: "daemon",
        ok: true,
        detail: "reachable on 127.0.0.1:47389 (pid 3456)",
      },
      {
        name: "extension",
        ok: false,
        detail: `stale extension (loaded 0.4.1, disk ${DISK_VERSION}); run tabsmith extension reload`,
      },
    ])
    expect(checks.map(formatCheckItem)).toEqual([
      "ok daemon: reachable on 127.0.0.1:47389 (pid 3456)",
      `FAIL extension: stale extension (loaded 0.4.1, disk ${DISK_VERSION}); run tabsmith extension reload`,
    ])

    const lines = formatStatusLines(status, DISK_VERSION)
    expect(lines).toEqual([
      "mode: proxy",
      "port: 47389",
      "daemon pid: 3456",
      "extension: connected",
      "paired: yes",
      "extension loaded version: 0.4.1",
      `extension disk version: ${DISK_VERSION}`,
      `stale: loaded 0.4.1, disk ${DISK_VERSION}; run tabsmith extension reload or reload at chrome://extensions`,
      "event: extension authenticated",
    ])
  })

  test("an older build with the same version is called an older build, not a version mismatch", () => {
    const status: ChannelStatus = {
      mode: "proxy",
      port: 47389,
      connected: true,
      paired: true,
      extension: { version: DISK_VERSION, capabilities: ["page.text"] },
      events: [],
    }

    expect(doctorChannelChecks(status, DISK_VERSION).at(-1)).toEqual({
      name: "extension",
      ok: false,
      detail: `stale extension (loaded an older build of ${DISK_VERSION}); run tabsmith extension reload`,
    })
    expect(formatStatusLines(status, DISK_VERSION)).toContain(
      `stale: loaded an older build of ${DISK_VERSION}; run tabsmith extension reload or reload at chrome://extensions`,
    )
  })

  test("connected up-to-date extension passes doctor and limits status events to last 6", () => {
    const status: ChannelStatus = {
      mode: "owner",
      port: 47389,
      connected: true,
      paired: true,
      extension: {
        version: DISK_VERSION,
        versionName: DISK_VERSION,
        capabilities: [...EXTENSION_CAPABILITIES],
      },
      events: ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"],
    }

    const checks = doctorChannelChecks(status, DISK_VERSION)
    expect(checks).toEqual([
      {
        name: "daemon",
        ok: true,
        detail: "reachable on 127.0.0.1:47389",
      },
      {
        name: "extension",
        ok: true,
        detail: `connected (v${DISK_VERSION})`,
      },
    ])
    expect(checks.map(formatCheckItem)).toEqual([
      "ok daemon: reachable on 127.0.0.1:47389",
      `ok extension: connected (v${DISK_VERSION})`,
    ])

    const lines = formatStatusLines(status, DISK_VERSION)
    expect(lines).toEqual([
      "mode: owner",
      "port: 47389",
      "extension: connected",
      "paired: yes",
      `extension loaded version: ${DISK_VERSION}`,
      `extension disk version: ${DISK_VERSION}`,
      "event: e3",
      "event: e4",
      "event: e5",
      "event: e6",
      "event: e7",
      "event: e8",
    ])
  })
})
