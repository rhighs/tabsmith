;(options = {}) => {
  const CORE_SELECTOR = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "summary",
    "label",
    "[contenteditable=true]",
    '[contenteditable=""]',
    "[role=button]",
    "[role=link]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=menuitemcheckbox]",
    "[role=menuitemradio]",
    "[role=option]",
    "[role=combobox]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[role=listbox]",
    "[role=treeitem]",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",")

  const STRUCTURAL_TAGS = new Set([
    "html",
    "body",
    "main",
    "form",
    "section",
    "article",
    "header",
    "footer",
    "nav",
    "ul",
    "ol",
    "table",
    "tbody",
    "thead",
    "tr",
  ])

  const CHECKABLE_ROLES = new Set([
    "checkbox",
    "radio",
    "switch",
    "menuitemcheckbox",
    "menuitemradio",
  ])

  const clean = (value, max = 80) =>
    String(value ?? "")
      .trim()
      .split(/\s+/)
      .join(" ")
      .slice(0, max)

  const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"])

  const visibleText = (node, max = 80) => {
    if (!node) {
      return ""
    }
    const parts = []
    const walkText = (cur) => {
      if (cur.nodeType === 3) {
        const val = cur.nodeValue
        if (val) {
          parts.push(val)
        }
        return
      }
      if (cur.nodeType !== 1 || SKIP_TEXT_TAGS.has(cur.tagName)) {
        return
      }
      if (cur.hasAttribute("hidden") || cur.getAttribute("aria-hidden") === "true") {
        return
      }
      for (const child of cur.childNodes) {
        walkText(child)
      }
    }
    walkText(node)
    return clean(parts.join(" "), max)
  }

  const clearRefsDeep = (root) => {
    const tagged = root.querySelectorAll ? root.querySelectorAll("[data-tabsmith-ref]") : []
    for (const node of tagged) {
      node.removeAttribute("data-tabsmith-ref")
    }
    const nodes = root.querySelectorAll ? root.querySelectorAll("*") : []
    for (const node of nodes) {
      if (node.shadowRoot) {
        clearRefsDeep(node.shadowRoot)
      }
      if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
        try {
          if (node.contentDocument) {
            clearRefsDeep(node.contentDocument)
          }
        } catch {
          void 0
        }
      }
    }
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

  const labelByIds = (doc, ids) => {
    if (!ids) {
      return ""
    }
    const parts = []
    for (const id of String(ids).trim().split(/\s+/)) {
      const target = doc.getElementById ? doc.getElementById(id) : null
      if (target) {
        const text = visibleText(target)
        if (text) {
          parts.push(text)
        }
      }
    }
    return parts.join(" ")
  }

  const nearestLabel = (el, doc) => {
    if (el.labels && el.labels.length > 0) {
      const text = clean(
        Array.from(el.labels)
          .map((item) => visibleText(item))
          .join(" "),
      )
      if (text) {
        return text
      }
    }
    if (el.id && doc.querySelector) {
      try {
        const linked = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`)
        if (linked) {
          const text = visibleText(linked)
          if (text) {
            return text
          }
        }
      } catch {
        return ""
      }
    }
    const parentLabel = el.closest ? el.closest("label") : null
    if (parentLabel && parentLabel !== el) {
      const text = visibleText(parentLabel)
      if (text) {
        return text
      }
    }
    return ""
  }

  const fallbackRowHint = (el) => {
    const svgTitle = el.querySelector ? el.querySelector("svg title") : null
    if (svgTitle?.textContent) {
      return clean(svgTitle.textContent)
    }
    const img = el.querySelector ? el.querySelector("img[alt]") : null
    if (img?.getAttribute("alt")) {
      return clean(img.getAttribute("alt"))
    }
    const row = el.closest ? el.closest("tr, [role=row], li") : null
    if (row && row !== el) {
      const rowText = visibleText(row, 48)
      if (rowText) {
        return `${el.tagName.toLowerCase()} (${rowText})`
      }
    }
    return ""
  }

  const labelFor = (el, doc, isPassword) => {
    const aria = clean(el.getAttribute("aria-label"))
    if (aria) {
      return aria
    }
    const labelled = clean(labelByIds(doc, el.getAttribute("aria-labelledby")))
    if (labelled) {
      return labelled
    }
    const tag = el.tagName.toLowerCase()
    if (tag === "select") {
      const associated = nearestLabel(el, doc)
      if (associated) {
        return associated
      }
      if (el.selectedOptions && el.selectedOptions.length > 0) {
        const opt = clean(el.selectedOptions[0]?.textContent || "")
        if (opt) {
          return opt
        }
      }
    }
    if (tag === "input" || tag === "textarea") {
      const associated = nearestLabel(el, doc)
      if (associated) {
        return associated
      }
      const type = String(el.type || el.getAttribute("type") || "").toLowerCase()
      if (!isPassword && type !== "checkbox" && type !== "radio") {
        const val = clean(el.value)
        if (val) {
          return val
        }
      }
    } else if (tag !== "select") {
      const visible = visibleText(el)
      if (visible) {
        return visible
      }
    }
    const attrs =
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      el.getAttribute("alt") ||
      el.getAttribute("name") ||
      el.getAttribute("data-testid") ||
      el.getAttribute("data-test-id") ||
      el.getAttribute("data-cy")
    const fromAttr = clean(attrs)
    if (fromAttr) {
      return fromAttr
    }
    return fallbackRowHint(el)
  }

  const hiddenByEl = new Map()

  const isHidden = (el, win) => {
    if (el?.nodeType !== 1) {
      return false
    }
    const known = hiddenByEl.get(el)
    if (known !== undefined) {
      return known
    }
    const st = win.getComputedStyle(el)
    const hidden =
      el.hasAttribute("inert") ||
      el.getAttribute("aria-hidden") === "true" ||
      st.display === "none" ||
      st.visibility === "hidden" ||
      st.visibility === "collapse" ||
      st.opacity === "0" ||
      isHidden(el.parentElement, win)
    hiddenByEl.set(el, hidden)
    return hidden
  }

  const isInteractive = (el, style, rect, viewArea) => {
    const tag = el.tagName.toLowerCase()
    if (tag === "html" || tag === "body") {
      return false
    }
    if (style.pointerEvents === "none") {
      return false
    }
    const isHugeContainer =
      viewArea > 0 &&
      rect.width * rect.height > viewArea * 0.5 &&
      Boolean(el.querySelector?.(CORE_SELECTOR))
    if (STRUCTURAL_TAGS.has(tag) && isHugeContainer) {
      return false
    }
    if (tag === "div" && isHugeContainer && !el.getAttribute("role")) {
      return false
    }
    if (el.matches?.(CORE_SELECTOR)) {
      if (el.hasAttribute("tabindex") && !el.getAttribute("role") && isHugeContainer) {
        return false
      }
      return true
    }
    if (el.hasAttribute("onclick") || typeof el.onclick === "function") {
      return !isHugeContainer
    }
    if (style.cursor === "pointer") {
      if (STRUCTURAL_TAGS.has(tag) || isHugeContainer) {
        return false
      }
      if (el.querySelector?.(CORE_SELECTOR)) {
        return false
      }
      return true
    }
    return false
  }

  const frameContentBox = (frame, parentClip, parentOx, parentOy) => {
    const fr = frame.getBoundingClientRect()
    const win = frame.ownerDocument?.defaultView || window
    const st = win.getComputedStyle(frame)
    const padL = Number.parseFloat(st.paddingLeft) || 0
    const padT = Number.parseFloat(st.paddingTop) || 0
    const padR = Number.parseFloat(st.paddingRight) || 0
    const padB = Number.parseFloat(st.paddingBottom) || 0
    const left = parentOx + fr.left + (frame.clientLeft || 0) + padL
    const top = parentOy + fr.top + (frame.clientTop || 0) + padT
    const right = parentOx + fr.right - (frame.clientLeft || 0) - padR
    const bottom = parentOy + fr.bottom - (frame.clientTop || 0) - padB
    return {
      offsetX: left,
      offsetY: top,
      clip: {
        left: Math.max(parentClip.left, left),
        top: Math.max(parentClip.top, top),
        right: Math.min(parentClip.right, right),
        bottom: Math.min(parentClip.bottom, bottom),
      },
    }
  }

  const scopeSelector =
    typeof options.scope === "string" && options.scope.trim() ? options.scope.trim() : null
  const filterText =
    typeof options.filter === "string" && options.filter.trim()
      ? options.filter.trim().toLowerCase()
      : null
  const rawLimit = typeof options.limit === "number" ? Math.round(options.limit) : 200
  const limit = Math.max(1, Math.min(500, rawLimit))
  const keepExistingRefs = Boolean(scopeSelector || filterText)

  let startNode = document
  let startFrames = []
  if (scopeSelector) {
    const found = queryDeep(document, scopeSelector)
    if (!found) {
      throw new Error(`scope selector not found: ${scopeSelector}`)
    }
    startNode = found.el
    startFrames = found.frames
  }

  const epoch = (typeof window.__tabsmithEpoch === "number" ? window.__tabsmithEpoch : 0) + 1
  window.__tabsmithEpoch = epoch

  let refs
  let nextRefIndex
  if (keepExistingRefs && window.__tabsmithRefs instanceof Map) {
    refs = window.__tabsmithRefs
    nextRefIndex = typeof window.__tabsmithRefSeq === "number" ? window.__tabsmithRefSeq : refs.size
  } else {
    clearRefsDeep(document)
    refs = new Map()
    nextRefIndex = 0
  }

  const seen = new WeakSet()
  const elements = []
  const crossOriginFrames = []
  let total = 0
  const viewArea = window.innerWidth * window.innerHeight

  const addElement = (el, rootNode, doc, frames, rect, offsetX, offsetY, clip) => {
    const tag = el.tagName.toLowerCase()
    const type = el.getAttribute("type")
    const role = el.getAttribute("role")
    const lowerType = String(type || el.type || "").toLowerCase()
    const isPassword = tag === "input" && lowerType === "password"
    const text = labelFor(el, doc, isPassword)
    let value
    if (!isPassword) {
      if (
        tag === "input" &&
        lowerType !== "checkbox" &&
        lowerType !== "radio" &&
        lowerType !== "button" &&
        lowerType !== "submit"
      ) {
        const val = clean(el.value)
        if (val) {
          value = val
        }
      } else if (tag === "textarea" || tag === "select") {
        const val = clean(el.value)
        if (val) {
          value = val
        }
      }
    }

    const haystack = [text, value, tag, role, type, el.href].filter(Boolean).join(" ").toLowerCase()
    if (!filterText || haystack.includes(filterText)) {
      total += 1
      if (elements.length < limit) {
        nextRefIndex += 1
        const ref = `e${nextRefIndex}`
        el.setAttribute("data-tabsmith-ref", ref)
        refs.set(ref, { el, frames, epoch })

        const boxX = Math.round(rect.left + offsetX)
        const boxY = Math.round(rect.top + offsetY)
        const boxW = Math.round(rect.width)
        const boxH = Math.round(rect.height)
        const entry = {
          ref,
          tag,
          text,
          rect: { x: boxX, y: boxY, width: boxW, height: boxH },
        }
        if (role) {
          entry.role = role
        }
        if (type) {
          entry.type = type
        }
        if (value !== undefined) {
          entry.value = value
        }
        if (el.href) {
          entry.href = el.href
        }

        const isCheckable =
          (tag === "input" && (lowerType === "checkbox" || lowerType === "radio")) ||
          (role !== null && CHECKABLE_ROLES.has(role))
        if (isCheckable) {
          const ariaChecked = el.getAttribute("aria-checked")
          entry.checked = ariaChecked !== null ? ariaChecked === "true" : Boolean(el.checked)
        }
        const ariaSelected = el.getAttribute("aria-selected")
        if (ariaSelected === "true" || el.selected === true) {
          entry.selected = true
        }
        if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
          entry.disabled = true
        }
        const ariaExpanded = el.getAttribute("aria-expanded")
        if (ariaExpanded !== null) {
          entry.expanded = ariaExpanded === "true"
        } else if (
          tag === "summary" &&
          el.parentElement &&
          el.parentElement.tagName === "DETAILS"
        ) {
          entry.expanded = Boolean(el.parentElement.open)
        }
        if (el.required === true || el.getAttribute("aria-required") === "true") {
          entry.required = true
        }
        if (el.getAttribute("aria-invalid") === "true") {
          entry.invalid = true
        }
        if (rootNode.activeElement === el || doc.activeElement === el) {
          entry.focused = true
        }
        if (
          boxY + boxH <= clip.top ||
          boxY >= clip.bottom ||
          boxX + boxW <= clip.left ||
          boxX >= clip.right
        ) {
          entry.offscreen = true
        }
        elements.push(entry)
      }
    }
  }

  const consider = (el, rootNode, doc, win, frames, offsetX, offsetY, clip) => {
    if (el?.nodeType !== 1 || seen.has(el)) {
      return
    }
    seen.add(el)
    if (el.hasAttribute("data-tabsmith-annotate") || el.closest?.("[data-tabsmith-annotate]")) {
      return
    }

    const rect = el.getBoundingClientRect()
    if (
      rect.width >= 4 &&
      rect.height >= 4 &&
      isInteractive(el, win.getComputedStyle(el), rect, viewArea) &&
      !isHidden(el, win)
    ) {
      if (!filterText && elements.length >= limit) {
        total += 1
      } else {
        addElement(el, rootNode, doc, frames, rect, offsetX, offsetY, clip)
      }
    }

    if (el.shadowRoot) {
      walkRoot(el.shadowRoot, doc, win, frames, offsetX, offsetY, clip)
    }
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
      let childDoc = null
      let childWin = null
      try {
        childDoc = el.contentDocument
        childWin = el.contentWindow
        if (childDoc && childWin) {
          const next = frameContentBox(el, clip, offsetX, offsetY)
          walkRoot(
            childDoc,
            childDoc,
            childWin,
            [...frames, el],
            next.offsetX,
            next.offsetY,
            next.clip,
          )
          return
        }
      } catch {
        childDoc = null
      }
      if (
        !childDoc &&
        rect.width >= 4 &&
        rect.height >= 4 &&
        (el.getAttribute("src") || childWin)
      ) {
        crossOriginFrames.push({
          src: clean(el.getAttribute("src") || el.getAttribute("title") || "(cross-origin)", 160),
          rect: {
            x: Math.round(rect.left + offsetX),
            y: Math.round(rect.top + offsetY),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        })
      }
    }
  }

  const walkRoot = (rootNode, doc, win, frames, offsetX, offsetY, clip) => {
    const list = rootNode.querySelectorAll ? rootNode.querySelectorAll("*") : []
    for (const child of list) {
      consider(child, rootNode, doc, win, frames, offsetX, offsetY, clip)
    }
  }

  const rootClip = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  let startOffsetX = 0
  let startOffsetY = 0
  let startClip = rootClip
  for (const frame of startFrames) {
    const next = frameContentBox(frame, startClip, startOffsetX, startOffsetY)
    startOffsetX = next.offsetX
    startOffsetY = next.offsetY
    startClip = next.clip
  }
  const startDoc = startNode.ownerDocument || document
  const startWin = startDoc.defaultView || window
  if (startNode.nodeType === 1) {
    consider(
      startNode,
      startNode.getRootNode ? startNode.getRootNode() : startDoc,
      startDoc,
      startWin,
      startFrames,
      startOffsetX,
      startOffsetY,
      startClip,
    )
  }
  walkRoot(startNode, startDoc, startWin, startFrames, startOffsetX, startOffsetY, startClip)

  const webmcpTools = []
  try {
    const forms = document.querySelectorAll("form[toolname]")
    for (const form of forms) {
      const name = clean(form.getAttribute("toolname"), 64)
      if (name) {
        webmcpTools.push({
          name,
          description: clean(form.getAttribute("tooldescription") || "", 120),
        })
      }
    }
  } catch {
    void 0
  }

  window.__tabsmithRefs = refs
  window.__tabsmithRefSeq = nextRefIndex
  return {
    title: document.title,
    url: location.href,
    elements,
    total,
    ...(total > elements.length ? { truncated: true } : {}),
    ...(crossOriginFrames.length > 0 ? { crossOriginFrames } : {}),
    ...(webmcpTools.length > 0 ? { webmcpTools } : {}),
  }
}
