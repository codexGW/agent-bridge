// Does in a page what Bitwarden 2026.11 does there while someone is signed in, once the page
// is there and the background has answered. It looks for new fields half a second after
// anything came, and keeps an eye on what could move or cover the list that it shows at one.
// What it asks for at a field itself isn't done here, as the bridge does wait for that.
const waiting = {}
// Asks for a timer, unless the last one asked for that hasn't come.
const rest = (what, ms, over) => {
  waiting[what] ??= setTimeout(() => ((waiting[what] = undefined), over?.()), ms)
}
const forget = (what) => (clearTimeout(waiting[what]), (waiting[what] = undefined))

addEventListener('DOMContentLoaded', async () => {
  await browser.runtime.sendMessage('ready')
  let address = location.href
  const observer = new MutationObserver((list) => {
    if (address !== location.href) return ((address = location.href), forget('scan'))
    if (list.some(({ addedNodes }) => addedNodes.length)) rest('scan', 500, scan)
    if (list.some(({ target }) => target.getRootNode() instanceof ShadowRoot))
      (forget('shadow'), rest('shadow', 300))
  })
  const tree = { subtree: true, childList: true }
  const opens = ({ newState }) => newState === 'open' && rest('opened', 100)
  function scan() {
    for (const el of document.querySelectorAll('*')) {
      if (el.matches('[popover], dialog')) el.addEventListener('toggle', opens)
      const root = el.openOrClosedShadowRoot
      if (root) observer.observe(root, { ...tree, attributes: true })
    }
  }
  observer.observe(document.documentElement, { ...tree, attributeFilter: ['id', 'name', 'type'] })
  scan()
  const where = () => `${scrollX} ${scrollY}`
  let place = where()
  const scrolls = () => {
    if (waiting.scrolled) return
    if (place !== where()) rest('moved', 250)
    place = where()
    rest('scrolled', 50)
  }
  addEventListener('scroll', scrolls, true)
  if (document.querySelector('form button')) document.addEventListener('mouseup', () => rest('sent', 150))
})
