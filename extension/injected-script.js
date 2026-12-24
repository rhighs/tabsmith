const scriptCache = new Map()

export async function injectedScript(name) {
  const cached = scriptCache.get(name)
  if (cached !== undefined) {
    return cached
  }
  const response = await fetch(chrome.runtime.getURL(`injected/${name}.js`))
  if (!response.ok) {
    throw new Error(`injected script ${name} failed (${response.status})`)
  }
  const text = (await response.text()).replace(/^\s*;+/, "")
  scriptCache.set(name, text)
  return text
}
