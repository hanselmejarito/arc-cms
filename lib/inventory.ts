import type { InventoryLine, PrismaClient } from '@prisma/client'
import { clinicDate } from './clinical.js'
import { catchUpBranch } from './shiftClose.js'

export const ITEM_MASTER = [
  { item: 'ChiroRab', type: 'Anti-rabies vaccine · PCEC', unit: 'vials', usesPerVial: 10, threshold: 30 },
  { item: 'VaxiRab N', type: 'Anti-rabies vaccine · PCEC', unit: 'vials', usesPerVial: 10, threshold: 30 },
  { item: 'Bioshoot', type: 'Anti-rabies vaccine', unit: 'vials', usesPerVial: 5, threshold: 30 },
  { item: 'Speeda', type: 'Anti-rabies vaccine · PVRV', unit: 'vials', usesPerVial: 5, threshold: 30 },
  { item: 'Abhayrab', type: 'Anti-rabies vaccine · PVRV', unit: 'vials', usesPerVial: 5, threshold: 30 },
  { item: 'ERIG (serum)', type: 'Rabies immunoglobulin (ERIG)', unit: 'vials', usesPerVial: 0, threshold: 5 },
  { item: 'Tetanus Toxoid', type: 'Tetanus vaccine', unit: 'vials', usesPerVial: 0, threshold: 20 },
  { item: 'Flu', type: 'Flu vaccine', unit: 'vials', usesPerVial: 0, threshold: 4 },
  { item: 'Pneumococcal', type: 'Pneumococcal vaccine', unit: 'vials', usesPerVial: 0, threshold: 3 },
  { item: 'Hepatitis B', type: 'Hepatitis B vaccine', unit: 'vials', usesPerVial: 0, threshold: 0 }
] as const

export const ITEM_NAMES = ITEM_MASTER.map(m => m.item)
export const ADJUST_REASONS = ['Damaged', 'Expired', 'Missing', 'Correction', 'Transfer to other branch', 'Other'] as const
export const OPEN_VIAL_DISCARD = 'Stock Out · discarded open vial'

export async function protectDiscardedVials(tx: Tx, lineId: string, doseCreatedAt: Date) {
  await tx.$queryRaw`SELECT id FROM "InventoryLine" WHERE id = ${lineId} FOR UPDATE`
  const discard = await tx.movement.findFirst({
    where: { stockLineId: lineId, type: OPEN_VIAL_DISCARD, ref: { gte: doseCreatedAt.toISOString() } },
    select: { id: true }
  })
  if (discard) throw new Error('This batch has a vial discard after the original treatment. Ask Admin to reconcile stock before changing the number of sites.')
}
export const DOSE_USES: [string, number][] = [
  ['0.1 mL × 2 sites ID', 2],
  ['0.1 mL × 4 sites ID', 4],
  ['1 vial IM', 5],
  ['0.1 mL × 1 site ID', 1]
]

type Tx = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>

export function itemMeta(item: string) {
  return ITEM_MASTER.find(m => m.item === item)
}

export function doseUses(dose: string, vaccine: string) {
  if (dose.includes('IM')) return vaccine === 'PCEC' ? 10 : 5
  return (DOSE_USES.find(d => d[0] === dose) || ['', 1])[1]
}

export function consumeLine(line: InventoryLine | null, uses = 1): { error: string } | { line: InventoryLine; vials: number; rest: number; uses: number } {
  if (!line) return { error: 'No usable stock' }
  if (line.expiry < clinicDate() || line.stock <= 0) return { error: 'No usable ' + line.item + ' stock at ' + line.branch }
  const capacity = line.usesPerVial || 0
  const total = capacity ? (line.uses || 0) + uses : 1
  const vials = capacity ? Math.floor(total / capacity) : 1
  const rest = capacity ? total % capacity : 0
  if (vials > line.stock || (capacity > 0 && total > line.stock * capacity)) return { error: 'Insufficient ' + line.item + ' stock at ' + line.branch }
  return { line, vials, rest, uses }
}

export async function fifoLine(tx: Tx, item: string, branch: string, batch?: string, stockLineId?: string) {
  const rows = await tx.inventoryLine.findMany({
    where: { item, branch, stock: { gt: 0 }, expiry: { gte: clinicDate() }, ...(batch ? { batch } : {}), ...(stockLineId ? { id: stockLineId } : {}) }
  })
  if (batch && !stockLineId && rows.length > 1) return null
  return rows.sort((a, b) => a.expiry.localeCompare(b.expiry) || a.id.localeCompare(b.id))[0] || null
}

export async function applyConsume(tx: Tx, item: string, branch: string, uses = 1, batch?: string, stockLineId?: string) {
  await catchUpBranch(tx, branch)
  for (let attempt = 0; attempt < 2; attempt++) {
    const line = await fifoLine(tx, item, branch, batch, stockLineId)
    if (!line) return { error: batch ? 'No usable ' + item + ' batch ' + batch + ' at ' + branch : 'No usable ' + item + ' stock at ' + branch } as const
    const result = consumeLine(line, uses)
    if ('error' in result) return result
    const changed = await tx.inventoryLine.updateMany({
      where: { id: line.id, stock: line.stock, uses: line.uses, used: line.used, batch: line.batch, expiry: line.expiry, branch, item, usesPerVial: line.usesPerVial },
      data: { uses: result.rest, used: line.used + result.vials, stock: line.stock - result.vials }
    })
    if (!changed.count) {
      if (attempt === 1) break
      // Re-read under a row lock. Never retry a dose insert or a completed debit.
      await tx.$queryRaw`SELECT id FROM "InventoryLine" WHERE id = ${line.id} FOR UPDATE`
      continue
    }
    const updated = await tx.inventoryLine.findUniqueOrThrow({ where: { id: line.id } })
    return { line: updated, vials: result.vials, rest: result.rest, uses }
  }
  return { error: 'Stock changed while saving. Reload and try again.' } as const
}

export async function applyRestore(tx: Tx, item: string, branch: string, batch: string, uses = 1, stockLineId?: string) {
  const matches = await tx.inventoryLine.findMany({ where: { item, branch, batch, ...(stockLineId ? { id: stockLineId } : {}) } })
  if (matches.length > 1) return { error: 'Original stock line is ambiguous. Ask Admin to review this dose before correcting it.' } as const
  const line = matches[0]
  if (!line) return { error: 'Cannot reverse stock · batch ' + batch + ' not found at ' + branch } as const
  const capacity = line.usesPerVial || 0
  if (!capacity) {
    const updated = await tx.inventoryLine.update({
      where: { id: line.id },
      data: { stock: line.stock + uses, used: Math.max(0, line.used - uses) }
    })
    return { line: updated, vials: uses, uses }
  }
  let acc = line.uses || 0
  let stock = line.stock
  let used = line.used
  let left = uses
  while (left > 0) {
    if (acc >= left) {
      acc -= left
      left = 0
    } else {
      left -= acc
      acc = 0
      stock += 1
      used = Math.max(0, used - 1)
      acc = capacity
    }
  }
  const updated = await tx.inventoryLine.update({
    where: { id: line.id },
    data: { uses: acc, stock, used }
  })
  return { line: updated, vials: updated.stock - line.stock, uses }
}
