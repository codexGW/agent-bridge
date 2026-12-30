// Runs in every page before its own scripts. A page's mutation observers are told of a
// change in the order they were made, so the one made here is told first. It watches
// nothing until watch.js has it do so.
;(() => {
  'use strict'
  if (globalThis.__agentBridgeFirst) return
  const { documentElement: root } = document
  // root: it may be another by the time that something is watched.
  const first = { told: null, root: root && new WeakRef(root) }
  first.mo = new MutationObserver((list) => first.told(list))
  Object.defineProperty(globalThis, '__agentBridgeFirst', { value: first })
})()
