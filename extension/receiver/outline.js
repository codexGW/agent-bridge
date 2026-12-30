// The page outline: a bounded DOM/ARIA walker (not Firefox's accessibility
// tree), the roles, names and states it reports, and the page measurements
// screenshots need. A classic script injected into one exact document, in the
// add-on's isolated world, before the other receiver scripts. It installs one namespace
// there (invisible to the page's own scripts) and touches nothing in the
// page: no attributes, no listeners, no changes.
//
// The roles follow the familiar vocabulary (RootWebArea, StaticText, Iframe,
// LabelText, Date, InputTime, ColorWell, textbox, combobox, heading). The
// mapping the end-to-end tests check is the contract, not full HTML-AAM.
;(() => {
  'use strict'
  if (globalThis.__agentBridgeOutline) return

  // Firefox looks up each property of a page's node anew, through a wrapper around it,
  // which takes about ten times as long as reading it. So what is read of every node is
  // read with the browser's own getters and methods, taken once.
  const uncurried = Function.prototype.bind.bind(Function.prototype.call)
  const getter = (owner, name) => uncurried(Object.getOwnPropertyDescriptor(owner.prototype, name).get)
  const method = (owner, name) => uncurried(owner.prototype[name])
  const typeOf = getter(Node, 'nodeType')
  const firstOf = getter(Node, 'firstChild')
  const nextOf = getter(Node, 'nextSibling')
  const rootOf = method(Node, 'getRootNode')
  const isConnected = getter(Node, 'isConnected')
  const documentOf = getter(Node, 'ownerDocument')
  const dataOf = getter(CharacterData, 'data')
  const tagOf = getter(Element, 'localName')
  const spaceOf = getter(Element, 'namespaceURI')
  const has = method(Element, 'hasAttribute')
  const attr = method(Element, 'getAttribute')
  const matches = method(Element, 'matches')
  const closest = method(Element, 'closest')
  const drawn = method(Element, 'checkVisibility')
  const editing = getter(HTMLElement, 'isContentEditable')
  const addressOf = getter(HTMLAnchorElement, 'href')
  const schemeOf = getter(HTMLAnchorElement, 'protocol')
  const assignedTo = method(HTMLSlotElement, 'assignedNodes')
  // An element's shadow root, open or closed (the add-on's isolated world can reach both).
  const shadowOf = getter(Element, 'openOrClosedShadowRoot')
  const nextIn = method(TreeWalker, 'nextNode')
  // Every shadow root in a tree, open or closed, and in those; complete: false if the
  // walk was cut short.
  function shadowRootsIn(tree) {
    const roots = new Set()
    const trees = [tree]
    for (let n = 0; trees.length;) {
      const walker = document.createTreeWalker(trees.pop(), NodeFilter.SHOW_ELEMENT)
      for (let el; (el = nextIn(walker));) {
        if (++n > 200_000 || roots.size > 2_000) return { roots, complete: false }
        const root = shadowOf(el)
        if (root) (roots.add(root), trees.push(root))
      }
    }
    return { roots, complete: true }
  }
  // Whether an element is in a document (this one, unless told) now.
  const isIn = (el, doc = document) => isConnected(el) && documentOf(el) === doc

  const HTML = 'http://www.w3.org/1999/xhtml'
  const ROLE_TOKENS = new Set(
    'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img image insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(
      ' ',
    ),
  )
  // Roles an agent can act on: interactive=true lists these, headings, and
  // other elements that can be acted on (acts, in snapshot).
  const INTERACTIVE = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'option',
    'checkbox',
    'radio',
    'switch',
    'slider',
    'spinbutton',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'treeitem',
    'ColorWell',
    'Date',
    'DateTime',
    'InputTime',
    'textField',
    'Iframe',
    'DisclosureTriangle',
    'video',
    'audio',
  ])
  // Interactive roles whose own content is more to act on (custom ones).
  const HOLDS_CHOICES = new Set(['listbox', 'combobox', 'treeitem'])
  // Roles named by their visible content.
  const NAME_FROM_CONTENT = new Set([
    'DisclosureTriangle',
    'button',
    'link',
    'heading',
    'cell',
    'columnheader',
    'rowheader',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'treeitem',
    'checkbox',
    'radio',
    'switch',
    'LabelText',
    'caption',
    'legend',
    'tooltip',
    'summary',
  ])
  const TRANSPARENT = new Set(['generic', 'none', 'presentation'])
  const SKIPPED = new Set(['script', 'style', 'template', 'noscript', 'head', 'meta', 'link', 'title'])
  // HTML's, not an SVG's <title>.
  const isSkipped = (el, tag = tagOf(el)) => SKIPPED.has(tag) && spaceOf(el) === HTML
  // What these hold is their first value, or for browsers that can't play them.
  const CLOSED = new Set(['textarea', 'video', 'audio'])
  const isClosed = (el, tag = tagOf(el)) => CLOSED.has(tag) && spaceOf(el) === HTML
  // What shows more than the outline tells of, which a click can be aimed at a point of.
  const PICTURES = new Set(['audio', 'canvas', 'video'])
  const isPicture = (el, tag) => PICTURES.has(tag) && spaceOf(el) === HTML
  // Controls, whatever role the page gives them; <a href> too.
  const NATIVE = new Set(['button', 'input', 'select', 'summary', 'textarea'])
  // The attributes that say something of any element. Most have none of them, which one
  // look tells: those are plain below.
  const TELLING =
    '[aria-checked], [aria-disabled], [aria-expanded], [aria-hidden], [aria-label], [aria-labelledby], [aria-pressed], [aria-readonly], [aria-required], [aria-selected], [contenteditable], [hidden], [inert], [onclick], [placeholder], [role], [tabindex], [title]'
  // The arrow keys move the focus in a grid, so all but one part of it that
  // can be acted on have tabindex -1.
  const GRID_PARTS = new Set(['row', 'cell', 'gridcell', 'columnheader', 'rowheader'])

  function implicitRole(el) {
    const tag = tagOf(el)
    switch (tag) {
      case 'a':
      case 'area':
        return has(el, 'href') ? 'link' : 'generic'
      case 'button':
        return 'button'
      case 'input': {
        const t = el.type // normalized by the browser
        if (t === 'hidden') return null
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image' || t === 'file')
          return 'button'
        if (t === 'checkbox') return 'checkbox'
        if (t === 'radio') return 'radio'
        if (t === 'range') return 'slider'
        if (t === 'number') return 'spinbutton'
        if (t === 'search') return has(el, 'list') ? 'combobox' : 'searchbox'
        if (t === 'date') return 'Date'
        if (t === 'time') return 'InputTime'
        if (t === 'datetime-local') return 'DateTime'
        if (t === 'month' || t === 'week') return 'textField'
        if (t === 'color') return 'ColorWell'
        return has(el, 'list') ? 'combobox' : 'textbox'
      }
      case 'textarea':
        return 'textbox'
      case 'select':
        return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
      case 'option':
        return 'option'
      case 'optgroup':
        return 'group'
      case 'img':
        return attr(el, 'alt') === '' ? 'presentation' : 'image'
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading'
      case 'nav':
        return 'navigation'
      case 'main':
        return 'main'
      case 'aside':
        return 'complementary'
      case 'header':
        return closest(el, SECTIONING) ? 'generic' : 'banner'
      case 'footer':
        return closest(el, SECTIONING) ? 'generic' : 'contentinfo'
      case 'form':
        return accName(el, 'form') ? 'form' : 'generic'
      case 'section':
        return accName(el, 'region') ? 'region' : 'generic'
      case 'ul':
      case 'ol':
      case 'menu':
        return 'list'
      case 'li':
        return 'listitem'
      case 'table':
        return 'table'
      case 'tr':
        return 'row'
      case 'td':
        return 'cell'
      case 'th':
        return attr(el, 'scope') === 'row' ? 'rowheader' : 'columnheader'
      case 'caption':
        return 'caption'
      case 'dialog':
        return 'dialog'
      case 'details':
        return 'group'
      case 'summary':
        return 'DisclosureTriangle'
      case 'fieldset':
        return 'group'
      case 'legend':
        return 'legend'
      case 'progress':
        return 'progressbar'
      case 'meter':
        return 'meter'
      case 'iframe':
      case 'frame':
      case 'object':
      case 'embed':
        return 'Iframe'
      case 'label':
        return 'LabelText'
      case 'p':
        return 'paragraph'
      case 'article':
        return 'article'
      case 'hr':
        return 'separator'
      case 'audio':
      case 'canvas':
      case 'video':
        return isPicture(el, tag) ? tag : 'generic'
      default:
        return 'generic'
    }
  }
  // The first recognized explicit role token wins.
  function roleOf(el, plain) {
    const explicit = plain ? null : attr(el, 'role')
    if (explicit) {
      // The first 10 tokens of the first 256 characters.
      const re = /\S+/g
      for (let m, i = 0; i < 10 && (m = re.exec(explicit.slice(0, 256))); i++)
        if (ROLE_TOKENS.has(m[0])) return m[0] === 'image' ? 'img' : m[0]
    }
    return implicitRole(el)
  }
  // The slot a node is assigned to. If Firefox omits it for a closed
  // shadow root, use the rule browsers follow: the first
  // slot in the root named as the node's slot attribute ("" for none, and
  // for text). (A closed root that assigns its slots by hand gives no answer here.)
  function slotOf(n) {
    const assigned = n.openOrClosedAssignedSlot ?? n.assignedSlot
    if (assigned) return assigned
    const root = n.parentElement && shadowOf(n.parentElement)
    if (root?.mode !== 'closed' || root.slotAssignment === 'manual') return null
    const name = n.nodeType === 1 ? (n.getAttribute('slot') ?? '') : n.nodeType === 3 ? '' : null
    if (name === null) return null
    return root.querySelector(name ? `slot[name="${CSS.escape(name)}"]` : 'slot:not([name]), slot[name=""]')
  }
  const collapse = (s, most = 4000) => (s ? String(s).slice(0, most).replace(/\s+/g, ' ').trim() : '')
  const clip = (s, n = 120) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

  // Every DOM read below spends from one work budget per snapshot, which also ends
  // with its time, so no page shape (any number of children, labels, ids, selected
  // options or slotted nodes) can make a step large. Exhausted: names and values
  // come out empty and the snapshot says so.
  let work = Infinity
  let until = Infinity // when that time is over
  let cut = false // a search stopped at its limit: the result may miss something
  function spend() {
    if (--work % 1024 === 0 && performance.now() > until) work = -1
    return work >= 0
  }
  // The first child element named name, among an element's first 100 child
  // nodes (of any kind: comments count too).
  function firstChildNamed(el, name) {
    let i = 0
    for (let c = firstOf(el); c; c = nextOf(c)) {
      if (++i > 100 || !spend()) {
        cut = true
        return null
      }
      if (typeOf(c) === 1 && tagOf(c) === name) return c
    }
    return null
  }
  // The nodes assigned to each slot, looked up once per snapshot: Firefox makes a new
  // list of them each time.
  let slots = null
  function assignedIn(slot) {
    let nodes = slots?.get(slot)
    if (nodes) return nodes
    if (!spend()) return []
    nodes = assignedTo(slot)
    slots?.set(slot, nodes)
    return nodes
  }
  // Gives fn an element's children as the page renders them, until it returns false: a
  // shadow root's, the nodes assigned to a slot (or its fallback content), or its own.
  function eachChild(el, fn) {
    const shadow = shadowOf(el)
    if (!shadow && tagOf(el) === 'slot' && spaceOf(el) === HTML) {
      const assigned = assignedIn(el)
      for (const c of assigned) if (!spend() || fn(c) === false) break
      if (assigned.length) return
    }
    for (let c = firstOf(shadow ?? el); c && fn(c) !== false; c = nextOf(c));
  }
  const SECTIONING = 'article, aside, main, nav, section'
  const FRAMES = new Set(['iframe', 'frame', 'object', 'embed'])

  const VISIBLE = { visibilityProperty: true }
  // true: hidden with its subtree. "visibility": hidden itself, but children
  // can make themselves visible again. For <html> and <body> only rendering
  // counts: browsers ignore aria-hidden and inert there.
  function isHidden(el, plain = false) {
    if (!plain) {
      if (has(el, 'hidden') && el.hidden) return true
      if (attr(el, 'aria-hidden') === 'true' || (has(el, 'inert') && el.inert))
        if (el !== document.documentElement && el !== document.body) return true
    }
    // Most elements have a box, and are visible, which is told sooner than their style.
    if (drawn(el, VISIBLE)) return false
    const cs = getComputedStyle(el)
    if (!cs) return false
    // (An image map's areas never have a box.)
    if (cs.display === 'none') return tagOf(el) !== 'area'
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'visibility'
    return false
  }

  // Bounded visible text of a subtree, for names from content.
  function textContentOf(root, budget = 400, skip = null) {
    let out = ''
    let nodes = 0 // every node counts, also ones too deep to enter
    const visit = (n, depth) => {
      if (out.length > budget || ++nodes > 2000 || !spend()) return
      const type = typeOf(n)
      if (type === 3) return void (out += ' ' + dataOf(n).slice(0, budget))
      if (type !== 1 || depth > 30) return
      const tag = tagOf(n)
      if (isSkipped(n, tag) || n === skip) return
      // A control inside a label isn't part of the label's text, nor what a player holds
      // part of any.
      if (isClosed(n, tag) && (n !== root || tag !== 'textarea')) return
      if (n !== root && tag === 'select') return
      if (n !== root && isHidden(n) === true) return
      if (tag === 'input' && (n.type === 'button' || n.type === 'submit' || n.type === 'reset'))
        out += ' ' + (n.value || '')
      if (tag === 'img') out += ' ' + (attr(n, 'alt') || '').slice(0, budget)
      if (tag === 'details' && !n.open) {
        const sm = firstChildNamed(n, 'summary')
        if (sm) visit(sm, depth + 1)
        return
      }
      eachChild(n, (k) => {
        if (out.length > budget || nodes > 2000 || work < 0) return false
        visit(k, depth + 1)
      })
    }
    visit(root, 0)
    return collapse(out)
  }
  function byIdRefs(el, name) {
    const out = []
    const v = attr(el, name)?.slice(0, 4000)
    if (!v) return out
    const root = rootOf(el)
    const re = /\S+/g
    for (let m, i = 0; i < 20 && (m = re.exec(v)) && spend(); i++) {
      const x = root.getElementById ? root.getElementById(m[0]) : document.getElementById(m[0])
      if (x) out.push(x)
    }
    return out
  }
  // <label for=id> elements by root (the document or a shadow root) and id, found once per
  // snapshot. Firefox's own el.labels searches the whole document for each control.
  let labelIndex = null
  let base = null // the document's base URL for this snapshot, or null if absurdly long
  let here = null // the tab's own address for this snapshot: { site, page }
  function labelsFor(root, id) {
    labelIndex ??= new Map()
    let byId = labelIndex.get(root)
    if (!byId) {
      labelIndex.set(root, (byId = new Map()))
      for (const label of root.querySelectorAll('label[for]')) {
        if (!spend()) break
        const name = attr(label, 'for')
        if (name.length > 256) continue
        const list = byId.get(name)
        if (!list) byId.set(name, [label])
        else if (list.length < 10) list.push(label)
      }
    }
    return byId.get(id) ?? []
  }
  // A control's labels: an enclosing <label> and up to 10 <label for> of its id.
  function labelsOf(el) {
    const around = closest(el, 'label')
    const out = around && !has(around, 'for') ? [around] : []
    const id = attr(el, 'id')
    if (id && id.length <= 256) for (const l of labelsFor(rootOf(el), id)) if (!out.includes(l)) out.push(l)
    return out
  }
  // Name order: aria-labelledby, aria-label, native labels, the native
  // alternative (alt, button value, legend, caption, summary), visible
  // content for roles named by it, title, placeholder.
  function accName(el, role, plain = false) {
    if (!plain) {
      const said = byIdRefs(el, 'aria-labelledby')
        .map((x) => collapse(attr(x, 'aria-label')) || textContentOf(x))
        .join(' ')
      const s = collapse(said) || collapse(attr(el, 'aria-label'))
      if (s) return s
    }
    const tag = tagOf(el)
    if (
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      tag === 'meter' ||
      tag === 'progress' ||
      tag === 'button'
    ) {
      const s = collapse(
        labelsOf(el)
          .map((l) => textContentOf(l, 400, el))
          .join(' '),
      )
      if (s && !(tag === 'input' && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')))
        return s
    }
    if (tag === 'input') {
      if (el.type === 'submit' || el.type === 'button' || el.type === 'reset')
        return collapse(el.value || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : ''))
      if (el.type === 'image') return collapse(attr(el, 'alt') || 'Submit')
    }
    if (tag === 'img' || tag === 'area') {
      const a = collapse(attr(el, 'alt'))
      if (a) return a
    }
    if (tag === 'fieldset') {
      const lg = firstChildNamed(el, 'legend')
      if (lg) return textContentOf(lg)
    }
    if (tag === 'table') {
      const cap = firstChildNamed(el, 'caption')
      if (cap) return textContentOf(cap)
    }
    if (tag === 'details') {
      const sm = firstChildNamed(el, 'summary')
      if (sm) return textContentOf(sm)
    }
    if (tag === 'iframe' || tag === 'frame') {
      const t = collapse(attr(el, 'title'))
      if (t) return t
    }
    if (NAME_FROM_CONTENT.has(role)) {
      const s = textContentOf(el)
      if (s) return s
    }
    return plain ? '' : collapse(attr(el, 'title')) || collapse(attr(el, 'placeholder'))
  }
  // The focused element, through at most 50 nested shadow roots.
  function deepActive() {
    let a = document.activeElement
    for (let i = 0; a && shadowOf(a)?.activeElement; i++) {
      if (i >= 50) return ((cut = true), null)
      a = shadowOf(a).activeElement
    }
    return a
  }
  // By ARIA, or natively, a <fieldset> or <optgroup> around it included.
  const isDisabled = (el, plain = false) =>
    matches(el, ':disabled') || (!plain && attr(el, 'aria-disabled') === 'true')
  function statesOf(el, role, active, plain) {
    const s = []
    if (el === active) s.push('focused')
    const tag = tagOf(el)
    const said = (name) => (plain ? null : attr(el, name))
    const is = (name) => said(name) === 'true'
    const ac = said('aria-checked')
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      if (el.indeterminate) s.push('checked=mixed')
      else if (el.checked) s.push('checked')
    } else if (ac === 'true') s.push('checked')
    else if (ac === 'mixed') s.push('checked=mixed')
    const ap = said('aria-pressed')
    if (ap === 'true') s.push('pressed')
    else if (ap === 'mixed') s.push('pressed=mixed')
    if (isDisabled(el, plain)) s.push('disabled')
    const field = tag === 'input' || tag === 'textarea' || tag === 'select'
    if ((field && el.readOnly) || is('aria-readonly')) s.push('readonly')
    if (
      is('aria-expanded') ||
      (tag === 'details' && el.open) ||
      (tag === 'summary' && el.parentElement?.localName === 'details' && el.parentElement.open)
    )
      s.push('expanded')
    if ((tag === 'option' && el.selected) || is('aria-selected')) s.push('selected')
    if ((field && el.required) || is('aria-required')) s.push('required')
    if (role === 'heading')
      s.push(`level=${attr(el, 'aria-level')?.slice(0, 32) || (/^h[1-6]$/.test(tag) ? tag[1] : 2)}`)
    return s
  }
  // A control's value; a password's is never shown.
  const RANGE_ROLES = new Set(['slider', 'spinbutton', 'progressbar', 'meter', 'scrollbar'])
  function valueOf(el, role, most) {
    const tag = spaceOf(el) === HTML ? tagOf(el) : null
    if (tag === 'input') {
      if (el.type === 'password') return el.value ? '••••' : ''
      // The chosen files' names (at most 5).
      if (el.type === 'file')
        return (
          [...(el.files ?? [])]
            .slice(0, 5)
            .map((f) => f.name)
            .join(', ') + (el.files?.length > 5 ? ', …' : '')
        )
      if (/^(checkbox|radio|button|submit|reset|image)$/.test(el.type)) return ''
      return el.value.slice(0, most)
    }
    if (tag === 'progress') return el.position >= 0 ? `${Math.round(el.position * 100)}%` : ''
    if (tag === 'meter') return String(el.value)
    if (RANGE_ROLES.has(role))
      return (attr(el, 'aria-valuetext') || attr(el, 'aria-valuenow') || '').slice(0, most)
    if (tag === 'textarea') return el.value.slice(0, most)
    if (tag === 'select') {
      // Its options (and those in optgroups), walked with a budget: the
      // browser's selectedOptions would search all of them for each one.
      const out = []
      let n = 0
      let more = false
      const take = (o) => {
        if (!matches(o, ':checked')) return
        if (out.length === 5) return void (more = true)
        out.push(clip(collapse(attr(o, 'label') || textContentOf(o, 200)), 80))
      }
      const named = (c) => (typeOf(c) === 1 ? tagOf(c) : null)
      scan: for (let c = firstOf(el); c; c = nextOf(c)) {
        if (++n > 2000 || !spend()) {
          cut = true
          break
        }
        if (named(c) === 'option') take(c)
        else if (named(c) === 'optgroup') {
          for (let o = firstOf(c); o; o = nextOf(o)) {
            if (++n > 2000 || !spend()) {
              cut = true
              break scan
            }
            if (named(o) === 'option') take(o)
          }
        }
        if (more) break
      }
      return out.join(', ') + (more ? ', …' : '')
    }
    return ''
  }
  const isEditable = (el) => spaceOf(el) === HTML && editing(el)
  // An address without its user name or password. The base is checked once per
  // snapshot; a huge one resolves nothing relative.
  function plainUrl(raw, from = base) {
    const u = from === null ? new URL(raw) : new URL(raw, from)
    u.username = ''
    u.password = ''
    return u
  }
  function placeOf(address) {
    try {
      const { origin, href } = plainUrl(address, null)
      // A blob: page has its site's origin, but /path leads nowhere from there.
      return { site: href.startsWith(origin + '/') ? origin + '/' : null, page: href.split('#')[0] }
    } catch {
      return { site: null, page: null }
    }
  }
  function fullAddress(el, raw) {
    // Firefox has an HTML link's already.
    if (base !== null && tagOf(el) === 'a' && spaceOf(el) === HTML) {
      const href = schemeOf(el) === ':' ? '' : addressOf(el) // ':' if it isn't an address
      if (!href.includes('@')) return href
    }
    return plainUrl(raw).href
  }
  // A link's address, from where it leaves the tab's own: #part on its page, /path on
  // its site (but not //path, which reads as another site's).
  function linkUrl(el) {
    const raw = attr(el, 'href') ?? ''
    if (raw.length > 2048) return '(a very long address)'
    try {
      const href = fullAddress(el, raw)
      const [page] = href.split('#')
      const { site } = here
      const same = page === here.page && href !== page
      const near = site && href.startsWith(site) && href[site.length] !== '/'
      return clip(same ? href.slice(page.length) : near ? href.slice(site.length - 1) : href, 150)
    } catch {
      return ''
    }
  }
  // The browser's frame id for a frame owner element, or {error}. -1 means
  // the browser has no frame for it (an <object> showing an image, say).
  function frameIdOf(el) {
    try {
      return browser.runtime.getFrameId(el)
    } catch (e) {
      return { error: String(e?.message || e).slice(0, 200) }
    }
  }

  // The outline of this document, or of the subtree under root. Returns
  // { records, truncated, stats }. records is a list as JSON, since Firefox takes much
  // longer to hand over thousands of objects than one text. Each is a line: {id, d, role,
  // name, value, states, url, limit, frame} or {d, text}. reg maps elements to the
  // receiver's private ids. Bounded by nodes, depth, CPU time and size;
  // whatever bound stopped it is in truncated. fewRefs: all of it but frames in
  // controls, but only what an interactive outline lists has an id, and its
  // records are as there. Of use only in full, so it ends at the first thing
  // left out: what comes later must not take the ids of that. whole: with those
  // frames, and with texts and values however long. tabUrl: the address of the
  // tab, which links are shown from. urls: false leaves theirs out.
  function snapshot(
    reg,
    {
      root = null,
      interactive = false,
      fewRefs = false,
      whole = false,
      tabUrl = null,
      urls = true,
      maxNodes = 20_000,
      maxDepth = 100,
      cpuMs = 200,
      maxBytes = 1 << 20,
      maxWork = 200_000,
    } = {},
  ) {
    const t0 = performance.now()
    work = maxWork
    until = t0 + cpuMs
    cut = false
    labelIndex = null
    slots = new Map()
    base = document.baseURI
    if (typeof base !== 'string' || base.length > 4096) base = null
    here = placeOf(tabUrl)
    const [mostText, mostValue] = whole ? [Infinity, Infinity] : [200, 80] // characters shown
    const records = []
    const asInteractive = interactive || fewRefs
    const active = deepActive()
    let visited = 0
    let bytes = 0
    let truncated = null
    const { documentElement: html, body } = document
    // interactive: the row (role row, or a table row) each control is in,
    // numbered per snapshot, so the background can put a row on one line.
    let rows = 0
    // The nodes still to come, the next one last, and where each is.
    const stack = [root ?? html]
    const places = [{ d: root ? 0 : 1, parentName: '', unseen: false, inRow: 0, inControl: false }]
    // Count the encoded records, including states, limit notices and multibyte text:
    // exactly, but only once they might be too much (a UTF-16 unit takes 3 bytes at most).
    const encoder = new TextEncoder()
    let counted = 0
    let atMost = 0
    const add = (rec) => {
      const json = JSON.stringify(rec)
      records.push(json)
      atMost += 3 * json.length + 1
      if (bytes + atMost <= maxBytes) return
      while (counted < records.length) bytes += encoder.encode(records[counted++]).length + 1
      atMost = 0
      if (bytes <= maxBytes) return
      truncated = `stopped at ${Math.round(maxBytes / (1 << 20))} MiB of outline`
      records.pop()
    }
    if (!root) add({ role: 'RootWebArea', name: clip(collapse(document.title)), d: 0, id: null })
    while (stack.length && bytes <= maxBytes) {
      if (fewRefs && (truncated || cut || work < 0)) break
      if (++visited > maxNodes) {
        truncated = `stopped at ${maxNodes} nodes`
        break
      }
      if ((visited & 255) === 0 && performance.now() > until) {
        truncated = `stopped after ${cpuMs} ms`
        break
      }
      const n = stack.pop()
      const { d, parentName, unseen, inRow, inControl } = places.pop()
      if (d > maxDepth) {
        truncated ||= `deeper than ${maxDepth} levels not shown`
        continue
      }
      const type = typeOf(n)
      if (type === 3) {
        if (unseen || interactive) continue
        const txt = collapse(dataOf(n), 5 * mostText)
        if (txt && txt !== parentName) add({ d, text: clip(txt, mostText) })
        continue
      }
      if (type !== 1) continue
      const el = n
      const tag = tagOf(el)
      if (isSkipped(el, tag)) continue
      const top = el === html || el === body
      const plain = !matches(el, TELLING)
      const hidden = isHidden(el, plain)
      if (hidden === true) continue // "visibility": what is in it may be visible again
      const role = top ? 'generic' : FRAMES.has(tag) ? 'Iframe' : roleOf(el, plain)
      if (role === null) continue
      const isFrame = role === 'Iframe'
      if (isFrame && fewRefs && inControl && !whole) continue
      // An editor, not what is in it. Of a page that can be edited as a whole, the body.
      const editable =
        el === body
          ? isEditable(el)
          : !plain && el !== html && isEditable(el) && !el.parentElement?.isContentEditable
      const generic = TRANSPARENT.has(role)
      const control = INTERACTIVE.has(role) || role === 'heading'
      // Can be acted on whatever its role, like a table row to click or a day in a calendar.
      const acts =
        editable ||
        (!top &&
          (NATIVE.has(tag) ||
            isPicture(el, tag) ||
            (tag === 'a' && has(el, 'href')) ||
            (!plain &&
              (has(el, 'onclick') ||
                (has(el, 'tabindex') && el.tabIndex >= 0 && !isDisabled(el)) ||
                (GRID_PARTS.has(role) && Number.isInteger(parseInt(attr(el, 'tabindex'))))))))
      let childD = d
      let pname = parentName
      let closed = inControl
      if (!hidden && (acts || (interactive ? control : !generic))) {
        let name = accName(el, role, plain)
        // Listed for what it does rather than for its role: its text says what
        // it is, unless that text is its value.
        const field = tag === 'select' || tag === 'textarea' || isPicture(el, tag)
        if (!name && acts && !control && (asInteractive || generic) && !field) name = textContentOf(el, 80)
        const few = fewRefs && !isFrame && (inControl || !(acts || control))
        const id = few ? undefined : reg.localIdOf(el)
        const rec = {
          id,
          d,
          role: role === 'img' ? 'image' : role,
          name: clip(name),
        }
        if (asInteractive && inRow && !isFrame && role !== 'row')
          Object.assign(rec, { row: inRow, control: control || generic })
        if (id === null)
          rec.limit =
            'no ref: this snapshot shows more than 10,000 elements with refs (snapshot one part with ref=, or use interactive: true)'
        const v = collapse(valueOf(el, role, 5 * mostText), 5 * mostText)
        if (v && v !== rec.name) rec.value = clip(v, mostValue)
        if (urls && role === 'link' && has(el, 'href')) rec.url = linkUrl(el)
        const st = statesOf(el, role, active, plain)
        if (st.length) rec.states = st
        if (editable) rec.states = [...(rec.states ?? []), 'editable']
        if (isFrame) ((rec.frame = frameIdOf(el)), (rec.tag = tag))
        add(rec)
        childD = d + 1
        pname = rec.name
        if (isFrame) continue // the frame's document is checked and read separately
        // (A custom listbox, combobox or tree item holds the options or
        // items to act on next, so those are walked into; a native select's
        // options aren't, as its value says what is chosen.)
        if (INTERACTIVE.has(role) && !(HOLDS_CHOICES.has(role) && tag !== 'select')) {
          if (interactive) continue
          closed = true
        }
      }
      if (isFrame) continue
      // Children, never more than the node budget has room for (a page can
      // give one element any number of children).
      const kids = []
      if (tag === 'details' && !el.open) {
        // A closed <details> shows only its first <summary>.
        const sm = firstChildNamed(el, 'summary')
        if (sm) kids.push(sm)
      } else if (!isClosed(el, tag)) {
        const room = Math.max(0, maxNodes - visited - stack.length)
        eachChild(el, (k) => {
          if (!spend()) return false
          if (kids.length >= room) {
            truncated ||= `stopped at ${maxNodes} nodes`
            return false
          }
          if (tag !== 'select' || typeOf(k) === 1) kids.push(k)
        })
      }
      const place = {
        d: childD,
        parentName: pname,
        unseen: hidden,
        inRow: asInteractive && role === 'row' ? ++rows : inRow,
        inControl: closed,
      }
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i])
        places.push(place)
      }
    }
    if (work < 0)
      truncated ||= `names and values stopped at their ${performance.now() > until ? 'time' : 'work'} budget`
    else if (cut) truncated ||= "some names or closed sections weren't searched to the end"
    work = until = Infinity
    cut = false
    labelIndex = slots = null
    return {
      records: `[${records.join()}]`,
      truncated,
      stats: { visited, ms: Math.round(performance.now() - t0) },
    }
  }

  // What a screenshot needs to know about the visible area and the whole
  // document, in CSS pixels.
  function viewport() {
    const vv = visualViewport
    const de = document.documentElement
    const body = document.body
    return {
      width: vv.width,
      height: vv.height,
      pageLeft: vv.pageLeft,
      pageTop: vv.pageTop,
      pageWidth: Math.max(de?.scrollWidth ?? 0, body?.scrollWidth ?? 0, vv.width),
      pageHeight: Math.max(de?.scrollHeight ?? 0, body?.scrollHeight ?? 0, vv.height),
    }
  }
  // An element's parent as the page renders it: its slot, its parent, or
  // its shadow root's host.
  const parentOf = (el) => slotOf(el) ?? el.parentElement ?? el.getRootNode()?.host ?? null
  // Whether something around an element hides it now, by the outline's
  // rules (its own hidden state is the walker's to judge).
  function hiddenNow(el) {
    for (let c = el, a = parentOf(el), i = 0; a && i < 5000; c = a, a = parentOf(a), i++) {
      if (isHidden(a) === true || isClosed(a)) return true
      if (a.localName === 'details' && !a.open && c !== firstChildNamed(a, 'summary')) return true
    }
    return false
  }
  // Whether an ancestor holds fixed and absolute boxes as their containing
  // block would: a transform and the like.
  const holds = (cs) =>
    cs.transform !== 'none' ||
    cs.perspective !== 'none' ||
    cs.filter !== 'none' ||
    /paint|layout|strict|content/.test(cs.contain)
  // The part of its document an element's clipping ancestors let it show:
  // the padding box, as drawn, of each ancestor whose overflow isn't visible
  // (on that axis), unless the element escapes it. A fixed box escapes every
  // ancestor but one that holds it; an absolute one, those up to its
  // containing block (a positioned ancestor, or one that holds it).
  function clipOf(el) {
    const v = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity }
    let escape = getComputedStyle(el).position
    for (
      let a = parentOf(el), i = 0;
      a && a !== document.body && a !== document.documentElement && i < 5000;
      a = parentOf(a), i++
    ) {
      const cs = getComputedStyle(a)
      if (escape === 'fixed' && !holds(cs)) continue
      if (escape === 'absolute' && cs.position === 'static' && !holds(cs)) continue
      if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
        const ar = a.getBoundingClientRect()
        const sx = a.offsetWidth ? ar.width / a.offsetWidth : 1
        const sy = a.offsetHeight ? ar.height / a.offsetHeight : 1
        const left = ar.left + a.clientLeft * sx
        const top = ar.top + a.clientTop * sy
        if (cs.overflowX !== 'visible')
          ((v.left = Math.max(v.left, left)), (v.right = Math.min(v.right, left + a.clientWidth * sx)))
        if (cs.overflowY !== 'visible')
          ((v.top = Math.max(v.top, top)), (v.bottom = Math.min(v.bottom, top + a.clientHeight * sy)))
      }
      escape = cs.position === 'absolute' || cs.position === 'fixed' ? cs.position : 'static'
    }
    return v
  }
  // An element's border box in CSS pixels, from the top left of its
  // document's visible area, and how far that document is scrolled. With
  // content: true, the box inside the borders and padding, where a frame
  // element draws its page, and how large a pixel of that page is there.
  // Also what its clipping ancestors let through: the part of the element
  // (visible), or of its document (clip). ratio: the screen's pixels to one
  // of the document, or of the page in the frame as that has it (inner).
  function rectOf(el, content = false, inner = undefined) {
    const r = el.getBoundingClientRect()
    const out = {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      scrollX: visualViewport.pageLeft,
      scrollY: visualViewport.pageTop,
      ratio: devicePixelRatio,
    }
    const clip = clipOf(el)
    if (content) {
      // By the style, as offsetWidth and the like leave out fractions of a pixel. CSS zoom
      // goes for the page in the frame too, rounded as its ratio is.
      const cs = getComputedStyle(el)
      const px = (name) => parseFloat(cs[name]) || 0
      const zoom = el.currentCSSZoom ?? 1
      const own = inner ? inner / devicePixelRatio / zoom : 1
      const along = (start, size, from, to, scale) => {
        const before = px(`border${from}Width`) + px(`padding${from}`)
        const after = px(`border${to}Width`) + px(`padding${to}`)
        const all = px(size) + (cs.boxSizing === 'border-box' ? 0 : before + after)
        const drawn = r[size] / all || 1
        out[start] += before * drawn
        out[size] = (all - before - after) * drawn
        out[scale] = drawn * own
      }
      along('left', 'width', 'Left', 'Right', 'scaleX')
      along('top', 'height', 'Top', 'Bottom', 'scaleY')
      return { ...out, clip }
    }
    const left = Math.max(r.left, clip.left)
    const top = Math.max(r.top, clip.top)
    out.visible = {
      left,
      top,
      width: Math.max(0, Math.min(r.right, clip.right) - left),
      height: Math.max(0, Math.min(r.bottom, clip.bottom) - top),
    }
    return out
  }

  function budgeted(fn) {
    work = 50_000
    cut = false
    slots = new Map()
    try {
      return fn()
    } finally {
      work = Infinity
      slots = null
    }
  }

  Object.defineProperty(globalThis, '__agentBridgeOutline', {
    value: Object.freeze({
      snapshot,
      hiddenNow,
      INTERACTIVE,
      viewport,
      rectOf,
      budgeted,
      spend,
      isSkipped,
      isIn,
      parentOf,
      shadowOf,
      shadowRootsIn,
      isHidden,
      isDisabled,
      deepActive,
      frameIdOf,
      textContentOf,
      collapse,
      clip,
    }),
  })
})()
