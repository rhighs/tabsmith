const LABEL_BY_BRAND = [
  ["Brave", "brave"],
  ["Microsoft Edge", "edge"],
  ["Arc", "arc"],
  ["Google Chrome", "chrome"],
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
  const brands = new Set(nav.userAgentData?.brands.map(({ brand }) => brand))
  const known = LABEL_BY_BRAND.find(([brand]) => brands.has(brand))
  return known ? known[1] : "chromium"
}
