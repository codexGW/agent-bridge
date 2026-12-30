import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDownloads } from '../../extension/downloads.js'

test('the newest downloads are remembered, and changes of others do no harm', async () => {
  const [created, changed] = [[], []]
  const downloads = createDownloads({
    downloads: {
      onCreated: { addListener: (fn) => created.push(fn) },
      onChanged: { addListener: (fn) => changed.push(fn) },
    },
  })
  const start = Date.now()
  assert.deepEqual(downloads.since(0), [])
  assert.deepEqual(await downloads.named([]), {})
  for (let id = 1; id <= 1005; id++) created[0]({ id, state: 'in_progress' })
  const ids = downloads.since(start).map(({ id }) => id)
  assert.deepEqual([ids.length, ids[0], ids.at(-1)], [1000, 6, 1005])
  assert.deepEqual(downloads.since(Date.now() + 1), [])
  const next = downloads.next()
  changed[0]({ id: 1, state: { current: 'complete' } }) // begun before those, or before the add-on
  await next
  assert.ok(downloads.since(0).every(({ over }) => !over))
  changed[0]({ id: 6, state: { current: 'complete' } })
  changed[0]({ id: 7, exists: { current: false } })
  const over = downloads.since(0).filter(({ over }) => over)
  assert.deepEqual(
    over.map(({ id }) => id),
    [6],
  )
})
