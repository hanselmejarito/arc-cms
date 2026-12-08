import type { Encounter, Payment, PrismaClient } from '@prisma/client'
import { servicingBranch } from './auth.js'
import { clinicDate, clinicTime, DAY_LABEL, NURSE_ROLE, protocolOf } from './clinical.js'
import { nextId } from './ids.js'
import { applyConsume, doseUses } from './inventory.js'
import { auditSavedSignatureUse, resolveStaffSignature } from './staffSignatures.js'
import { nursesByDuty } from './nurseDuty.js'
import { FOUR_SITE_ID, TWO_SITE_ID } from '../src/doseSide.js'

type Tx = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>

export type DoseInput = {
  day: string
  date: string
  time: string
  dose: string
  side: 'L' | 'R' | 'L/R'
  animalStatus: '' | 'Alive' | 'Lost/Stray' | 'Dead'
  vaccinator: string
  batch?: string
  stockLineId?: string
  signature?: string
  signatureMethod?: 'pen' | 'upload'
  recordedBy?: string
}

function clock() {
  return new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' })
}

export async function resolveVaccinator(tx: Tx, branch: string, name?: string, fallback?: string) {
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true') {
    const nurses=(await nursesByDuty(tx)).filter(n=>n.dutyBranch===branch)
    const pick=(n?: string)=>(n&&nurses.find(e=>e.name===n))||null
    return pick(name)||pick(fallback)||nurses[0]||null
  }
  const nurses = await tx.employee.findMany({
    where: { branch, role: NURSE_ROLE, status: 'Active' },
    orderBy: { name: 'asc' }
  })
  const pick = (n?: string) => (n && nurses.find(e => e.name === n)) || null
  return pick(name) || pick(fallback) || nurses[0] || null
}

export function day0DoseOf(enc: Pick<Encounter, 'regimen'>) {
  return enc.regimen === 'IM' ? '1 vial IM' : '0.1 mL × 2 sites ID'
}

export function autoDay0Skip(enc: Encounter, pays: Payment[]) {
  if (!enc.rer || enc.died || enc.remark === 'Transferred') return 'no-pep'
  if (enc.continuedFromEncounterId) return 'receiving'
  if (!enc.preExp && !enc.booster && (enc.category === 'I' || !enc.pepEligible)) return 'no-pep'
  return ''
}

export async function createDoseInTx(tx: Tx, enc: Encounter, input: DoseInput, by: string, prior: { encounterId: string; day: string; date: string; animalStatus?: string; dose?: string }[] = []) {
  if (input.dose === FOUR_SITE_ID && (!enc.booster || enc.preExp || enc.regimen !== 'ID' || input.day !== 'D0' || input.side !== 'L/R')) throw new Error('The 4-site ID dose requires booster Day 0 and both sides.')
  if (!enc.preExp && !['Alive', 'Lost/Stray', 'Dead'].includes(input.animalStatus)) throw new Error('Select the status of the biting animal.')
  const protocol = protocolOf({ ...enc, animalStatus: input.animalStatus }, [...prior, { encounterId: enc.id, day: input.day, date: input.date, dose: input.dose, animalStatus: input.animalStatus }])
  const k = protocol.days.findIndex(x => x[0] === input.day)
  if (k < 0) throw new Error('Day is not on this protocol')
  const next = protocol.days[k + 1]
  const anchor = input.day === 'D0' ? input.date : (prior.find(d => d.day === 'D0')?.date || enc.seriesStartDate || enc.date)
  const idPep = !enc.preExp && !enc.booster && enc.regimen !== 'IM'
  const advised = idPep && input.day === 'D7' ? 'Day 21/28 · optional' : idPep && input.day === 'D28' ? 'Optional dose recorded' : next ? (DAY_LABEL[next[0]] || next[0]) + ' · ' + addDaysUtc(anchor, next[1]) : 'Series complete'
  const servicing = servicingBranch(enc)
  const uses = doseUses(input.dose, enc.vaccine)
  const recordedAt = new Date(), lateEntry = input.date < clinicDate(recordedAt)
  const consumed = await applyConsume(tx, enc.brand, servicing, uses, input.batch || undefined, input.stockLineId || undefined)
  if ('error' in consumed) throw new Error(consumed.error)
  if (lateEntry && consumed.line.date !== clinicDate(recordedAt)) throw new Error('Inventory shift is not current. Ask Admin to review inventory before recording a late dose.')
  const created = await tx.dose.create({
    data: {
      id: enc.id + '-' + input.day,
      encounterId: enc.id,
      day: input.day,
      date: input.date,
      time: input.time,
      dose: input.dose,
      side: input.side,
      brand: enc.brand,
      batch: consumed.line.batch,
      stockLineId: consumed.line.id,
      route: input.dose.includes('IM') ? 'IM' : 'ID',
      advised,
      animalStatus: input.animalStatus,
      vaccinator: input.vaccinator,
      ...(input.signature ? { signature: input.signature, signatureMethod: input.signatureMethod, signedAt: new Date(), recordedBy: input.recordedBy } : {}),
      branch: servicing
    }
  })
  if (input.animalStatus) await tx.encounter.update({ where: { id: enc.id }, data: { animalStatus: input.animalStatus } })
  const movement = await tx.movement.create({
    data: {
      id: await nextId(tx.movement, 'MOV-', 4),
      date: lateEntry ? clinicDate(recordedAt) : input.date,
      time: lateEntry ? clinicTime(recordedAt) : input.time,
      by,
      shift: consumed.line.shift,
      item: enc.brand,
      branch: servicing,
      type: 'Stock Out · treatment',
      qty: consumed.vials,
      uses,
      batch: consumed.line.batch,
      stockLineId: consumed.line.id,
      ref: enc.registry,
      reason: lateEntry ? 'Late entry · administered ' + input.date + ' ' + input.time + ' · posted to current inventory shift; reconcile the earlier shift if needed' : 'Treatment usage'
    }
  })
  return { created, consumed, movement }
}

