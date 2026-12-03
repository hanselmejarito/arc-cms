import React from 'react'
import { fmt } from './data'

// Group each batch once; order groups and their entries by earliest expiry.
export function batchOptionGroups(lines) {
  const ordered = [...(lines || [])].sort((a,b) => a.expiry.localeCompare(b.expiry) || String(a.id).localeCompare(String(b.id)))
  const byBatch = new Map()
  for (const line of ordered) {
    const key = String(line.batch || '').trim().toLocaleLowerCase()
    if (!byBatch.has(key)) byBatch.set(key, { key, batch: line.batch, total: 0, lines: [] })
    const group = byBatch.get(key)
    group.total += Number(line.stock || 0)
    group.lines.push(line)
  }
  return [...byBatch.values()].map(group => ({ ...group, label: 'Batch ' + group.batch + ' · available total: ' + group.total + ' vials' }))
}

export default function StockBatchField({ lines, value, onChange, required = false }) {
  const groups = batchOptionGroups(lines)
  return <label className="field"><span>Batch and expiry{required&&<b> *</b>}</span>
    <select value={value || ''} onChange={onChange} required={required}>
      <option value="">{groups.length ? 'Select a batch and expiry' : 'No available stock'}</option>
      {groups.map((group,index) => <optgroup key={group.key + ':' + index} label={group.label}>
        {group.lines.map(line => <option key={line.id} value={line.id}>{line.batch} · exp {fmt(line.expiry)} · {line.stock} on hand</option>)}
      </optgroup>)}
    </select>
    <small>Batches are ordered by their earliest available expiry. Confirm the expiry on the vial.</small>
  </label>
}
