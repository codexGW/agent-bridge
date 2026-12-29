// Downloads as they begin and end. Firefox tells of every one, but not which tab began it.
const KEPT = 1000 // the newest ones that are remembered
const MAX_URL = 200 // of an address: a data: one holds the whole file

export function createDownloads(browser) {
  const known = new Map() // by id: when each began, and whether it is over
  let next = Promise.withResolvers() // resolved as one begins or changes

  function tell() {
    next.resolve()
    next = Promise.withResolvers()
  }
  browser.downloads.onCreated.addListener(({ id, state }) => {
    known.set(id, { id, at: Date.now(), over: state !== 'in_progress' })
    if (known.size > KEPT) known.delete(known.keys().next().value)
    tell()
  })
  browser.downloads.onChanged.addListener(({ id, state }) => {
    const download = known.get(id)
    if (download && state) download.over = state.current !== 'in_progress'
    tell()
  })

  // One as Firefox has it now.
  async function describe({ id }) {
    const [d] = await browser.downloads.search({ id })
    if (!d) return { id, state: "gone from the browser's list" }
    const { filename: file, state, error, totalBytes: total, url } = d
    return {
      id,
      file,
      state,
      bytes: state === 'complete' ? d.fileSize : d.bytesReceived,
      ...(state !== 'complete' && total > 0 && { total }),
      ...(error && { error }),
      url: url.length > MAX_URL ? `${url.slice(0, MAX_URL)}…` : url,
    }
  }
  return {
    // Those that began then or later.
    since: (time) => [...known.values()].filter(({ at }) => at >= time),
    // Resolves as the next one begins, or as one changes.
    next: () => next.promise,
    // {} if there are none, for a result that names them only then.
    named: async (list) => (list.length ? { downloads: await Promise.all(list.map(describe)) } : {}),
  }
}
