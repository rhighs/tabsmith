;(target) => {
  const REF_PATTERN = /^e\d{1,5}$/
  const PLAYWRIGHT_SELECTOR = /:has-text\(|:text\(|:text-is\(|>>|^text=|^role=|^xpath=/i
  const INTERACTIVE_TAGS = new Set([
    "a",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    "label",
  ])

  const unwrapControl = (found, preferInput) => {
    if (!found?.el) {
      return null
    }
    if (preferInput && found.el.tagName === "LABEL" && found.el.control) {
      return { el: found.el.control, frames: found.frames }
    }
    return found
  }

  const assertCssSelector = (selector) => {
    if (PLAYWRIGHT_SELECTOR.test(selector)) {
      throw new Error(
        `Playwright selector syntax is not valid CSS (${selector}); use --target <text> or snapshot --filter instead`,
      )
    }
  }

  const isElementVisible = (el) => {
    const win = el.ownerDocument?.defaultView || window
    let cur = el
    let guard = 0
    while (cur && cur.nodeType === 1 && guard < 20) {
      guard += 1
      if (cur.hasAttribute("inert")) {
        return false
      }
      const st = win.getComputedStyle(cur)
      if (
        st.display === "none" ||
        st.visibility === "hidden" ||
        st.visibility === "collapse" ||
        st.opacity === "0"
      ) {
        return false
      }
      cur = cur.parentElement
    }
    return true
  }

  const queryDeep = (root, selector, frames = []) => {
    try {
      const direct = root.querySelector(selector)
      if (direct) {
        return { el: direct, frames }
      }
    } catch {
      return null
    }
    const nodes = root.querySelectorAll ? root.querySelectorAll("*") : []
    for (const node of nodes) {
      if (node.shadowRoot) {
        const hit = queryDeep(node.shadowRoot, selector, frames)
        if (hit) {
          return hit
        }
      }
      if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
        try {
          if (node.contentDocument) {
            const hit = queryDeep(node.contentDocument, selector, [...frames, node])
            if (hit) {
              return hit
            }
          }
        } catch {
          void 0
        }
      }
    }
    return null
  }

  const depthOf = (el) => {
    let depth = 0
    let cur = el
    while (cur?.parentElement && depth < 64) {
      depth += 1
      cur = cur.parentElement
    }
    return depth
  }

  const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"])

  const nodeVisibleText = (node) => {
    const parts = []
    const walkText = (cur) => {
      if (cur.nodeType === 3) {
        if (cur.nodeValue) {
          parts.push(cur.nodeValue)
        }
        return
      }
      if (cur.nodeType !== 1 || SKIP_TEXT_TAGS.has(cur.tagName)) {
        return
      }
      if (cur.hasAttribute("hidden")) {
        return
      }
      for (const child of cur.childNodes) {
        walkText(child)
      }
    }
    walkText(node)
    return parts.join(" ").trim()
  }

  const LABELLED = "input, [aria-label], [placeholder], [title], [name]"
  const BUTTON_TYPES = new Set(["submit", "button", "reset"])

  const normalized = (text) =>
    String(text ?? "")
      .trim()
      .split(/\s+/)
      .join(" ")
      .toLowerCase()

  const findByTextDeep = (root, needle, preferInput, frames = []) => {
    const wanted = needle.trim().toLowerCase()
    const matches = []
    const withoutNeedle = new Set()

    const textOf = (el, tag) => {
      const covered = withoutNeedle.has(el.parentElement) && !el.hasAttribute("hidden")
      if (covered && !el.matches(LABELLED)) {
        withoutNeedle.add(el)
        return ""
      }
      const own = normalized(nodeVisibleText(el))
      if (own) {
        if (!own.includes(wanted)) {
          withoutNeedle.add(el)
        }
        return own
      }
      const isButton = tag === "input" && BUTTON_TYPES.has(String(el.type || "").toLowerCase())
      return normalized(
        (isButton && el.value) ||
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          el.getAttribute("title") ||
          el.getAttribute("name"),
      )
    }

    const isShown = (el) => {
      const rect = el.getBoundingClientRect()
      return (
        rect.width >= 4 &&
        rect.height >= 4 &&
        isElementVisible(el) &&
        !el.closest("[data-tabsmith-annotate]")
      )
    }

    const walk = (nodeRoot, curFrames) => {
      const nodes = nodeRoot.querySelectorAll ? nodeRoot.querySelectorAll("*") : []
      for (const el of nodes) {
        const tag = el.tagName.toLowerCase()
        const text = textOf(el, tag)
        if (text.includes(wanted) && isShown(el)) {
          const interactiveBonus =
            INTERACTIVE_TAGS.has(tag) || el.hasAttribute("role") || el.isContentEditable ? 1 : 0
          const inputBonus =
            preferInput &&
            (tag === "input" ||
              tag === "textarea" ||
              tag === "select" ||
              tag === "label" ||
              el.isContentEditable)
              ? 1
              : 0
          matches.push({
            el,
            frames: curFrames,
            inputBonus,
            interactiveBonus,
            exact: text === wanted,
            len: text.length,
            depth: depthOf(el),
          })
        }
        if (el.shadowRoot) {
          walk(el.shadowRoot, curFrames)
        }
        if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
          try {
            if (el.contentDocument) {
              walk(el.contentDocument, [...curFrames, el])
            }
          } catch {
            void 0
          }
        }
      }
    }
    walk(root, frames)
    if (matches.length === 0) {
      return null
    }
    matches.sort(
      (a, b) =>
        b.inputBonus - a.inputBonus ||
        b.interactiveBonus - a.interactiveBonus ||
        Number(b.exact) - Number(a.exact) ||
        a.len - b.len ||
        b.depth - a.depth,
    )
    return unwrapControl({ el: matches[0].el, frames: matches[0].frames }, preferInput)
  }

  const resolveRef = (ref) => {
    const map = window.__tabsmithRefs
    if (map instanceof Map) {
      const cached = map.get(ref)
      if (cached?.el?.isConnected) {
        return cached
      }
      return null
    }
    return queryDeep(document, `[data-tabsmith-ref="${ref}"]`)
  }

  const looksLikeSelector = (raw) => /[#.[\]>:+~*]/.test(raw)

  const preferInput = Boolean(target.preferInput)
  if (typeof target.ref === "string") {
    return unwrapControl(resolveRef(target.ref), preferInput)
  }
  if (typeof target.selector === "string") {
    assertCssSelector(target.selector)
    return unwrapControl(queryDeep(document, target.selector), preferInput)
  }
  if (typeof target.text === "string" && target.text.trim().length > 0) {
    return findByTextDeep(document, target.text, preferInput)
  }
  if (typeof target.smart === "string" && target.smart.trim().length > 0) {
    const raw = target.smart.trim()
    if (REF_PATTERN.test(raw)) {
      return unwrapControl(resolveRef(raw), preferInput)
    }
    if (looksLikeSelector(raw)) {
      assertCssSelector(raw)
      const bySelector = queryDeep(document, raw)
      if (bySelector) {
        return unwrapControl(bySelector, preferInput)
      }
    }
    const byText = findByTextDeep(document, raw, preferInput)
    if (byText) {
      return byText
    }
    if (!looksLikeSelector(raw)) {
      return unwrapControl(queryDeep(document, raw), preferInput)
    }
  }
  return null
}
