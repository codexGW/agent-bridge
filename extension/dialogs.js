import { ERRORS } from './protocol.js'

const offline = () => ({ unavailable: 'desktop dialog inspection is not connected yet' })
const POLL_MS = 500

// A probe reports { dialogs, sure } for this tab, or { unavailable: reason }.
// Only a definite match can stop a read. Carry uncertainty into its result.
export function createDialogs({ probe = offline } = {}) {
  async function inspect(tabId, leaving = false) {
    let found
    try {
      found = await probe(tabId)
    } catch (error) {
      found = { unavailable: String(error?.message ?? error) }
    }
    if (found?.sure) {
      const dialog = found.dialogs?.[0] ?? found.dialog ?? found.sure
      const action = leaving ? 'while leaving the page' : 'on the page'
      throw Object.assign(Error(`A dialog is open ${action} in tab ${tabId}: ${JSON.stringify(dialog)}`), {
        code: ERRORS.DIALOG_OPEN,
        dialog,
        found,
        leaving,
      })
    }
    return found ?? { unavailable: 'dialog inspection returned no result' }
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

  return { beforeRead, whileWaiting }
}

export const dialogs = createDialogs()
