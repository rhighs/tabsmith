import {
  BROWSER_LABELS,
  BROWSER_NAME_RULE,
  type BrowserRecord,
  isBrowserName,
  isInstallId,
  isRecord,
} from "./bridge-protocol.ts"
import type { BrowserConnection, SocketData } from "./browser-connection.ts"
import { createSerialQueue } from "./serial-queue.ts"

export class BrowserNameError extends Error {}

export type RegistryOptions = {
  readonly stored: unknown
  readonly legacyToken: string | undefined
  readonly now: () => number
  readonly sameSecret: (a: string, b: string) => boolean
  readonly connect: (record: BrowserRecord) => BrowserConnection
  readonly persist: (records: readonly BrowserRecord[]) => Promise<void>
}

export type PairingIdentity = Pick<SocketData, "browser" | "installId" | "label">

export type BrowserRegistry = {
  readonly browsers: readonly BrowserConnection[]
  save(): Promise<void>
  find(name: string): BrowserConnection
  pick(name: string | undefined, params: unknown): BrowserConnection
  suggestName(identity: PairingIdentity): string
  pair(
    identity: PairingIdentity,
    token: string,
    name: string | undefined,
    onPaired: (browser: BrowserConnection) => void,
  ): Promise<BrowserConnection>
  adoptInstallId(browser: BrowserConnection, installId: string): Promise<void>
  remove(browser: BrowserConnection): Promise<void>
}

const DEFAULT_NAME = "default"

const NOT_PAIRED =
  "browser bridge: extension not connected (not paired): run tabsmith pair or click Connect in Tabsmith Browser Bridge"

const parseRecord = (value: unknown): BrowserRecord | undefined => {
  if (!isRecord(value) || !isBrowserName(value.name)) {
    return
  }
  if (typeof value.token !== "string" || value.token.length === 0) {
    return
  }
  if (typeof value.pairedAt !== "number") {
    return
  }
  return {
    name: value.name,
    token: value.token,
    pairedAt: value.pairedAt,
    ...(isInstallId(value.installId) ? { installId: value.installId } : {}),
  }
}

const carriesTabId = (params: unknown): boolean =>
  isRecord(params) && (params.tabId !== undefined || params.tabIds !== undefined)

const listNames = (browsers: readonly BrowserConnection[]): string =>
  browsers.map((browser) => browser.name).join(", ")

export const createBrowserRegistry = (options: RegistryOptions): BrowserRegistry => {
  const { now, sameSecret, connect, persist } = options
  const enqueue = createSerialQueue()

  let browsers: readonly BrowserConnection[] = []

  const byInstallId = (installId: string | undefined) =>
    installId === undefined
      ? undefined
      : browsers.find((browser) => browser.record.installId === installId)

  const isStored = (record: BrowserRecord): boolean =>
    byInstallId(record.installId) !== undefined ||
    browsers.some(
      (browser) => browser.name === record.name || sameSecret(browser.record.token, record.token),
    )

  const freeName = (label: string | undefined): string => {
    const base = label !== undefined && BROWSER_LABELS.has(label) ? label : DEFAULT_NAME
    const taken = new Set(browsers.map((browser) => browser.name))
    let name = base
    for (let n = 2; taken.has(name); n += 1) {
      name = `${base}-${n}`
    }
    return name
  }

  const pairedAs = (identity: PairingIdentity) =>
    browsers.find((browser) => browser === identity.browser) ?? byInstallId(identity.installId)

  const claimName = (
    current: BrowserConnection | undefined,
    requested: string | undefined,
    label: string | undefined,
  ): string => {
    if (requested === undefined) {
      return current?.name ?? freeName(label)
    }
    if (!isBrowserName(requested)) {
      throw new BrowserNameError(BROWSER_NAME_RULE)
    }
    if (browsers.some((browser) => browser !== current && browser.name === requested)) {
      throw new BrowserNameError(
        `the name ${requested} belongs to another paired browser; choose another name or unpair that browser first`,
      )
    }
    return requested
  }

  const recordsWith = (browser: BrowserConnection, record: BrowserRecord) =>
    browsers.map((entry) => (entry === browser ? record : entry.record))

  const find = (name: string): BrowserConnection => {
    const browser = browsers.find((entry) => entry.name === name)
    if (browser) {
      return browser
    }
    if (browsers.length === 0) {
      throw new Error(NOT_PAIRED)
    }
    throw new Error(
      `browser bridge: no paired browser is named ${name}; paired browsers: ${listNames(browsers)}`,
    )
  }

  for (const value of Array.isArray(options.stored) ? options.stored : []) {
    const record = parseRecord(value)
    if (record && !isStored(record)) {
      browsers = [...browsers, connect(record)]
    }
  }

  if (options.legacyToken) {
    const record = { name: freeName(undefined), token: options.legacyToken, pairedAt: now() }
    if (!isStored(record)) {
      browsers = [...browsers, connect(record)]
    }
  }

  return {
    get browsers() {
      return browsers
    },

    save: () => enqueue(() => persist(browsers.map((browser) => browser.record))),

    find,

    pick(name, params) {
      if (name !== undefined) {
        return find(name)
      }
      const [first, ...others] = browsers
      if (!first) {
        throw new Error(NOT_PAIRED)
      }
      if (others.length === 0) {
        return first
      }
      if (carriesTabId(params)) {
        throw new Error(
          `browser bridge: several browsers are paired (${listNames(browsers)}) and each can have a tab with this id; name one with --browser <name>`,
        )
      }
      const connected = browsers.filter((browser) => browser.connected)
      if (connected.length > 1) {
        throw new Error(
          `browser bridge: several browsers are connected (${listNames(connected)}); name one with --browser <name>`,
        )
      }
      if (!connected[0]) {
        throw new Error(
          `browser bridge: extension not connected: none of the paired browsers (${listNames(browsers)}) is connected; open one and click Reconnect in Tabsmith Browser Bridge`,
        )
      }
      return connected[0]
    },

    suggestName: (identity) => pairedAs(identity)?.name ?? freeName(identity.label),

    pair: (identity, token, name, onPaired) =>
      enqueue(async () => {
        const known = byInstallId(identity.installId)
        const current = pairedAs(identity)
        const installId = current?.record.installId ?? (known ? undefined : identity.installId)
        const record: BrowserRecord = {
          name: claimName(current, name, identity.label),
          token,
          pairedAt: now(),
          ...(installId === undefined ? {} : { installId }),
        }
        if (current) {
          await persist(recordsWith(current, record))
          current.record = record
          onPaired(current)
          return current
        }
        await persist([...browsers.map((browser) => browser.record), record])
        const added = connect(record)
        browsers = [...browsers, added]
        onPaired(added)
        return added
      }),

    adoptInstallId: (browser, installId) =>
      enqueue(async () => {
        if (!browsers.includes(browser) || browser.record.installId || byInstallId(installId)) {
          return
        }
        const record = { ...browser.record, installId }
        await persist(recordsWith(browser, record))
        browser.record = record
      }),

    remove: (browser) =>
      enqueue(async () => {
        const kept = browsers.filter((entry) => entry !== browser)
        await persist(kept.map((entry) => entry.record))
        browsers = kept
      }),
  }
}