export async function tryAutoDay0(tx: Tx, enc: Encounter, pays: Payment[], by: string, vaccinator?: string, savedSignatureId?: string, recordedBy?: string, savedSignatureVersion?: string) {
  const skip = autoDay0Skip(enc, pays)
  if (skip) return { skipped: true as const, reason: skip }
  const existing = await tx.dose.findFirst({ where: { encounterId: enc.id, day: 'D0' } })
  if (existing) return { skipped: true as const, reason: 'exists' }
  const servicing = servicingBranch(enc)
  const nurse = await resolveVaccinator(tx, servicing, vaccinator, by)
  if (!nurse) throw new Error('No Nurse at ' + servicing + ' · add an employee first')
  if(savedSignatureId&&nurse.name!==vaccinator)throw new Error('No Nurse matching the selected vaccinator at '+servicing)
  const signature=savedSignatureId?await resolveStaffSignature(tx,savedSignatureId,'Nurse',nurse.name,servicing,savedSignatureVersion||''):null
  if(savedSignatureId){if(!recordedBy)throw new Error('The saved signature requires an identified user.');await auditSavedSignatureUse(tx,{id:recordedBy,name:by},savedSignatureId,enc.registry+' · D0',servicing)}
  const side = day0DoseOf(enc) === TWO_SITE_ID ? 'L/R' : enc.side === 'R' ? 'R' : 'L'
  if (!enc.preExp && !['Alive', 'Lost/Stray', 'Dead'].includes(enc.animalStatus)) return { skipped: true as const, reason: 'animal-status' }
  const animalStatus = enc.animalStatus === 'Lost/Stray' || enc.animalStatus === 'Dead' || enc.animalStatus === 'Alive' ? enc.animalStatus : ''
  return createDoseInTx(tx, enc, {
    day: 'D0',
    date: enc.date,
    time: enc.time || clock(),
    dose: day0DoseOf(enc),
    side,
    animalStatus,
    vaccinator: nurse.name,
    ...(signature?{signature:signature.image,signatureMethod:signature.method as 'pen'|'upload',recordedBy}:{})
  }, by)
}

function addDaysUtc(d: string, n: number) {
  const x = new Date(d.slice(0, 10) + 'T00:00:00Z')
  x.setUTCDate(x.getUTCDate() + n)
  return x.toISOString().slice(0, 10)
}
