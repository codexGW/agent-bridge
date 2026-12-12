import { ERRORS } from './protocol.js'

const offline = () => ({ unavailable: 'desktop dialog inspection is not connected yet' })
const POLL_MS = 500

// A probe reports { dialogs, sure } for this tab, or { unavailable: reason }.
// Only a definite match can stop a read. Carry uncertainty into its result.
export function createDialogs({ probe = offline } = {}) {
  async function checkDialogs(tabId) {
    let found
    try {
      found = await probe(tabId)
    } catch (error) {
      found = { unavailable: String(error?.message ?? error) }
    }
    return found ?? { unavailable: 'dialog inspection returned no result' }
  }

  async function inspect(tabId, leaving = false) {
    const found = await checkDialogs(tabId)
    if (found.sure) {
      const dialog = found.dialogs?.[0] ?? found.dialog ?? found.sure
      const action = leaving ? 'while leaving the page' : 'on the page'
      throw Object.assign(Error(`A dialog is open ${action} in tab ${tabId}: ${JSON.stringify(dialog)}`), {
        code: ERRORS.DIALOG_OPEN,
        dialog,
        found,
        leaving,
      })
    }
    return found
  }

  function warning(found) {
    if (found.unavailable) {
      return `Dialogs can't be read just now (${found.unavailable}), so one over this page wouldn't have been seen.`
    }
    if (found.dialogs?.length) return `Dialogs that may be over this tab: ${JSON.stringify(found.dialogs)}`
    return null
  }

  async function beforeRead(tabId) {
    return warning(await inspect(tabId))
  }

  // Keep the deadline independent of inspection, even when the probe stalls.
  // Poll serially so a slow desktop never accumulates outstanding requests.
  function whileWaiting(tabId, promise, { ms, late = (reason) => Error(reason), leaving = false } = {}) {
    if (!ms && probe === offline) return promise
    let timer, poll
    let over = false
    let reason = 'dialog inspection has not finished'
    const watching = new Promise((resolve, reject) => {
      async function check() {
        const found = await inspect(tabId, leaving)
        if (over) return
        reason = found.unavailable || warning(found) || 'no dialog could be matched to this tab'
        if (probe !== offline) poll = setTimeout(() => check().catch(reject), POLL_MS)
      }
      check().catch(reject)
      if (ms) timer = setTimeout(resolve, ms)
    }).then(() => {
      throw late(reason)
    })
    return Promise.race([promise, watching]).finally(() => {
      over = true
      clearTimeout(timer)
      clearTimeout(poll)
    })
  }

  // A possible dialog is enough to hold an action. If inspection itself
  // failed, keep that uncertainty even if the next check succeeds.
  async function acting(tabId, run, { where, leaving = false, before = true }) {
    const details = (d) => (leaving && d?.kind === 'confirm' ? { ...d, kind: 'beforeunload' } : d)
    const fields = (found) => {
      if (found.sure) return { dialog: details(found.dialogs?.[0] ?? found.dialog ?? found.sure) }
      if (found.dialogs?.length) return { dialogs: found.dialogs.map(details) }
      return {}
    }
    const prior = before ? await checkDialogs(tabId) : {}
    if (prior.sure || prior.dialogs?.length) {
      const done = prior.sure
        ? 'nothing: the page is waiting for a dialog, so nothing was sent to it'
        : 'nothing: a dialog may be over this tab, so nothing was sent to it'
      return { tabId, done, ...fields(prior), ...(await where(tabId)) }
    }
    let result, found
    try {
      result = await run()
    } catch (e) {
      if (e.code !== ERRORS.DIALOG_OPEN || !e.found) throw e
      found = e.found
      result = {
        tabId,
        done: e.done ?? 'A dialog interrupted the action. Its effect is unknown.',
        ...e.more,
        ...(await where(tabId)),
      }
    }
    found ??= await checkDialogs(tabId)
    const dialogCheck = found.unavailable ? warning(found) : prior.unavailable ? warning(prior) : null
    return { ...result, ...fields(found), ...(dialogCheck && { dialogCheck }) }
  }

  return { beforeRead, whileWaiting, acting }
}

export const dialogs = createDialogs()
