// Does in a page what uBlock Origin 1.78 does as that changes, once the page is there and the
// background has answered. Two observers have it looked through with the page's next frame,
// or after 20 seconds if none comes: one at new elements, classes and ids, and the other a
// moment after elements come or go.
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

const known = new Set()
const isNew = (name) => name && !known.has(name) && known.add(name)
addEventListener('DOMContentLoaded', async () => {
  await browser.runtime.sendMessage('ready')
  const [read, look] = [new Look(), new Look()]
  const has = ({ type, target, attributeName, addedNodes }) =>
    type === 'attributes'
      ? isNew(target.getAttribute(attributeName))
      : [...addedNodes].some((n) => n.localName)
  new MutationObserver((list) => list.filter(has).length && read.now()).observe(document, {
    ...{ subtree: true, childList: true, attributeFilter: ['class', 'id'] },
  })
  new MutationObserver(() => look.soon()).observe(document, { subtree: true, childList: true })
})
