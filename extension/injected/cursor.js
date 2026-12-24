;(state) => {
  const NAME = "tabsmith-cursor"
  const COBALT = "#3d5afe"
  const EASE_OUT = "cubic-bezier(.22,1,.36,1)"
  const GLIDE_MS = 240
  const RIPPLE_MS = 500
  const FADE_MS = 600
  const TAG_ROOM = 190

  const removeAll = () => {
    for (const node of document.querySelectorAll(NAME)) {
      node.remove()
    }
  }

  const box = (name, css) => {
    const node = document.createElement("div")
    node.className = name
    node.style.cssText = css
    return node
  }

  const drawArrow = () => {
    const SVG = "http://www.w3.org/2000/svg"
    const svg = document.createElementNS(SVG, "svg")
    svg.setAttribute("width", "26")
    svg.setAttribute("height", "26")
    svg.setAttribute("viewBox", "0 0 26 26")
    svg.style.cssText =
      "position:absolute;left:-2px;top:-2px;overflow:visible;filter:drop-shadow(0 1px 2px rgb(24 24 27/.5))"
    const arrow = document.createElementNS(SVG, "path")
    arrow.setAttribute("d", "M2 2 2 20.1 6.9 15.5 10.2 22.1 13.1 20.7 9.9 14.3 16.6 14.1Z")
    arrow.setAttribute("fill", COBALT)
    arrow.setAttribute("stroke", "#fff")
    arrow.setAttribute("stroke-width", "1.5")
    arrow.setAttribute("stroke-linejoin", "round")
    svg.append(arrow)
    return svg
  }

  const mount = () => {
    removeAll()
    if (!globalThis.tabsmithCursor) {
      addEventListener("pagehide", removeAll)
    }
    const host = document.createElement(NAME)
    host.setAttribute("aria-hidden", "true")
    host.style.cssText =
      "all:initial!important;display:block!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important"
    const stage = box(
      "stage",
      "all:initial;display:block;position:fixed;inset:0;pointer-events:none",
    )
    stage.setAttribute("popover", "manual")
    const glow = box(
      "glow",
      "position:absolute;inset:0;box-shadow:inset 0 0 0 2px rgb(61 90 254/.75),inset 0 0 26px rgb(61 90 254/.45)",
    )
    const pointer = box("pointer", "position:absolute;left:0;top:0;display:none")
    const tag = box(
      "tag",
      `position:absolute;left:0;top:0;box-sizing:border-box;max-width:160px;padding:2px 7px;overflow:hidden;border-radius:6px;background:${COBALT};color:#fff;direction:ltr;font:500 11px/1.35 system-ui,sans-serif;text-overflow:ellipsis;white-space:nowrap`,
    )
    pointer.append(drawArrow(), tag)
    stage.append(glow, pointer)
    host.attachShadow({ mode: "closed" }).append(stage)
    document.documentElement.append(host)
    globalThis.tabsmithCursor = { host, stage, pointer, tag, place: null, arrival: 0 }
    return globalThis.tabsmithCursor
  }

  const saved = globalThis.tabsmithCursor
  const live = saved?.host.isConnected ? saved : null

  if (state.op === "remove") {
    removeAll()
    return
  }
  if (state.op) {
    live?.host.style.setProperty("display", state.op === "hide" ? "none" : "block", "important")
    return
  }

  const ui = live ?? mount()
  const now = document.timeline.currentTime
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches

  const play = (node, frames, opts) => {
    const run = node.animate(frames, opts)
    run.startTime = now
    return run
  }

  const translate = ({ x, y }) => `translate(${x}px,${y}px)`

  const moveTo = (path) => {
    const place = translate(path.at(-1))
    if (path.length === 1 && place === ui.place) {
      return
    }
    const from = ui.place ? [getComputedStyle(ui.pointer).transform] : []
    const stops = [...from, ...path.map(translate)]
    const duration = still ? 0 : GLIDE_MS * (stops.length - 1)
    ui.glide?.cancel()
    ui.pointer.style.display = "block"
    ui.pointer.style.transform = place
    ui.place = place
    ui.arrival = now + duration
    if (duration > 0) {
      ui.glide = play(
        ui.pointer,
        stops.map((transform) => ({ transform, easing: EASE_OUT })),
        { duration },
      )
    }
  }

  const showTag = ({ x, y }, label) => {
    const left = x > innerWidth - TAG_ROOM ? "calc(-100% - 4px)" : "15px"
    const top = y > innerHeight - 44 ? "-20px" : "19px"
    ui.tag.textContent = label ?? ""
    ui.tag.style.display = label ? "block" : "none"
    ui.tag.style.transform = `translate(${left},${top})`
  }

  const ripple = ({ x, y }) => {
    const ring = box(
      "ripple",
      `position:absolute;left:${x - 20}px;top:${y - 20}px;box-sizing:border-box;width:40px;height:40px;border:3px solid ${COBALT};border-radius:50%;opacity:0`,
    )
    ui.pointer.before(ring)
    const frames = still
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [
          { opacity: 1, transform: "scale(.3)" },
          { opacity: 0, transform: "scale(1.4)" },
        ]
    const run = play(ring, frames, {
      delay: Math.max(0, ui.arrival - now),
      duration: RIPPLE_MS,
      easing: "ease-out",
    })
    run.onfinish = () => ring.remove()
  }

  const target = state.path.at(-1)
  if (target) {
    moveTo(state.path)
    showTag(target, state.label)
    if (state.click) {
      ripple(target)
    }
  }

  ui.fade?.cancel()
  ui.fade = play(ui.stage, [{ opacity: 1 }, { opacity: 0 }], {
    delay: state.fadeIn,
    duration: FADE_MS,
    fill: "forwards",
  })
  ui.fade.onfinish = () => ui.host.remove()

  ui.stage.hidePopover()
  ui.stage.showPopover()
}
