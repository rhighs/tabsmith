;(ask) => {
  if (window !== window.top) {
    return
  }
  const isOwn = ({ target, addedNodes, removedNodes }) =>
    Boolean(target.closest?.("[data-tabsmith-annotate]")) ||
    [...addedNodes, ...removedNodes].every(
      (node) =>
        node.localName === "tabsmith-cursor" || node.hasAttribute?.("data-tabsmith-annotate"),
    )

  const watch = () => {
    const page = { changedAt: Date.now() }
    new MutationObserver((records) => {
      if (!records.every(isOwn)) {
        page.changedAt = Date.now()
      }
    }).observe(document, { childList: true, subtree: true })
    return page
  }

  globalThis.tabsmithPage ??= watch()
  if (!ask) {
    return
  }

  const { quietMs, reactedMs, actedAt, giveUpAt } = ask
  const page = globalThis.tabsmithPage
  const quietAt = () => (page.changedAt >= actedAt ? page.changedAt + reactedMs : actedAt + quietMs)

  return new Promise((resolve) => {
    const check = () => {
      const now = Date.now()
      const left = document.readyState === "loading" ? 10 : quietAt() - now
      if (left <= 0) {
        resolve(true)
        return
      }
      const budget = giveUpAt - now
      if (budget <= 0) {
        resolve(false)
        return
      }
      setTimeout(check, Math.min(left, budget))
    }
    check()
  })
}
