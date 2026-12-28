const SPECIFIC_BRANDS = [
  ["Brave", "brave"],
  ["Microsoft Edge", "edge"],
  ["Vivaldi", "vivaldi"],
  ["Opera", "opera"],
  ["Opera GX", "opera"],
  ["Dia", "dia"],
  ["Arc", "arc"],
]

const USER_AGENT_LABELS = [
  [/\bVivaldi\//i, "vivaldi"],
  [/\bOPR\//i, "opera"],
  [/\bDia\//i, "dia"],
  [/\bEdg\//i, "edge"],
]

let lastRead = Promise.resolve()

async function loadInstallId() {
  const stored = await chrome.storage.local.get("installId")
  if (typeof stored.installId === "string" && stored.installId.length > 0) {
    return stored.installId
  }
  const installId = crypto.randomUUID()
  await chrome.storage.local.set({ installId })
  return installId
}

export function readInstallId() {
  const read = lastRead.then(loadInstallId)
  lastRead = read.catch(() => undefined)
  return read
}

export function browserLabel(nav = navigator) {
  if (nav.brave) {
    return "brave"
  }
  const brands = new Set(nav.userAgentData?.brands?.map(({ brand }) => brand))
  const specific = SPECIFIC_BRANDS.find(([brand]) => brands.has(brand))
  if (specific) {
    return specific[1]
  }
  const ua = typeof nav.userAgent === "string" ? nav.userAgent : ""
  const fromUa = USER_AGENT_LABELS.find(([pattern]) => pattern.test(ua))
  if (fromUa) {
    return fromUa[1]
  }
  if (brands.has("Google Chrome")) {
    return "chrome"
  }
  return "chromium"
}
