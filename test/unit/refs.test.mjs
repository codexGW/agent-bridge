import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRefs } from '../../extension/refs.js'

for (const scope of ['document', 'tab']) {
  test(`forgetting a ${scope} during a block reservation cancels only its pending refs`, async () => {
    let writing, release
    const started = new Promise((resolve) => (writing = resolve))
    const gate = new Promise((resolve) => (release = resolve))
    const refs = createRefs({
      get: async (defaults) => defaults,
      set: async () => {
        writing()
        await gate
      },
    })
    const gone = { tabId: 1, frameId: 0, documentId: 'gone', receiverId: 'a', localId: 1 }
    const live = { ...gone, tabId: scope === 'tab' ? 2 : 1, documentId: 'live', receiverId: 'b' }
    const first = refs.issue(gone)
    const second = refs.issue(live)
    await started
    if (scope === 'tab') refs.forgetTab(gone.tabId)
    else refs.forgetDocument(gone.documentId)
    release()
    await assert.rejects(first, { code: 'STALE_REF' })
    assert.deepEqual(refs.resolve(await second), live)
    assert.equal(refs.size(), 1)
  })
}
