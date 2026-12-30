// Does in a page what uBlock Origin 1.78 does as that changes, once the page is there and the
// background has answered. Two observers have it looked through with the page's next frame,
// or after 20 seconds if none comes: one at new elements, and at classes and ids that it
// hasn't met, and the other a moment after anything comes or goes.
class Look {
  now() {
    this.frame ??= requestAnimationFrame(() => this.over())
    this.timer ??= setTimeout(() => this.over(), 20_000)
  }
  soon() {
    if (this.frame === undefined) this.timer ??= setTimeout(() => ((this.timer = undefined), this.now()), 1)
  }
  over() {
    clearTimeout(this.timer)
    cancelAnimationFrame(this.frame)
    this.timer = this.frame = undefined
  }
}

const skipped = ['br', 'head', 'link', 'meta', 'script', 'style']
const met = new Set()
const isNew = (name) => !met.has(name) && met.add(name)
const names = (el, kind) => (el.getAttribute(kind) ?? '').split(' ').filter(Boolean)
const meets = (el, kind) => names(el, kind).filter((name) => isNew(`${kind} ${name}`)).length
addEventListener('DOMContentLoaded', async () => {
  await browser.runtime.sendMessage('ready')
  for (const el of document.querySelectorAll('[class], [id]')) (meets(el, 'class'), meets(el, 'id'))
  const [read, look] = [new Look(), new Look()]
  const reads = (n) => n.nodeType === 1 && n.parentElement && !skipped.includes(n.localName)
  const has = ({ target, attributeName: kind, addedNodes }) =>
    kind ? meets(target, kind) : [...addedNodes].some(reads)
  new MutationObserver((list) => list.filter(has).length && read.now()).observe(document, {
    ...{ subtree: true, childList: true, attributeFilter: ['class', 'id'] },
  })
  new MutationObserver(() => look.soon()).observe(document, { subtree: true, childList: true })
})
