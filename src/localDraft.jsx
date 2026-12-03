import React from 'react'

const PREFIX = 'arc-form-draft-v1:'
const MAX_AGE = 24 * 60 * 60 * 1000

function storage() { try { return window.localStorage } catch { return null } }
function cleanExpired(store) {
  for (let i = store.length - 1; i >= 0; i--) {
    const key = store.key(i)
    if (!key?.startsWith(PREFIX)) continue
    try { const item = JSON.parse(store.getItem(key)); if (!item?.savedAt || Date.now() - item.savedAt > MAX_AGE) store.removeItem(key) }
    catch { store.removeItem(key) }
  }
}

// Local drafts are recoverable on this browser, not encrypted or sent to the server.
export function useLocalDraft(keyParts, value, baseline, active, shouldSave = true) {
  const key = active && keyParts.every(Boolean) ? PREFIX + keyParts.map(encodeURIComponent).join(':') : ''
  const [pending, setPending] = React.useState(null)
  const [status, setStatus] = React.useState('')
  const current = React.useRef({ key: '', pending: false, cleared: false })
  const valueText = JSON.stringify(value)
  const baseText = JSON.stringify(baseline)
  React.useEffect(() => {
    current.current = { key, pending: false, cleared: false }
    setPending(null); setStatus('')
    if (!key) return
    const store = storage()
    if (!store) { setStatus('Draft could not be saved on this device.'); return }
    try {
      cleanExpired(store)
      const raw = store.getItem(key)
      if (raw) { const item = JSON.parse(raw); current.current.pending = true; setPending(item) }
    } catch { setStatus('Draft could not be read on this device.') }
  }, [key])
  React.useEffect(() => {
    const state = current.current
    if (!key || state.key !== key || state.pending || !value || !baseline) return
    if (state.cleared) { if (valueText !== state.clearValue || valueText === baseText) state.cleared = false; return }
    if (!shouldSave || valueText === baseText) return
    const store = storage()
    try {
      if (!store) throw Error('unavailable')
      store.setItem(key, JSON.stringify({ savedAt: Date.now(), baseline: baseText, value }))
      setStatus('Draft saved on this device. This is not an official record.')
    } catch { setStatus('Draft could not be saved on this device. Keep this page open and save when online.') }
  }, [key, valueText, baseText, shouldSave])
  const clear = () => {
    if (key) try { storage()?.removeItem(key) } catch { setStatus('Could not remove the local draft from this device.'); return }
    current.current.cleared = true; current.current.clearValue = valueText; current.current.pending = false; setPending(null); setStatus('')
  }
  const discard = () => { clear(); current.current.cleared = false }
  const restore = () => { const item = pending; current.current.pending = false; setPending(null); setStatus('Draft restored from this device. Review before saving.'); return item?.value }
  return { pending, status, clear, discard, restore, changed: !!pending && pending.baseline !== baseText }
}

export function DraftNotice({ draft, onRestore }) {
  if (draft.pending) return <div className="notice-line" role="status"><div><strong>Unfinished draft found on this device.</strong><p className="card-note">{draft.changed ? 'The saved record has changed since this draft was made. Discard this draft and review the current record.' : 'Restore it to continue. Signatures and photos are not stored in drafts.'} Drafts expire after 24 hours and may be accessible to others using this device.</p><div className="row-actions">{!draft.changed && <button type="button" onClick={() => onRestore(draft.restore())}>Restore draft</button>}<button type="button" onClick={draft.discard}>Discard draft</button></div></div></div>
  return draft.status ? <p className="card-note" role="status">{draft.status}</p> : null
}
