;(() => {
  'use strict'
  if (globalThis.__agentBridgeActions) return
  function createOperations({ reg, withElement, clock, outline }) {
    const {
      budgeted,
      spend,
      rectOf,
      isSkipped,
      parentOf,
      shadowOf,
      isHidden,
      isDisabled,
      deepActive,
      frameIdOf,
      textContentOf,
      collapse,
      clip,
      INTERACTIVE,
    } = outline
    // ---------- actions ----------
    // Checks and single steps for click, type, select_option, set_checked and
    // upload_file on controls in this document. Each step does one thing that
    // can run page code (scroll, focus, an event, a value or selection change,
    // a click); the background sends them one at a time. Checks change nothing.
    // All run under the same work budget as the outline. Walks up the page go
    // as it renders (parentOf: slots and shadow hosts included, closed shadow
    // roots too), as events and hit-testing do.
    const TEXTLIKE = new Set(['text', 'search', 'url', 'tel', 'password', 'email', 'number'])
    const VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'])
    const MAX_OPTIONS = 10_000
    const MAX_OPTION_VALUE = 2000
    const MAX_CHOSEN = 100
    // A select's options in order (direct and in optgroups), or null past
    // MAX_OPTIONS. Each: { o, group } (group: its optgroup, if any).
    function optionsOf(sel) {
      const out = []
      for (let c = sel.firstChild; c; c = c.nextSibling) {
        if (out.length > MAX_OPTIONS || !spend()) return null
        if (c.localName === 'option') out.push({ o: c, group: null })
        else if (c.localName === 'optgroup') {
          for (let o = c.firstChild; o; o = o.nextSibling) {
            if (out.length > MAX_OPTIONS || !spend()) return null
            if (o.localName === 'option') out.push({ o, group: c })
          }
        }
      }
      return out
    }
    const optionLabel = (o) => collapse(o.getAttribute('label') || textContentOf(o, 200)) // for display
    // An option's whole label for matching (its label attribute or its text,
    // whitespace collapsed), or null when it's too long to read in full: a
    // request is never matched against a shortened label.
    const LABEL_RAW_MAX = 8000
    let labelsCut = false // the work budget ran out while reading labels
    const squash = (t) => t.replace(/\s+/g, ' ').trim()
    function fullLabel(o) {
      const attr = o.getAttribute('label')
      if (attr) return attr.length > LABEL_RAW_MAX ? null : squash(attr)
      let out = ''
      let nodes = 0
      let whole = true
      const visit = (n, depth) => {
        if (!whole) return
        if (!spend()) return void ((whole = false), (labelsCut = true))
        if (++nodes > 2000 || depth > 30) return void (whole = false)
        if (n.nodeType === 3) {
          if (out.length + n.length > LABEL_RAW_MAX) return void (whole = false)
          return void (out += n.data)
        }
        if (n.nodeType !== 1 || isSkipped(n)) return
        for (let c = n.firstChild; c && whole; c = c.nextSibling) visit(c, depth + 1)
      }
      visit(o, 0)
      return whole ? squash(out) : null
    }
    function inertAncestor(el) {
      for (let a = el, i = 0; a && i < 500; a = parentOf(a), i++)
        if (a.inert || a.hasAttribute('inert')) return true
      return false
    }
    function invisible(el) {
      if (isHidden(el) === true) return true
      if (getComputedStyle(el).display === 'contents') return !boxOf(el).width
      if (!el.getClientRects().length) return true
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true }))
        return true
      return false
    }
    function typeKind(el) {
      if (el.isContentEditable) return { kind: 'editable' }
      if (el.localName === 'textarea') return { kind: 'text', type: 'textarea' }
      if (el.localName !== 'input')
        return { kind: 'unsupported', why: `a <${el.localName}> isn't a text field` }
      const declared = (el.getAttribute('type') || 'text').slice(0, 40).toLowerCase()
      const t = el.type
      if (TEXTLIKE.has(t)) return { kind: 'text', type: t }
      if (VALUE_TYPES.has(t)) return { kind: 'value', type: t }
      if (declared !== t && VALUE_TYPES.has(declared))
        return { kind: 'unsupported', why: `this Firefox treats type=${declared} as ${t}` }
      return { kind: 'unsupported', why: `an input of type ${t} can't be typed into` }
    }
    // Whether value would be kept as is by a field like el, checked on a
    // detached copy (never the live field): { ok, normalized } or { ok:false, why }.
    function validateDetached(el, kind, value) {
      const probe = document.createElement(el.localName === 'textarea' ? 'textarea' : 'input')
      if (el.localName !== 'textarea') probe.type = el.type
      for (const a of ['min', 'max', 'step', 'maxlength', 'minlength'])
        if (el.hasAttribute(a)) probe.setAttribute(a, el.getAttribute(a).slice(0, 100))
      probe.value = value
      if (probe.value !== value) {
        if (el.type === 'color' && probe.value === value.toLowerCase())
          return { ok: true, normalized: probe.value }
        if (el.type === 'range' && value.trim() !== '' && Number(probe.value) === Number(value))
          return { ok: true, normalized: probe.value }
        return {
          ok: false,
          why:
            kind === 'value' || el.type === 'number'
              ? `the field would turn that into "${probe.value}" (use its value format, e.g. 2026-11-02, 14:30, #ff0000)`
              : 'the field would change that text',
        }
      }
      const max = el.hasAttribute('maxlength') ? Number(el.getAttribute('maxlength')) : -1
      if (max >= 0 && value.length > max)
        return { ok: false, why: `longer than the field allows (${max} characters)` }
      return { ok: true, normalized: probe.value }
    }
    // What in a label takes a click for itself (HTML's interactive content). The label
    // passes any other click on it on to its control.
    const OWN_CLICK =
      ':any-link, audio[controls], button, details, embed, iframe, img[usemap], input, label, select, textarea, video[controls]'
    // What else does in anything that can be clicked, such as a row of a table. Of a grid that is
    // all of it rather than a cell, as a click on a row of one has to go to a cell.
    const OWN_TOO = [
      ...['[onclick]', '[tabindex]:not([tabindex^="-"])', '[role~=separator i][tabindex]'],
      '[contenteditable]:not([contenteditable=false i])',
      ...[...INTERACTIVE, 'grid', 'treegrid', 'scrollbar'].map((role) => `[role~=${role} i]`),
    ].join()
    // The innermost element at a point of the visible area, in shadow trees too.
    function elementAt(x, y) {
      let hit = document.elementFromPoint(x, y)
      for (let i = 0; hit && shadowOf(hit) && i < 50; i++) {
        const inner = shadowOf(hit).elementFromPoint(x, y)
        if (!inner || inner === hit) break
        hit = inner
      }
      return hit
    }
    // How a click on a node gets to the element: the node is it or in it, or in a label that
    // passes the click on. taken: the first on the way there that takes it for itself. Null if
    // it doesn't get there.
    function wayTo(el, node) {
      let taken = null
      let kept = false // whether a label won't pass it on
      for (let n = node, i = 0; el && n && i < 10_000; n = parentOf(n), i++) {
        if (n === el) return { taken }
        if (n.localName === 'label' && n.control === el && !kept) return { label: n, taken }
        kept ||= n.matches(OWN_CLICK)
        if (!taken && (kept || n.matches(OWN_TOO))) taken = n
      }
      return null
    }
    const contentsOf = (el) => {
      const range = new Range()
      range.selectNodeContents(el)
      return range
    }
    // An element's box, or if that is empty, as around what floats, the one around what it holds.
    function boxOf(el) {
      const own = el.getBoundingClientRect()
      return own.width >= 1 && own.height >= 1 ? own : contentsOf(el).getBoundingClientRect()
    }
    // All it shows in: that, and what it holds, text line by line. Then the same of its labels.
    function* boxesOf(el) {
      yield boxOf(el)
      yield* contentsOf(el).getClientRects()
      for (const label of el.labels ?? []) yield* boxesOf(label)
    }
    // The middle of a box, or a point of it (at, from its top left corner).
    const pointOf = (r, at) =>
      at ? { x: r.left + at[0], y: r.top + at[1] } : { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    // The point of the visible area next to another, which is that itself if it is there.
    const nearest = ({ x, y }) => ({
      x: Math.min(Math.max(x, 0), Math.max(0, innerWidth - 1)),
      y: Math.min(Math.max(y, 0), Math.max(0, innerHeight - 1)),
    })
    const inIt = (...at) => `at ${at.map((v) => +v.toFixed(1)).join(', ')} in it`
    // Whether a click gets to the element: at a point of the visible area (point), or of the
    // element (at). Without either, at its centre, or if that is something else's, or on what
    // takes the click for itself, at the first of its boxes where neither is so. { ok, x, y,
    // dx, dy: where in its box that is, where: in words, label: what passes it on, taken: what
    // in it takes it } or { ok: false, why }. taker: all that may take it, or null for nothing.
    const MOST_BOXES = 100
    function hitCheck(el, { at, point, taker } = {}) {
      const box = boxOf(el)
      const centre = pointOf(box)
      function check({ x, y }) {
        const hit = elementAt(x, y)
        const way = wayTo(el, hit)
        if (!hit) return { ok: false, why: 'nothing is at its position' }
        if (!way) return { ok: false, why: `something else covers it (a <${hit.localName}>)` }
        const { label, taken } = way
        if (taken && taker !== undefined && taken !== taker)
          return { ok: false, why: `a <${taken.localName}> in it takes the click now` }
        const middle = x === centre.x && y === centre.y
        const [dx, dy] = [x - box.left, y - box.top]
        const where = label ? 'on its label' : middle ? 'at its centre' : inIt(dx, dy)
        return {
          ok: true,
          x,
          y,
          dx,
          dy,
          label,
          taken,
          where: where + (taken ? `, on a <${taken.localName}> there` : ''),
        }
      }
      if (point || at) return check(point ?? pointOf(box, at))
      let best = null
      let why = 'it has no visible size'
      let left = MOST_BOXES
      for (const r of boxesOf(el)) {
        if (r.width < 1 || r.height < 1) continue
        if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) {
          why = "it's outside the visible area"
          continue
        }
        const found = check(nearest(pointOf(r)))
        if (found.ok && !found.taken) return found
        best ??= found
        if (!--left) break
      }
      return best ?? { ok: false, why }
    }
    // Whether the pointer gets to the element where it is now: its middle, or the point of it
    // that is asked for (at), is in view, and a click gets to it.
    function inReach(el, at) {
      const { x, y } = pointOf(boxOf(el), at)
      return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && hitCheck(el, { at }).ok
    }
    // The element that scrolls the document as a whole.
    const page = () => document.scrollingElement ?? document.documentElement
    // Whether the user can scroll an element that way: its style lets them, and it holds
    // more than it shows. The document has the style of its <html>, or if that is visible,
    // of its <body>, which then doesn't scroll itself.
    function scrolls(el, across) {
      const more = across ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight
      if (more <= 1) return false
      const overflow = (of) => getComputedStyle(of)[across ? 'overflowX' : 'overflowY']
      const html = document.documentElement
      const has = document.body && overflow(html) === 'visible' ? document.body : html
      if (el === page()) return !/hidden|clip/.test(overflow(has))
      return el !== has && /auto|scroll/.test(overflow(el))
    }
    // How far an element can be scrolled each way. Its start, from where it counts, may be at
    // its right or its bottom.
    function room(el) {
      const right = el.scrollLeftMax - el.scrollLeft
      const down = el.scrollTopMax - el.scrollTop
      const ways = {
        up: el.scrollHeight - el.clientHeight - down,
        down,
        left: el.scrollWidth - el.clientWidth - right,
        right,
      }
      // Sizes are whole numbers, which positions needn't be.
      for (const way in ways) ways[way] = ways[way] > 1 ? Math.round(ways[way]) : 0
      return ways
    }
    // Has that scroll an element, or what it is in, and tells how far. The page hears of it
    // with its next frame, which is waited for; if none comes, as when the page isn't drawn,
    // it hears of it from here (told: false).
    async function scrolling(el, scroll, drawn) {
      const places = []
      for (let n = el, i = 0; n && i < 5000; n = parentOf(n), i++) places.push([n, n.scrollLeft, n.scrollTop])
      clock.scrolled = clock.timers() // for watch.js, until the page has heard of it
      scroll()
      let by = 0
      const moved = []
      for (const [n, x, y] of places) {
        const far = Math.abs(n.scrollLeft - x) + Math.abs(n.scrollTop - y)
        if (far) moved.push(n === page() ? document : n)
        by = Math.max(by, far)
      }
      const told = !moved.length || (drawn && (await heard(moved)))
      if (!told) for (const to of moved) to.dispatchEvent(new Event('scroll', { bubbles: to === document }))
      clock.scrolled = undefined
      return { by: Math.round(by), told }
    }
    // Whether the page hears within a second that these have scrolled. A frame of it tells that
    // too, as that comes after the events: a listener of the page's may keep them from this one.
    function heard(moved) {
      const over = new AbortController()
      const once = { once: true, capture: true, signal: over.signal }
      const events = moved.map((to) => new Promise((done) => to.addEventListener('scroll', done, once)))
      return Promise.race([
        Promise.all(events).then(() => true),
        new Promise((done) => clock.requestAnimationFrame(() => done(true))),
        new Promise((done) => clock.setTimeout(() => done(false), 1000)),
      ]).finally(() => over.abort())
    }
    // Has what is around an element scroll until a point of it is in view. scrollIntoView does
    // that for its middle, if it has a box of its own.
    function bringIn(el, at) {
      for (let n = parentOf(el), i = 0; n && i < 5000; n = parentOf(n), i++) {
        const { x, y } = pointOf(boxOf(el), at)
        const r = n === page() ? new DOMRect(0, 0, innerWidth, innerHeight) : n.getBoundingClientRect()
        if (x < r.left || x >= r.right || y < r.top || y >= r.bottom)
          n.scrollBy({ left: x - r.left - r.width / 2, top: y - r.top - r.height / 2, behavior: 'instant' })
      }
    }
    let scrolled = null // what the last call scrolled
    // A control's state, without a password's text: { focused, value?,
    // valueLength, selection, checked, ariaChecked, selected, matchesSet }.
    const lastSet = new WeakMap() // element -> the value that typing into it last was to give it
    const MAX_EDITABLE_TEXT = 20_000
    // An editable area's text with one line break between each two lines that it shows.
    // innerText has more where a paragraph ends, and one for the <br> that keeps an empty last
    // line open. Its lines are put where a walk through the area finds some with text in them,
    // or if there aren't as many, it is given as it is.
    const OF_A_LINE = /^(inline|contents|ruby|table-c(ell|olumn))/
    const DRAWN = /^(audio|canvas|embed|iframe|img|input|math|object|select|svg|textarea|video)$/
    function byLine(el) {
      const text = el.innerText ?? el.textContent ?? ''
      if (!text.includes('\n') || text.length > MAX_EDITABLE_TEXT) return text
      const lines = [] // whether each has text
      let line = null // the same of the last, until it ends
      const end = () => {
        if (line !== null) lines.push(line)
        line = null
      }
      const read = (node, { whiteSpaceCollapse: space }) => {
        const broken = !/^(collapse|preserve-spaces)$/.test(space) // at each line break in it
        const blank = /^(collapse|preserve-breaks)$/.test(space) ? /^[ \t\n\r\f]*$/ : /^$/
        for (const n of node.childNodes) {
          if (n.nodeType === 3)
            (broken ? n.data.split('\n') : [n.data]).forEach((part, i) => {
              if (i) ((line ??= false), end())
              if (!blank.test(part)) line = true
            })
          if (n.nodeType !== 1) continue
          const style = getComputedStyle(n)
          if (style.display === 'none') continue
          const apart = !OF_A_LINE.test(style.display)
          if (apart) end()
          if (n.localName === 'br') ((line ??= false), end())
          else if (DRAWN.test(n.localName)) line ??= false
          else read(n, style)
          if (apart) end()
        }
      }
      read(el, getComputedStyle(el))
      end()
      const texts = text.split('\n').filter(Boolean)
      if (texts.length !== lines.filter(Boolean).length) return text
      return lines.map((has) => (has ? texts.shift() : '')).join('\n')
    }
    // Fields seen as passwords at any check or step boundary: once seen, their
    // text is never read out again (a page may switch a field's type back and
    // forth while it's being acted on).
    const wasPassword = new WeakSet()
    const notePassword = (el) => {
      if (el?.localName === 'input' && el.type === 'password') wasPassword.add(el)
    }
    function readState(el) {
      return budgeted(() => {
        notePassword(el)
        const out = { tag: el.localName, focused: deepActive() === el, connected: el.isConnected }
        if (el.localName === 'input' || el.localName === 'textarea') {
          out.type = el.localName === 'input' ? el.type : 'textarea'
          out.valueLength = el.value.length
          out.wasPassword = wasPassword.has(el)
          if (!out.wasPassword) out.value = el.value.slice(0, 2000)
          if (lastSet.has(el)) out.matchesSet = el.value === lastSet.get(el)
          try {
            out.selection =
              typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null
          } catch {
            out.selection = null
          }
          if (out.type === 'checkbox' || out.type === 'radio')
            ((out.checked = el.checked), (out.indeterminate = el.indeterminate))
          out.disabled = isDisabled(el)
          out.readonly = !!el.readOnly
        }
        if (el.isContentEditable) {
          // The area's text as rendered, line by line (no-break spaces as
          // spaces), for verifying a typed text; past the bound it's reported
          // as cut.
          out.editable = true
          const raw = byLine(el)
          const stored = String(el.textContent ?? '')
          out.textCut = raw.length > MAX_EDITABLE_TEXT || stored.length > MAX_EDITABLE_TEXT
          out.text = raw.slice(0, MAX_EDITABLE_TEXT).replace(/\u00a0/g, ' ')
          // Its stored text too (the text nodes', without line breaks the
          // markup makes), to check what typing replaced.
          out.stored = stored.slice(0, MAX_EDITABLE_TEXT)
        }
        if (el.localName === 'select') {
          const opts = optionsOf(el)
          out.selected = opts ? opts.map((x, i) => (x.o.selected ? i : -1)).filter((i) => i >= 0) : null
        }
        const ac = el.getAttribute('aria-checked')
        if (ac != null) out.ariaChecked = ac.slice(0, 10)
        return out
      })
    }
    // What typing into an editable area now replaces: its stored text, and the selection's place
    // in it (where nothing is selected, the caret's). inLine: it holds no line break for sure.
    // null if that can't be told.
    function replacing(el) {
      const doc = el.ownerDocument
      const sel = doc.getSelection()
      const stored = String(el.textContent ?? '')
      if (sel?.rangeCount !== 1 || stored.length > MAX_EDITABLE_TEXT) return null
      const r = sel.getRangeAt(0)
      const head = doc.createRange()
      head.selectNodeContents(el)
      head.setEnd(r.startContainer, r.startOffset)
      const start = head.toString().length
      const text = r.toString()
      const { startContainer: node } = r
      const inLine = r.collapsed || (node.nodeType === 3 && node === r.endContainer && !text.includes('\n'))
      return { stored, start, end: start + text.length, inLine }
    }
    // Whether a node is an element, or in it.
    function inside(el, node) {
      for (let n = node, i = 0; n && i < 10_000; n = parentOf(n), i++) if (n === el) return true
      return false
    }
    // Where real keys go that are sent to an element (within), or without one, to what has the
    // focus. places: all that has had it rightly since the last key, and last what is to have it
    // now. The first text field to get it (field) has to keep it. What is none (handsOn) may
    // hand it on to one, as a cell of a sheet does, and after a line break to the next. lost: a
    // key went elsewhere. away: the focus was elsewhere, as in a frame. heard: how many went down,
    // but for those that the page keeps to itself.
    let keysGo = { places: [], heard: 0 }
    let following = null // has the listeners of the last text stop
    // Whether the next key goes there.
    function follow() {
      const at = document.hasFocus() ? deepActive() : null
      const { within, places, field } = keysGo
      const to = places.at(-1)
      if (!at || field || (within && !inside(within, at))) return at !== null && at === to
      if (at !== to) places.push(at)
      keysGo.field = typeKind(at).kind !== 'unsupported'
      if (!to) keysGo.handsOn = !keysGo.field
      return true
    }
    function followKeys(within) {
      keysGo = { within, places: [], heard: 0 }
      following?.abort()
      following = new AbortController()
      const on = { capture: true, signal: AbortSignal.any([following.signal, AbortSignal.timeout(60_000)]) }
      // The key itself names where it went, as the page may have moved the focus since: on, for
      // that key, or back to where it should be. (originalTarget is what is in a closed shadow
      // root too.)
      const heard = (e) => {
        if (!e.isTrusted) return
        if (e.type === 'keydown') keysGo.heard++
        const there = follow()
        const { places, handsOn } = keysGo
        if (!places.includes(e.originalTarget)) keysGo.lost = true
        places.splice(0, places.length - 1)
        if (e.key !== 'Enter' || !handsOn) return
        keysGo.field = false
        if (!there) follow()
      }
      window.addEventListener('keydown', heard, on)
      window.addEventListener('keypress', heard, on)
      window.addEventListener('focusin', () => follow() || (keysGo.away = true), on)
      window.addEventListener('blur', (e) => e.target === window && (keysGo.away = true), on)
    }
    // How it is while they are sent: how many went down and up in this document so far (which
    // counts those that a page keeps from its listeners too), and what became of the focus.
    function typed(el) {
      const count = (type) => performance.eventCounts?.get(type) ?? Infinity
      const reached = follow()
      const { lost, away, heard } = keysGo
      const state = { downs: count('keydown'), keys: count('keyup'), reached, lost, away, heard }
      return { ...state, ...(el && readState(el)) }
    }
    // The files a file input holds: names and sizes.
    function fileState(el) {
      if (!(el.localName === 'input' && el.type === 'file')) return { file: false }
      return {
        file: true,
        files: [...(el.files ?? [])].map((f) => ({ name: String(f.name).slice(0, 300), size: f.size })),
      }
    }
    // Whether exactly these options (and no others) are selected in sel, each
    // still with the value it had when it was chosen.
    function selectedAre(sel, options, expect) {
      return budgeted(() => {
        const opts = optionsOf(sel)
        if (!opts || !Array.isArray(options) || !Array.isArray(expect) || expect.length !== options.length)
          return { matched: false }
        if (options.some((o, i) => !o || o.value !== expect[i])) return { matched: false }
        const want = new Set(options)
        const on = opts.filter((x) => x.o.selected).map((x) => x.o)
        return { matched: on.length === want.size && on.every((o) => want.has(o)) }
      })
    }
    // Checks an action before anything happens: { refuse } or what the steps need.
    function preflight(
      el,
      action,
      { text = '', clear = true, real = false, values = [], checked, count = 1, force = false, at } = {},
    ) {
      return budgeted(() => {
        notePassword(el)
        const info = {
          tag: el.localName,
          disabled: isDisabled(el),
          inert: inertAncestor(el),
          hidden: invisible(el),
        }
        if (action === 'scroll' || action === 'hover') {
          if (info.hidden) info.refuse = "it's hidden"
        } else if (action === 'click') {
          if (!(el instanceof HTMLElement || el instanceof SVGElement))
            info.refuse = "it isn't an HTML or SVG element"
          else if (el.localName === 'input' && el.type === 'file')
            info.refuse = "it's a file input, which opens a file chooser; use upload_file for it"
          else if (
            el.localName === 'label' &&
            el.control?.localName === 'input' &&
            el.control.type === 'file'
          )
            info.refuse = 'this label opens a file chooser; use upload_file for it'
          else if (info.disabled) info.refuse = "it's disabled"
          else if (info.inert) info.refuse = "it's inert (the page has made it unusable for now)"
          else if (info.hidden && !force) info.refuse = "it's hidden (force: true clicks it anyway)"
        } else if (action === 'type') {
          const k = typeKind(el)
          info.kind = k.kind
          info.type = k.type
          // A content-editable area or a custom editor built on one: typed into with the
          // browser's own editing command, so the editor gets the beforeinput/input it expects.
          const area = k.kind === 'editable'
          const it = area ? 'the editable area' : k.kind === 'unsupported' ? 'it' : 'the field'
          let sel = null
          try {
            sel = typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null
          } catch {
            /* No caret on this field. */
          }
          // Real keys go to anything that takes the focus.
          if (k.kind === 'unsupported' && !(real && el.localName !== 'input')) info.refuse = k.why
          else if (!area && info.disabled) info.refuse = `${it} is disabled`
          else if (!area && el.readOnly) info.refuse = `${it} is read-only`
          else if (info.inert) info.refuse = `${it} is inert`
          else if (info.hidden) info.refuse = `${it} is hidden`
          else if (k.kind === 'value' && real)
            info.refuse = `real keys don't give an input of type ${k.type} its value format (leave real out)`
          else if (area || k.kind === 'unsupported') return info
          else if (clear === false && !sel)
            info.refuse =
              "this field has no caret position, so text can't be inserted into it (use clear: true to replace its value)"
          else if (real) {
            if (el.localName === 'input' && text.includes('\n'))
              info.refuse = 'the text has a line break, and the field takes one line'
          } else {
            const next = clear === false ? el.value.slice(0, sel[0]) + text + el.value.slice(sel[1]) : text
            const v = validateDetached(el, k.kind, next)
            if (!v.ok) info.refuse = v.why
            else info.normalized = v.normalized !== next
            info.selection = sel
          }
        } else if (action === 'select') {
          const sel =
            el.localName === 'option'
              ? el.parentElement?.localName === 'optgroup'
                ? el.parentElement.parentElement
                : el.parentElement
              : el
          if (!sel || sel.localName !== 'select')
            return {
              ...info,
              refuse: "it isn't a native <select> (for a custom dropdown, click it and then the option)",
            }
          if (isDisabled(sel)) return { ...info, refuse: 'the select is disabled' }
          if (inertAncestor(sel)) return { ...info, refuse: 'the select is inert' }
          if (invisible(sel)) return { ...info, refuse: 'the select is hidden' }
          const opts = optionsOf(sel)
          if (!opts) return { ...info, refuse: `the select has more than ${MAX_OPTIONS} options` }
          if (values.length > MAX_CHOSEN)
            return { ...info, refuse: `at most ${MAX_CHOSEN} options can be chosen at once` }
          const chosen = []
          // Each option's full label, read at most once per check. If the work
          // budget runs out while reading them, nothing is chosen by label: a
          // label not read could make a match ambiguous.
          labelsCut = false
          const labels = new Map()
          const labelOf = (o) => {
            if (!labels.has(o)) labels.set(o, fullLabel(o))
            return labels.get(o)
          }
          for (const want of values) {
            const w = String(want)
            if (w.length > MAX_OPTION_VALUE)
              return { ...info, refuse: `an option asked for is longer than ${MAX_OPTION_VALUE} characters` }
            let m = opts.filter((x) => x.o.value === w)
            const lw = squash(w)
            if (!m.length) m = opts.filter((x) => labelOf(x.o) === lw)
            if (!m.length) m = opts.filter((x) => labelOf(x.o)?.toLowerCase() === lw.toLowerCase())
            if (labelsCut)
              return {
                ...info,
                refuse: "the select's options are too large to check by label (use the option's value)",
              }
            if (!m.length) return { ...info, refuse: `no option matches "${w.slice(0, 80)}"` }
            const enabled = m.filter((x) => !x.o.disabled && !x.group?.disabled)
            if (!enabled.length) return { ...info, refuse: `the option "${w.slice(0, 80)}" is disabled` }
            if (enabled.length > 1)
              return { ...info, refuse: `"${w.slice(0, 80)}" matches more than one option; use its value` }
            chosen.push(opts.indexOf(enabled[0]))
          }
          if (!sel.multiple && chosen.length > 1) return { ...info, refuse: 'this select takes one option' }
          if (chosen.some((i) => opts[i].o.value.length > MAX_OPTION_VALUE))
            return { ...info, refuse: `an option's value is longer than ${MAX_OPTION_VALUE} characters` }
          info.select = true
          info.selectEl = sel
          info.chosen = [...new Set(chosen)].sort((a, b) => a - b)
          info.current = opts.map((x, i) => (x.o.selected ? i : -1)).filter((i) => i >= 0)
          info.labels = info.chosen.map((i) => clip(optionLabel(opts[i].o), 80))
          // The options themselves (the receiver turns them into ids) and the
          // values they had, so the step acts on these options, not positions.
          info.chosenEls = info.chosen.map((i) => opts[i].o)
          info.expect = info.chosenEls.map((o) => o.value)
        } else if (action === 'upload') {
          // The file input itself; the one a label is for; or, for a button
          // that opens a chooser from script (Firefox can't watch which input
          // that is), the only file input in the closest surrounding element
          // that has any (up to 4 levels up, in the same form if there is one).
          const isFile = (x) => x?.localName === 'input' && x.type === 'file'
          let input = null
          let via = 'itself'
          if (isFile(el)) input = el
          else if (el.localName === 'label' && isFile(el.control)) ((input = el.control), (via = 'label'))
          else if (isFile(el.closest('label')?.control))
            ((input = el.closest('label').control), (via = 'label'))
          else if (el.localName === 'input' && !['button', 'submit', 'reset', 'image'].includes(el.type))
            return {
              ...info,
              refuse: `it's a ${el.type} input, not a file input or a button that opens a file chooser`,
            }
          else {
            // Only an input of the same form as the button (its form owner,
            // which a form= attribute can set), or of no form when the button
            // has none.
            const form = 'form' in el ? el.form : el.closest('form')
            for (let a = el.parentElement, i = 0; a && i < 4; a = a.parentElement, i++) {
              const found = [...a.querySelectorAll('input[type=file]')].filter((x) => x.form === form)
              if (found.length > 1)
                return {
                  ...info,
                  refuse:
                    "there are several file inputs around it, and Firefox can't tell which one it opens: pass the ref of the file input or its label",
                }
              if (found.length === 1) {
                input = found[0]
                via = 'nearby'
                break
              }
              if (a === form) break
            }
            if (!input)
              return {
                ...info,
                refuse:
                  "no file input was found around it (Firefox can't watch which file chooser a button opens): pass the ref of the file input or its label",
              }
          }
          if (isDisabled(input)) return { ...info, refuse: 'the file input is disabled' }
          if (inertAncestor(input)) return { ...info, refuse: 'the file input is inert' }
          if (count > 1 && !input.multiple)
            return { ...info, refuse: `this file input takes one file, not ${count}` }
          info.upload = true
          info.inputEl = input
          info.via = via
          info.multiple = input.multiple
        } else if (action === 'check') {
          const native = el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio')
          const role = (el.getAttribute('role') || '').slice(0, 40)
          const aria = ['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(role)
          const ac = el.getAttribute('aria-checked')
          if (!native && !aria) info.refuse = "it isn't a checkbox, switch or radio button"
          else if (!native && !['true', 'false', 'mixed'].includes(ac))
            info.refuse = 'its aria-checked state is missing or malformed'
          else if (info.disabled) info.refuse = "it's disabled"
          else if (info.inert) info.refuse = "it's inert"
          else if (info.hidden) info.refuse = "it's hidden"
          info.current = native
            ? el.indeterminate
              ? 'mixed'
              : el.checked
            : ac === 'mixed'
              ? 'mixed'
              : ac === 'true'
          info.radio = native ? el.type === 'radio' : /radio/.test(role)
          if (!info.refuse && info.radio && info.current === true && checked === false)
            info.refuse = "a radio button can't be unchecked; choose another option instead"
        }
        if (at && !info.refuse) {
          const { width, height } = boxOf(el)
          if (!(at[0] >= 0 && at[0] < width && at[1] >= 0 && at[1] < height))
            info.refuse = `${at.join(', ')} isn't in it: it is ${Math.round(width)} by ${Math.round(height)} CSS pixels`
        }
        return info
      })
    }
    const nativeValueSetter = (el) =>
      Object.getOwnPropertyDescriptor(
        el.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
        'value',
      ).set
    // The steps. Each returns what it did; none starts anything that outlives it.
    // The page's queued microtasks (promise callbacks) running to the end,
    // within a bound (page chains deeper than that are cut short); and the
    // next task (a message on a private channel: unlike a timer it isn't
    // throttled in a background tab, and the page can't see it).
    const MICROTASK_TURNS = 10_000
    const microtaskTurns = async () => {
      for (let i = 0; i < MICROTASK_TURNS; i++) await null
    }
    const nextTask = () =>
      new Promise((resolve) => {
        const ch = new MessageChannel()
        ch.port1.onmessage = () => (ch.port1.close(), resolve())
        ch.port2.postMessage(0)
      })
    // Everything a node is in, from itself outwards, closed shadow trees too.
    const chainOf = (node) => {
      const out = []
      for (let n = node, i = 0; n && i < 10_000; n = parentOf(n), i++) if (n.nodeType === 1) out.push(n)
      return out
    }
    // Between two events of one input the page's queued microtasks run, and focus events go
    // out for what they moved.
    const settled = async () => {
      await microtaskTurns()
      focusEvents()
    }
    const MOUSE = { pointerId: 0, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 } // Firefox numbers it 0
    let over = [] // what the synthetic pointer is over: an element and all it is in
    // Moves it to an element, at a point there. As from Firefox, the page hears what the
    // pointer leaves, what it comes to and that it moved, first as pointer events and then as
    // mouse events.
    async function moveTo(el, at) {
      const from = over.find((n) => n.isConnected) ?? null
      const now = chainOf(el)
      const left = over.filter((n) => n.isConnected && !now.includes(n))
      const come = now.filter((n) => !over.includes(n)).reverse()
      over = now
      for (const [kind, Ctor, more] of [
        ['pointer', PointerEvent, { ...MOUSE, button: -1 }],
        ['mouse', MouseEvent, {}],
      ]) {
        const tell = async (what, nodes, init) => {
          for (const n of nodes) n.dispatchEvent(new Ctor(kind + what, { ...at, ...more, ...init }))
          await settled()
        }
        // Each element hears for itself that the pointer comes or goes.
        const alone = { bubbles: false, cancelable: false, composed: false }
        if (from && from !== el) {
          await tell('out', [from], { relatedTarget: el })
          await tell('leave', left, { ...alone, relatedTarget: el })
        }
        if (from !== el) {
          await tell('over', [el], { relatedTarget: from })
          await tell('enter', come, { ...alone, relatedTarget: from })
        }
        await tell('move', [el])
      }
    }
    // A mouse event at a point of the visible area.
    const eventAt = ({ x, y }) => ({
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x + (window.mozInnerScreenX ?? 0),
      screenY: y + (window.mozInnerScreenY ?? 0),
      button: 0,
    })
    const overIt = (why) => `as the pointer came over it, that changed what is there: ${why}`
    const LEFT = { why: 'as the pointer came over it, it left the page', left: true }
    // Whether a click still gets to an element where that was found to be so: at the same point
    // of the visible area, and if one of the element was asked for (at), of that.
    function still(el, found, { at, taker }) {
      const now = hitCheck(el, { point: found, taker })
      const moved = at && now.ok && Math.hypot(now.dx - found.dx, now.dy - found.dy) >= 1
      return moved ? { why: 'it moves away each time' } : now
    }
    // Has the pointer come over an element, where a click is to go. That may change what is
    // there: then it is aimed at anew, but not at a control in it that only came up for this.
    // taker: what in it may take the click, if it has been aimed at before.
    async function comeOver(el, at, taker) {
      const again = taker !== undefined
      let found = hitCheck(el, { at, taker })
      if (!again) taker = found.taken
      let changed = again && found.why
      for (let tries = 5; found.ok && tries; tries--) {
        await moveTo(elementAt(found.x, found.y), eventAt(found))
        await nextTask()
        const now = still(el, found, { at, taker })
        if (now.ok) return now
        found = hitCheck(el, { at, taker })
        changed = found.why ?? now.why
      }
      if (!el.isConnected) return LEFT
      return changed ? { why: overIt(changed) } : found
    }
    // What took the click where it was aimed before (over), or null if nothing did.
    const takerOf = (over) => reg.elementOf(over.taken) ?? null
    const RAW_STEPS = {
      // Into view, with a point of it (at) if one is asked for. unless: not if the pointer
      // gets to it already; if it doesn't by the end, why. drawn: given if the page is to have
      // heard of it by the end.
      scroll: (el, { at, unless, drawn }) => {
        if (unless && inReach(el, at)) return { scrolled: false }
        const scroll = () => {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
          if (at || (!el.getClientRects().length && boxOf(el).width)) bringIn(el, at)
        }
        if (drawn !== undefined) return scrolling(el, scroll, drawn)
        scroll()
        return { scrolled: true, why: hitCheck(el, { at }).why }
      },
      // keys: a text that real keys are to put over what it holds (clear) or at its caret.
      // Gives how it is before that, and of an editable area, what they replace.
      focus: (el, { keys }) => {
        el.focus({ preventScroll: true })
        if (!keys) return { focused: deepActive() === el }
        const { text, clear } = keys
        const { kind } = typeKind(el)
        if (kind === 'editable') RAW_STEPS.selectContents(el, { clear })
        else if (kind === 'text') {
          const [from, to] = clear === false ? [el.selectionStart, el.selectionEnd] : [0, el.value.length]
          lastSet.set(el, el.value.slice(0, from) + text + el.value.slice(to))
        }
        followKeys(el)
        return { ...typed(el), before: kind === 'editable' ? replacing(el) : null }
      },
      beforeinput: (el, { data }) => ({
        cancelled: !el.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType: 'insertText',
            data,
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        ),
      }),
      // The field's new value: the text (clear) or the text at the caret,
      // which must still be where the check saw it.
      setValue: (el, { text, clear, selection }) =>
        budgeted(() => {
          let next = text
          if (clear === false) {
            let sel = null
            try {
              sel = [el.selectionStart, el.selectionEnd]
            } catch {
              /* Treat an unreadable caret as moved. */
            }
            if (!sel || !selection || sel[0] !== selection[0] || sel[1] !== selection[1])
              return { refused: 'the caret moved before the text was inserted' }
            next = el.value.slice(0, sel[0]) + text + el.value.slice(sel[1])
          }
          const k = typeKind(el)
          const v = validateDetached(el, k.kind, next)
          if (!v.ok) return { refused: v.why }
          nativeValueSetter(el).call(el, v.normalized)
          lastSet.set(el, el.value)
          if (clear === false && typeof el.setSelectionRange === 'function') {
            try {
              const at = selection[0] + text.length
              el.setSelectionRange(at, at)
            } catch {
              /* Some value input types have no selection. */
            }
          }
          return { applied: true }
        }),
      input: (el, { data, select }) => (
        el.dispatchEvent(
          select
            ? new Event('input', { bubbles: true, composed: true })
            : new InputEvent('input', { inputType: 'insertText', data, bubbles: true, composed: true }),
        ),
        {}
      ),
      change: (el) => (el.dispatchEvent(new Event('change', { bubbles: true })), {}),
      // Exactly these options selected: the very options the check chose, each
      // still in this select, enabled and with the value it had.
      setSelected: (el, { options, expect }) =>
        budgeted(() => {
          if (
            !Array.isArray(options) ||
            !options.length ||
            !Array.isArray(expect) ||
            expect.length !== options.length
          )
            return { refused: 'the options are unknown' }
          if (!el.multiple && options.length > 1)
            return { refused: 'the select no longer takes several options' }
          for (let i = 0; i < options.length; i++) {
            const o = options[i]
            if (!o || !o.isConnected || o.localName !== 'option')
              return { refused: 'an option left the page' }
            const group = o.parentElement?.localName === 'optgroup' ? o.parentElement : null
            if ((group ? group.parentElement : o.parentElement) !== el)
              return { refused: 'an option moved out of the select' }
            if (o.disabled || group?.disabled) return { refused: 'an option became disabled' }
            if (o.value !== expect[i]) return { refused: "an option's value changed" }
          }
          if (isDisabled(el)) return { refused: 'the select became disabled' }
          const opts = optionsOf(el)
          if (!opts) return { refused: 'the select changed' }
          const want = new Set(options)
          if (el.multiple) for (const x of opts) x.o.selected = want.has(x.o)
          else options[0].selected = true
          return { applied: true }
        }),
      // The pointer over the element, where a click would go, by the events a mouse gives.
      // press: it is to be pressed there next (pointerClick, over). over: where it was before,
      // if it didn't get to that.
      hover: async (el, { at, press, over }) => {
        if (press) return { ...plain(await comeOver(el, at, over && takerOf(over))), ratio: devicePixelRatio }
        const found = hitCheck(el, { at })
        if (found.why) return { refused: found.why }
        await moveTo(elementAt(found.x, found.y), eventAt(found))
        return { where: found.where }
      },
      // A click as a mouse makes one, at the element's centre, another point of it
      // (at) or where hitCheck finds that one gets to it, else refused: pointer and
      // mouse events over, down and up, the focus a press gives, then the
      // click (whose activation behaviour, such as following a link or
      // toggling a checkbox, the browser runs as for HTMLElement.click). Pages
      // that act on mousedown/mouseup or pointer events (toolbars that act on
      // a press and release, menus that open on press) see them. Events go to
      // what is at that point, as a real click's would. With force, every
      // event goes to the element itself, whatever covers it or wherever it
      // is. isTrusted is false, as for every synthetic event.
      //
      // button: left, middle or right. Firefox sends the page no click for
      // the middle and right buttons but an auxclick, and for the right one a
      // contextmenu between mousedown and pointerup (none with Shift held).
      // modifiers: the keys counted as held, as flags on the press, release
      // and click events; the hover before them carries none, and no key
      // event is sent. second: a double click's second click, with its
      // detail 2 and the dblclick after it, sent at the point the first used
      // (point) to whatever is there by then, with no hover first; its
      // element (el) may have left the page, and is then null. over: where a
      // hover step has had the pointer come over the element already. If that
      // is no longer so, nothing is pressed (again: it is to be aimed at anew).
      pointerClick: async (
        el,
        { force = false, at: spot, button = 'left', modifiers = [], second = false, point = null, over } = {},
      ) => {
        const doc = el?.ownerDocument ?? document
        const win = doc.defaultView
        // With force every event goes to the element itself, so it must still be there.
        if (second && force && !el) return { elementGone: true }
        // A real click is three input events: moving onto the element, the
        // press and the release. Within one, the browser sends its events
        // (pointerdown then mousedown; pointerup, mouseup, then click) with
        // only the page's queued microtasks (promise callbacks) running in
        // between, never a timer or other task; between them, anything may
        // run. So: between the events of one input, a long burst of microtask
        // turns (page chains deeper than that are cut short); between inputs,
        // a task boundary (a message on a private channel: unlike a timer it
        // isn't throttled in a background tab, and the page can't see it).
        // A real click also runs microtasks between one listener and the next
        // and before the click's default action, which a synthetic event
        // can't (docs/how-it-works.md).
        // A double click's second click comes with the pointer already there.
        let found = point
        if (!second && force) {
          found = { ...nearest(pointOf(boxOf(el), spot)), where: spot ? inIt(...spot) : 'at its centre' }
          await moveTo(el, eventAt(found))
          await nextTask()
          if (!el.isConnected) found = LEFT
        } else if (!second && over) {
          found = still(el, over, { at: spot, taker: takerOf(over) })
          if (found.why) return { refused: overIt(found.why), again: true }
        } else if (!second) found = await comeOver(el, spot)
        if (found.why) return { refused: found.why, left: found.left }
        const { x, y, where } = found
        const BUTTON = { left: 0, middle: 1, right: 2 }
        const PRESSED = { left: 1, middle: 4, right: 2 } // its bit in buttons
        const held = new Set(Array.isArray(modifiers) ? modifiers : [])
        const keys = {
          altKey: held.has('Alt'),
          ctrlKey: held.has('Control'),
          metaKey: held.has('Meta'),
          shiftKey: held.has('Shift'),
        }
        const detail = second ? 2 : 1
        // The press, the release and what follows them: the button, and the keys held.
        const press = { ...eventAt(found), ...keys, button: BUTTON[button] }
        const fire = (to, type, opts, Ctor = MouseEvent) => to.dispatchEvent(new Ctor(type, opts))
        // Firefox sends no mousedown, mouseup, click, auxclick, contextmenu or
        // dblclick (pointer, hover and move events, yes) to a disabled form
        // control or what's inside one, judged when each is sent. :disabled
        // already knows a disabled fieldset's first legend isn't disabled.
        const mouseBlocked = (n) => {
          for (let m = n, i = 0; m && i < 10_000; m = parentOf(m), i++) {
            if (m.nodeType === 1 && /^(button|input|select|textarea)$/.test(m.localName)) {
              try {
                if (m.matches(':disabled')) return true
              } catch {
                /* Continue up the composed tree. */
              }
            }
          }
          return false
        }
        // Whether it was sent (and not cancelled), or null if it couldn't be sent.
        const mouse = (to, type, opts, Ctor) => (mouseBlocked(to) ? null : fire(to, type, opts, Ctor))
        // Like Firefox, each step aims at what is under the pointer when it
        // happens (the one before may have moved or replaced things), and a mouse
        // event that follows a pointer event goes to that pointer event's
        // target or, if a handler removed it, its nearest ancestor still in
        // the page (never to something put there since).
        const atPoint = () => (force ? el : (elementAt(x, y) ?? doc.body ?? doc.documentElement))
        // Which nodes a pointer event's handlers removed, even if they put them
        // back (Firefox then sends the mouse event that follows to the nearest
        // ancestor that stayed): childList changes in every tree the chain is
        // in, read synchronously.
        const dispatchWatching = async (chain, run) => {
          // Records come to the callback while the page's queued work runs,
          // and the rest from takeRecords.
          const removed = new Set()
          const note = (list) => {
            for (const rec of list) for (const n of rec.removedNodes) removed.add(n)
          }
          const mo = new MutationObserver(note)
          const roots = new Set(chain.map((m) => m.getRootNode()))
          for (const r of roots) mo.observe(r, { childList: true, subtree: true })
          let result
          try {
            result = run()
            await settled()
          } finally {
            note(mo.takeRecords())
            mo.disconnect()
          }
          return { result, removed }
        }
        // The nearest node of the chain above everything that was removed
        // (removing a node takes everything inside it), if still in the page.
        const survivor = (chain, removed) => {
          let k = -1
          chain.forEach((m, i) => removed.has(m) && (k = i))
          const m = chain[k + 1] ?? null
          return m && m.isConnected ? m : null
        }
        // The press. A cancelled pointerdown suppresses mousedown and mouseup,
        // not the click.
        const pressAt = atPoint()
        // Whether that gets to the element asked for, judged now: the events'
        // handlers may take it out of the page.
        const pressOnEl = !!wayTo(el, pressAt)
        const pressChain = chainOf(pressAt)
        const pd = await dispatchWatching(pressChain, () =>
          pressAt
            ? fire(
                pressAt,
                'pointerdown',
                { ...press, ...MOUSE, buttons: PRESSED[button], pressure: 0.5 },
                PointerEvent,
              )
            : false,
        )
        const pointerDown = pd.result
        const downTarget = survivor(pressChain, pd.removed)
        let mouseDown = false
        if (pointerDown && downTarget) {
          mouseDown = mouse(downTarget, 'mousedown', { ...press, buttons: PRESSED[button], detail }) !== false
          await settled()
          // A press focuses the nearest focusable element around the point,
          // unless the page cancelled mousedown. With nothing focusable there,
          // the focus goes to this document (a real press on plain content
          // focuses the document it's in, a frame's too). Any button does.
          if (mouseDown && downTarget.isConnected && !mouseBlocked(downTarget)) {
            let focused = false
            for (let n = downTarget, i = 0; n && i < 10_000; n = parentOf(n), i++) {
              if (
                n.nodeType === 1 &&
                (n.tabIndex >= 0 || n.hasAttribute('tabindex') || n.isContentEditable) &&
                !isDisabled(n)
              ) {
                n.focus({ preventScroll: true })
                focused = true
                break
              }
            }
            if (!focused) {
              if (win !== win.top) win.focus() // focus into this frame
              const was = deepActive()
              if (was && was !== doc.body && was !== doc.documentElement) was.blur?.()
            }
            await settled()
          }
        }
        // The right button's contextmenu, part of the press, aimed afresh at
        // what is under the point (a cancelled pointerdown or mousedown
        // doesn't stop it). With Shift held Firefox doesn't send it: the
        // browser's own menu opens without asking the page, which a synthetic
        // event can't make it do.
        let contextMenu
        if (button === 'right') {
          if (keys.shiftKey) contextMenu = 'shift'
          else {
            const to = atPoint()
            const r = to
              ? mouse(
                  to,
                  'contextmenu',
                  { ...press, ...MOUSE, buttons: PRESSED[button], detail },
                  PointerEvent,
                )
              : null
            contextMenu = r === null ? 'blocked' : r ? 'not cancelled' : 'cancelled'
            await settled()
          }
        }
        // The release: another input event.
        await nextTask()
        const upAt = atPoint()
        const upChain = chainOf(upAt)
        const pu = await dispatchWatching(
          upChain,
          () =>
            upAt && fire(upAt, 'pointerup', { ...press, ...MOUSE, buttons: 0, pressure: 0 }, PointerEvent),
        )
        const upTarget = survivor(upChain, pu.removed)
        // Where the click will go is settled before mouseup's handlers run, as
        // in Firefox: the nearest element containing both the element mousedown
        // went to and the one mouseup goes to, as they are now; none if either
        // has left the page. It's sent there after mouseup if that is still in
        // the page. Whether it activates the element asked for depends on where
        // that is, as for a real click. The middle and right buttons' auxclick,
        // and a double click's dblclick, go where the click goes.
        let clickTarget = null
        if (downTarget?.isConnected && upTarget?.isConnected) {
          for (let n = downTarget, i = 0; n && i < 10_000; n = parentOf(n), i++) {
            if (n.nodeType === 1 && inside(n, upTarget)) {
              clickTarget = n
              break
            }
          }
        }
        // Firefox gives mouseup the click count only when a click can follow
        // it, and 0 otherwise (a press whose element the page replaced).
        if (pointerDown && upTarget) {
          mouse(upTarget, 'mouseup', { ...press, buttons: 0, detail: clickTarget ? detail : 0 })
          await settled()
        }
        const base = {
          pressCancelled: !pointerDown || !mouseDown,
          point: { x, y, ratio: devicePixelRatio },
          where,
          ...(contextMenu ? { contextMenu } : {}),
        }
        if (!clickTarget || !clickTarget.isConnected || mouseBlocked(clickTarget))
          return {
            ...base,
            clickSkipped: 'the page removed, moved or disabled the pressed element during the press',
          }
        // Firefox's click, auxclick and contextmenu are PointerEvents
        // (pointerType mouse), and its dblclick a MouseEvent.
        // Nothing follows the click, so the step answers at once (a click that
        // navigates or opens a tab may stop this page's timers).
        // Whether it gets to the element asked for is judged before it is
        // sent: its handlers may redraw what was clicked.
        const clickOnEl = !!wayTo(el, clickTarget)
        fire(
          clickTarget,
          button === 'left' ? 'click' : 'auxclick',
          { ...press, ...MOUSE, buttons: 0, detail },
          PointerEvent,
        )
        let dblclick
        if (second) {
          await settled()
          dblclick =
            clickTarget.isConnected &&
            mouse(clickTarget, 'dblclick', { ...press, buttons: 0, detail }) !== null
        }
        const more = second ? { dblclick } : {}
        if (!clickOnEl && !pressOnEl)
          return {
            ...base,
            ...more,
            clickedElsewhere: second
              ? 'by the second press, something else was at the point, so the second click went there'
              : 'the page moved or replaced the element under the pointer during the press, so the click landed on something else',
          }
        if (!clickOnEl)
          return {
            ...base,
            ...more,
            clickedElsewhere:
              'the press and the release ended up on different elements, so the click landed on what contains both',
          }
        return { ...base, ...more }
      },
      // The files on a file input, as a picked file would put them (no event:
      // input and change are their own steps). Each file is built here from
      // its bytes, with its name, type and modification time.
      setFiles: (el, { files }) => {
        if (!(el.localName === 'input' && el.type === 'file'))
          return { refused: "it's no longer a file input" }
        if (isDisabled(el)) return { refused: 'the file input became disabled' }
        if (!Array.isArray(files) || !files.length) return { refused: 'no files to put on it' }
        if (files.length > 1 && !el.multiple)
          return { refused: 'the file input no longer takes several files' }
        const dt = new DataTransfer()
        for (const f of files) {
          if (!f || typeof f.name !== 'string' || !(f.bytes instanceof Uint8Array))
            return { refused: "a file's contents are missing" }
          dt.items.add(
            new File([f.bytes], f.name, {
              type: typeof f.type === 'string' ? f.type : '',
              lastModified: Number.isFinite(f.lastModified) ? f.lastModified : Date.now(),
            }),
          )
        }
        el.files = dt.files
        return { applied: true }
      },
      // An editable area: its contents selected (clear) or the caret kept (at
      // the end when it isn't inside the area), ready for insertText.
      selectContents: (el, { clear }) => {
        const doc = el.ownerDocument
        const sel = doc.getSelection()
        if (!sel) return { refused: 'the page has no selection to type into' }
        const inside = sel.rangeCount && el.contains(sel.getRangeAt(0).commonAncestorContainer)
        if (clear !== false || !inside) {
          const r = doc.createRange()
          r.selectNodeContents(el)
          if (clear === false) r.collapse(false)
          sel.removeAllRanges()
          sel.addRange(r)
        }
        return {}
      },
      // Text typed the way the browser's editing does it (beforeinput/input
      // come from the browser); empty text deletes the selection.
      // Only when every selected range lies wholly inside the target, which
      // must still be editable: a page handler may have moved the selection
      // since selectContents.
      insertText: (el, { text }) => {
        const doc = el.ownerDocument
        if (!el.isConnected || !el.isContentEditable) return { refused: 'the area is no longer editable' }
        const sel = doc.getSelection()
        if (!sel || !sel.rangeCount) return { refused: 'the area has no selection to type into' }
        for (let i = 0; i < sel.rangeCount; i++) {
          const r = sel.getRangeAt(i)
          if (!el.contains(r.startContainer) || !el.contains(r.endContainer))
            return { refused: 'the selection moved out of the editable area' }
        }
        // (Nothing to type at a caret is nothing to do: "delete" there would
        // remove the character before it.)
        // What the text will replace, recorded first so the result can be
        // checked against exactly that.
        const before = replacing(el)
        if (!text && sel.isCollapsed) return { applied: true, before }
        const applied = text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete', false)
        return { applied, before }
      },
      // Enter, pressed synthetically on the field (type with submit): keydown
      // and keypress, then, unless the page cancelled either, what Enter does
      // in a form field (submitLikeEnter), then keyup as the next input event.
      // Between the events only the page's queued microtasks run, as in a
      // click. A real Enter's other defaults (a new line in a multi-line
      // field, say) aren't emulated. The form's submit events are watched from
      // before the keys, since a page may submit it from its own key handler.
      pressEnter: async (el) => {
        const win = el.ownerDocument.defaultView
        const init = {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
          view: win,
        }
        const fire = (type, extra = {}) => el.dispatchEvent(new KeyboardEvent(type, { ...init, ...extra }))
        const formOf = () => (el.localName === 'input' || el.localName === 'textarea' ? el.form : null)
        const formBefore = formOf()
        // Every submit event in the field's tree (a document, or a shadow
        // root, whose forms' submit events go no further); which form counts
        // is decided after the key handlers, which may move the field.
        const root = el.getRootNode()
        // (The target is noted as the event passes: once dispatched, an
        // event from inside a shadow tree no longer names it.)
        const seen = []
        const onSubmit = (e) => seen.push({ e, target: e.target })
        root.addEventListener('submit', onSubmit, true)
        const out = {}
        try {
          const down = fire('keydown')
          await microtaskTurns()
          const press = down && fire('keypress', { charCode: 13 })
          await microtaskTurns()
          if (!press) out.keyCancelled = true
          else out.submit = submitLikeEnter(el, formOf(), seen)
          await microtaskTurns()
        } finally {
          root.removeEventListener('submit', onSubmit, true)
        }
        if (out.keyCancelled)
          out.pageSubmitted = seen.some(
            (x) => !x.e.defaultPrevented && (x.target === formOf() || x.target === formBefore),
          )
        await nextTask()
        fire('keyup')
        return out
      },
    }
    // The fields whose Enter submits their form (colour and range inputs'
    // doesn't), and which, more than one of them, keep a form with no submit
    // button from being submitted by Enter.
    const ENTER_SUBMITS = new Set([
      'text',
      'search',
      'url',
      'tel',
      'email',
      'password',
      'date',
      'month',
      'week',
      'time',
      'datetime-local',
      'number',
    ])
    const isSubmitButton = (c) =>
      (c.localName === 'button' && c.type === 'submit') ||
      (c.localName === 'input' && (c.type === 'submit' || c.type === 'image'))
    // A form's default button: its first submit button in tree order, image
    // inputs and buttons tied to it from outside by a form attribute included.
    function defaultButton(form) {
      for (const c of form.getRootNode().querySelectorAll('button, input'))
        if (c.form === form && isSubmitButton(c)) return c
      return null
    }
    // What Enter does in a form field: the form's implicit submission. With a
    // default button, a click on it, whose activation submits the form with
    // the browser's validation and the form's submit handlers (a disabled one
    // submits nothing). Without one, the form's own submission (requestSubmit:
    // validation and handlers too), unless more than one field blocks it.
    // seen: the submit events in the field's tree so far ({ e, target }), to
    // say what happened:
    // { done, via } or { done: false, why }.
    function submitLikeEnter(el, form, seen) {
      if (el.localName === 'textarea')
        return {
          done: false,
          why: 'Enter in a multi-line field starts a new line instead of submitting; only the key events were sent, and no line was added',
        }
      if (el.localName !== 'input' || !form)
        return { done: false, why: "the field isn't in a form, so only the key events were sent" }
      if (!ENTER_SUBMITS.has(el.type))
        return {
          done: false,
          why: `Enter in a ${el.type} input doesn't submit its form; only the key events were sent`,
        }
      const fields = [...form.elements]
      const button = defaultButton(form)
      if (button?.matches(':disabled'))
        return { done: false, why: "the form's default button is disabled, so Enter submits nothing" }
      if (!button && fields.filter((c) => c.localName === 'input' && ENTER_SUBMITS.has(c.type)).length > 1)
        return {
          done: false,
          why: "the form has no submit button and more than one text field, so Enter doesn't submit it",
        }
      const from = seen.length
      if (button) button.click()
      else form.requestSubmit()
      const mine = seen
        .slice(from)
        .filter((x) => x.target === form)
        .map((x) => x.e)
      const via = button ? 'its default button' : 'the form itself'
      if (mine.some((e) => !e.defaultPrevented)) return { done: true, via }
      if (mine.length)
        return {
          done: false,
          why: "the page's submit handler cancelled the submission (it may send the form its own way)",
        }
      const validates = !form.noValidate && !button?.formNoValidate
      const invalid = validates && fields.find((c) => c.willValidate && c.validity && !c.validity.valid)
      if (invalid)
        return {
          done: false,
          why: `a field failed the form's validation (${invalid.name || invalid.id || invalid.localName}: ${String(invalid.validationMessage).slice(0, 120)}), so the form wasn't submitted`,
        }
      return {
        done: false,
        why: button
          ? "the page cancelled the default button's click, so the form wasn't submitted"
          : "the form wasn't submitted",
      }
    }
    // Every step notes a password field before and after it runs (the page's
    // handlers run inside it), and says if the field has ever been one.
    const STEPS = Object.fromEntries(
      Object.entries(RAW_STEPS).map(([name, fn]) => [
        name,
        // The focus as it is when the step starts is what the page has been
        // told (focus moved between steps isn't the action's). Once the step
        // and the microtasks it queued have run, focus events go out for what
        // they moved.
        async (el, args) => {
          notePassword(el)
          focusAnnounced = focusNow()
          try {
            return await fn(el, args)
          } finally {
            notePassword(el)
            await microtaskTurns()
            notePassword(el)
            focusEvents()
          }
        },
      ]),
    )
    // Focus events where Firefox sends none. Firefox fires focus, blur,
    // focusin and focusout only in a document that has the focus (its tab is
    // the selected tab of the focused window); elsewhere the focus moves
    // (document.activeElement) without them. So when a step, or the page
    // during one, moves the focus in a document without it, they are sent as
    // Firefox sends them: blur and focusout on what lost it, focus and
    // focusin on what gained it, each with the other as relatedTarget. After
    // each event, where the focus is now decides what follows, as in Firefox:
    // a focus handler that passes the focus on means no focusin for its
    // element, but blur and focusout for it and the events for the next one;
    // a blur handler that takes the focus elsewhere gets that element focus
    // and focusin (with no relatedTarget), then the focusout it was owed.
    // Focus that goes into a frame gives the field that lost it blur and
    // focusout with no relatedTarget, and the frame element nothing.
    let focusAnnounced = null // what the page was last told has the focus
    const isFrameElement = (n) => n?.nodeType === 1 && /^(iframe|frame|object|embed)$/.test(n.localName)
    // The focused element, if one is (not the body, nor nothing).
    const focusNow = () => {
      const a = deepActive()
      return a && a !== document.body && a !== document.documentElement ? a : null
    }
    function focusEvents() {
      if (document.hasFocus()) return void (focusAnnounced = focusNow())
      const send = (to, type, relatedTarget) =>
        to.dispatchEvent(
          new FocusEvent(type, {
            bubbles: type === 'focusin' || type === 'focusout',
            composed: true,
            relatedTarget,
            view: document.defaultView,
          }),
        )
      let budget = 20 // events, at most: handlers can pass the focus around for ever
      // The page was told `from` has the focus, and it's at `to` now.
      const move = (from, to) => {
        if (from === to || budget <= 0) return
        const rt = isFrameElement(to) ? null : to
        if (from && from.isConnected && !isFrameElement(from)) {
          budget -= 2
          focusAnnounced = null
          send(from, 'blur', rt)
          if (focusNow() !== to) {
            move(null, focusNow())
            send(from, 'focusout', rt)
            return
          }
          send(from, 'focusout', rt)
          if (focusNow() !== to) return move(null, focusNow())
        }
        focusAnnounced = to
        if (!to || isFrameElement(to)) return
        const lost = from && !isFrameElement(from) ? from : null
        budget -= 2
        send(to, 'focus', lost)
        if (focusNow() !== to) return move(to, focusNow())
        send(to, 'focusin', lost)
        if (focusNow() !== to) move(to, focusNow())
      }
      move(focusAnnounced, focusNow())
    }
    // A hit check for the background: its label, and what in it takes the click, by their ids.
    const plain = ({ label, taken, ...found }) => ({
      ...found,
      ...(label && { label: reg.localIdOf(label) }),
      ...(taken && { taken: reg.localIdOf(taken) }),
    })
    // Option ids (from a select's check) back to the options; null for any gone.
    const optionsFor = (list) => (Array.isArray(list) ? list.slice(0, 100).map((i) => reg.elementOf(i)) : [])

    return {
      // For actions: checks, which change nothing.
      readState: ({ id }) => withElement(id, (el) => readState(el)),
      // Once the page has no dialog to wait on, which holds its timers up.
      typed: async ({ id, first }) => {
        await new Promise((done) => clock.setTimeout(done, 0))
        if (first) followKeys(null)
        return id === undefined ? typed(null) : withElement(id, typed)
      },
      preflight: ({ id, action, text, clear, real, values, checked, count, force, at }) =>
        withElement(id, (el) => {
          const info = preflight(el, action, {
            text: String(text ?? ''),
            clear: clear !== false,
            real: real === true,
            values: Array.isArray(values) ? values.slice(0, 101) : [],
            checked,
            count: Number.isSafeInteger(count) ? count : 1,
            force: force === true,
            at,
          })
          // Elements go back as ids, never as elements: the file input an
          // upload goes on, the select an option belongs to, the options chosen.
          if (info.inputEl) {
            info.inputId = reg.localIdOf(info.inputEl)
            delete info.inputEl
          }
          if (info.selectEl) {
            info.selectId = reg.localIdOf(info.selectEl)
            delete info.selectEl
          }
          if (info.chosenEls) {
            info.optionIds = info.chosenEls.map((o) => reg.localIdOf(o))
            delete info.chosenEls
          }
          return info
        }),
      hitCheck: ({ id, taker, ...of }) =>
        withElement(id, (el) => ({
          ...plain(hitCheck(el, { ...of, taker: taker && reg.elementOf(taker) })),
          ratio: devicePixelRatio,
        })),
      // Scrolls an area by most of what it shows, or all the way: the first one that scrolls
      // that way of an element (id) and those around it. Without one, that is the page, or if
      // that doesn't scroll, what is in the middle of it. A frame there is only told, unless
      // it is to be gone past.
      scroll: async ({ id = null, way, all = false, past = false, drawn }) => {
        const el = id === null ? null : reg.elementOf(id)
        if (id !== null && !el) return { stale: true }
        const across = way === 'left' || way === 'right'
        let area = el ?? page()
        if (!el && !scrolls(area, across)) area = elementAt(innerWidth / 2, innerHeight / 2) ?? area
        if (isFrameElement(area) && !past) return { frameId: frameIdOf(area) }
        while (area && !scrolls(area, across)) area = parentOf(area)
        if (!area) return { none: true }
        scrolled = area
        const [whole, shown] = across
          ? [area.scrollWidth, area.clientWidth]
          : [area.scrollHeight, area.clientHeight]
        const by = all ? whole : 0.9 * shown
        const far = way === 'up' || way === 'left' ? -by : by
        const scroll = () => area.scrollBy({ [across ? 'left' : 'top']: far, behavior: 'instant' })
        const which = area === page() ? 'page' : area === el ? 'element' : 'around'
        return { which, ...(await scrolling(area, scroll, drawn)) }
      },
      // How far what was last scrolled can be scrolled on each way now.
      room: () => (scrolled?.isConnected ? room(scrolled) : null),
      // Where a point of the page in a frame is in this document, by the frame's box here,
      // or with here: true a point of this one, and whether the frame is what is there.
      // ratio: the screen's pixels to one of the page in the frame, as that has it.
      frameAt: ({ id, x, y, here, ratio }) =>
        withElement(id, (el) => {
          const box = rectOf(el, true, ratio)
          const point = here ? { x, y } : { x: box.left + x * box.scaleX, y: box.top + y * box.scaleY }
          return { ...box, ...point, ...plain(hitCheck(el, { point })) }
        }),
      fileState: ({ id }) => withElement(id, (el) => fileState(el)),
      selectedAre: ({ id, optionIds, expect }) =>
        withElement(id, (el) =>
          selectedAre(el, optionsFor(optionIds), Array.isArray(expect) ? expect.slice(0, 100) : null),
        ),
      // Whether this document, or a frame in it, has the keyboard focus.
      hasFocus: () => document.hasFocus(),
      // The frame in it that does, if one does.
      focusedFrame: () => {
        const el = deepActive()
        return isFrameElement(el) ? frameIdOf(el) : null
      },
      // Where this (top) document's visible area is on the screen, in its CSS
      // pixels, and its device pixels per CSS pixel; both count the tab's zoom.
      screen: () => ({
        x: window.mozInnerScreenX,
        y: window.mozInnerScreenY,
        ratio: devicePixelRatio,
        width: innerWidth,
        height: innerHeight,
      }),
      // The element the document keeps as focused while the browser's own
      // controls have the keyboard focus, and giving it the focus back.
      focusedId: () => {
        const el = document.activeElement
        return el && el !== document.body && el !== document.documentElement ? reg.localIdOf(el) : null
      },
      refocus: ({ id }) =>
        withElement(id, (el) => {
          el.focus()
          return document.activeElement === el
        }),
      // One action step on an element: a name from the fixed set.
      step: ({ name, id, ...args }) => {
        if (typeof name !== 'string' || !Object.hasOwn(STEPS, name))
          throw new Error(`unknown step ${String(name).slice(0, 40)}`)
        // A double click's second click goes to the first one's point, to
        // whatever is there by then: its element may have left the page.
        if (name === 'pointerClick' && args.second === true)
          return STEPS.pointerClick(reg.elementOf(id), args)
        return withElement(id, (el) =>
          STEPS[name](
            el,
            name === 'setSelected' ? { options: optionsFor(args.optionIds), expect: args.expect } : args,
          ),
        )
      },
    }
  }
  Object.defineProperty(globalThis, '__agentBridgeActions', { value: Object.freeze(createOperations) })
})()
