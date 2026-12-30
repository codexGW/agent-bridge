// Does what content blockers do. Once the page is there and the background has answered,
// it looks through what is new a moment after each change, in the page's next frame, or
// after 20 seconds if none comes.
let timer = null
let frame

function look() {
  clearTimeout(timer)
  cancelAnimationFrame(frame)
  timer = null
}
function soon() {
  timer ??= setTimeout(() => {
    timer = setTimeout(look, 20_000)
    frame = requestAnimationFrame(look)
  }, 1)
}
addEventListener('DOMContentLoaded', async () => {
  await browser.runtime.sendMessage('ready')
  new MutationObserver(soon).observe(document, { subtree: true, childList: true })
})
