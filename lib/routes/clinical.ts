import { complaintRegionNames, validSite } from '../../src/complaintRegions'
import { missingRequiredConsent } from '../consentPolicy.js'
import { admissionKindsForReport } from '../admissionReport.js'
import { receivingBilling, PHILHEALTH_VERIFICATION_PENDING } from '../referralBilling.js'
import { acceptedDoseGroups } from '../referralDoseAccess.js'
import { ApiRouter } from '../router.js'
import { z } from 'zod'
import type { Encounter, InventoryLine, Movement, Payment, Prisma, Refund } from '@prisma/client'
import { prisma } from '../prisma.js'
import { audit, publicAudit } from '../audit.js'
import { canAccessBranch, requireAuth, requireAny, requirePage, servicingBranch, type AuthedUser } from '../auth.js'
import {
  ALL_BRANCH_ROLES, NURSE_ROLE, addDays, ageFrom, blankErig, blankHistory, clinicDate, clinicTime,
  blankProgress, blankTt, canPage, caseInfo, fullName, protocolOf, refundEligible, samePerson, statusOf,
  visitNeedsPay, visitPaid
} from '../clinical.js'
import { autoDay0Skip, createDoseInTx, day0DoseOf, resolveVaccinator, tryAutoDay0 } from '../doses.js'
import { applyConsume, applyRestore, doseUses, protectDiscardedVials } from '../inventory.js'
import { nextId } from '../ids.js'
import {
  doseClient, encounterClient, inventoryClient, movementClient, noteClient, patientClient,
  paymentClient, referralClient, refundClient
} from '../map.js'
import { issueRegistry, issueTxn, nextPrefixedId, peekRegistry } from '../registry.js'
import { addsOtherOnlyServices, boosterServiceForBrand, isBoosterVaccineLine } from '../billingPolicy.js'
import { treatmentChanged, treatmentRecorded, treatmentSnapshot, type TreatmentKind } from '../treatmentRecordLock.js'
import { FOUR_SITE_ID, validDoseSide, validDoseSideCorrection } from '../../src/doseSide.js'
import { ensureFollowupCharge } from '../followupCharge.js'
import { refreshWorkspaceInventory, workspaceExtras } from './ops.js'
import { readPhoto } from '../photoInput.js'
import { readSignature } from '../signatureInput.js'
import { otherPaymentClient, otherPendingClients } from '../otherTreatment.js'
import { PHILHEALTH_CATEGORY_III_PACKAGE } from '../philhealthPackage.js'
import { auditSavedSignatureUse, resolveStaffSignature } from '../staffSignatures.js'
import { temporaryPatientAllowed } from '../temporaryPatientAccess.js'
import { recordReferralNotification } from '../referralNotifications.js'

function optionalPhoto(body: unknown) {
  if (!body || typeof body !== 'object' || !('photo' in body)) return undefined
  return readPhoto((body as { photo: unknown }).photo)
}

export const clinicalRouter = new ApiRouter()
clinicalRouter.use(requireAuth)

function inScopeEncounter(user: AuthedUser, e: { branch: string; transferredTo: string }) {
  if (user.allBranches) return true
  return servicingBranch(e) === user.branchName || e.branch === user.branchName
}

clinicalRouter.get('/clinical', requirePage('dashboard'), async (req, res) => {
  const user = req.user!
  const canClinical = ['patients', 'admissions', 'exposure', 'treatments', 'notes', 'schedule'].some(p => canPage(user.role, p))
  if (!canClinical) {
    return res.json({ patients: [], encounters: [], doses: [], notes: [], payments: [], referrals: [], audit: [], ...await workspaceExtras(user) })
  }
  const branch = user.branchName
  const local: Prisma.EncounterWhereInput = branch
    ? { OR: [{ branch }, { transferredTo: branch }] } : { id: { in: [] } }
  // Keep previous admissions for classification and the entire accepted transfer chain.
  // The response below still restricts visits and dose links independently.
  const history: Prisma.EncounterWhereInput = { patient: { encounters: { some: local } } }
  const scoped = <T,>(where: T) => user.allBranches ? undefined : where
  const [patients, encounters, doses, notes, paymentRows, referrals, auditRows, extras] = await Promise.all([
    prisma.patient.findMany({ where: scoped<Prisma.PatientWhereInput>(branch ? {
      OR: [{ branch }, { encounters: { some: local } }, { otherTreatments: { some: { branch } } }]
    } : { id: { in: [] } }), orderBy: { name: 'asc' } }),
    prisma.encounter.findMany({ where: scoped(history) }),
    prisma.dose.findMany({ where: scoped({ OR: [{ encounter: history }, ...(branch ? [{ branch }] : [])] }) }),
    prisma.progressNote.findMany({ where: scoped({ encounter: local }), orderBy: { date: 'desc' } }),
    prisma.payment.findMany({ where: scoped(branch && canPage(user.role, 'payments')
      ? { branch } : { encounter: local }), orderBy: { date: 'desc' } }),
    prisma.referral.findMany({ where: scoped({ OR: [
      ...(branch ? [{ from: branch }, { to: branch }] : []),
      { status: 'Accepted', encounter: history }
    ] }), orderBy: { date: 'desc' } }),
    prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 80 }),
    workspaceExtras(user)
  ])
  const otherPaid = (canPage(user.role, 'payments') || canPage(user.role, 'reports')) ? await prisma.otherTreatment.findMany({
    where: { ...(user.allBranches ? {} : { branch: user.branchName || '' }), payment: { isNot: null } },
    include: { patient: { select: { id: true, name: true } }, payment: true }
  }) : []
  const unpaidVisitRows = canPage(user.role, 'payments') ? await prisma.otherTreatment.findMany({
    where: { ...(user.allBranches ? {} : { branch: user.branchName || '' }), visitId: { not: null } },
    include: { patient: { select: { id: true, name: true } }, payment: true }, orderBy: { reference: 'asc' }
  }) : []
  const paidVisitIds = otherPaid.map(t => t.visitId).filter((id): id is string => !!id)
  const paidVisitServices = paidVisitIds.length ? await prisma.otherTreatment.findMany({ where: { visitId: { in: paidVisitIds } }, select: { visitId: true, service: true }, orderBy: { reference: 'asc' } }) : []
  const otherPending = otherPendingClients(unpaidVisitRows)
  const scopedEnc = encounters.filter(e => inScopeEncounter(user, e))
  const payments = paymentRows
  const scopedIds = new Set(scopedEnc.map(e => e.id))
  const reportGroups = acceptedDoseGroups(encounters, referrals)
  const admissionKinds = admissionKindsForReport(encounters, reportGroups)
  const accessibleDoseIds = new Set(scopedEnc.flatMap(e => reportGroups.get(e.id) || [e.id]))
  const encountersById = new Map(encounters.map(e => [e.id, e]))
  const reportSummaries = new Map<string, { origin?: { id: string; branch: string; date: string }; ids: string[]; rig: string; died: boolean }>()
  for (const e of scopedEnc) {
    if (reportSummaries.has(e.id)) continue
    const ids = reportGroups.get(e.id) || [e.id]
    const related = ids.map(id => encountersById.get(id)).filter((item): item is Encounter => !!item)
    const recordedRigs = related.map(item => item.erig as { brand?: string; date?: string; refused?: boolean } | null).filter(item => item?.date && item.brand && !item.refused)
    const first = related.find(item => !item.continuedFromEncounterId || !ids.includes(item.continuedFromEncounterId))
    const origin = first && ids.length > 1 ? { id: first.id, branch: first.branch, date: first.date } : undefined
    const summary = { ids, origin, rig: recordedRigs.some(item => item!.brand!.toUpperCase() === 'HRIG') ? 'HRIG' : recordedRigs.length ? 'ERIG' : '', died: related.some(item => item.died) }
    for (const id of ids) reportSummaries.set(id, summary)
  }
  const patientRows = patients.map(p => patientClient(p))
  res.json({
    patients: patientRows,
    encounters: scopedEnc.map(e => {
      const summary = reportSummaries.get(e.id) || { ids: [e.id], rig: '', died: e.died }
      let consentSource = e
      const visited = new Set<string>([e.id])
      while (!consentSource.consentSignature && consentSource.continuedFromEncounterId && !visited.has(consentSource.continuedFromEncounterId)) {
        const previous = encountersById.get(consentSource.continuedFromEncounterId)
        const accepted = previous && previous.patientId === e.patientId && referrals.some(r => r.status === 'Accepted' && r.encounterId === previous.id && r.receivingEncounterId === consentSource.id)
        if (!previous || !accepted) break
        consentSource = previous
        visited.add(previous.id)
      }
      const referredConsent = consentSource.id !== e.id && consentSource.consentSignature ? { signature: consentSource.consentSignature, signer: consentSource.consentBy, branch: consentSource.branch, registry: consentSource.registry } : null
      const link = referrals.find(r => r.status === 'Accepted' && r.encounterId === e.id && r.receivingEncounterId === e.receivingEncounterId && !!r.receivingEncounterId)
      const receiving = link && encounters.find(other => other.id === link.receivingEncounterId && other.patientId === e.patientId && other.continuedFromEncounterId === e.id)
      const tt = receiving?.tt as {given?:boolean;date?:string} | undefined
      const erig = receiving?.erig as {brand?:string;date?:string} | undefined
      return { ...encounterClient(e), referredConsent, reportAdmissionKind: admissionKinds.get(e.id), reportDoseEncounterIds: summary.ids, reportOrigin: summary.origin, reportRig: summary.rig, reportDied: summary.died, ...(receiving ? { referralProgress: { branch:receiving.branch, registry:receiving.registry, animalStatus:receiving.animalStatus, tt:receiving.tt, erig:receiving.erig, ttGiven:!!tt?.given, ttDate:tt?.date||'', erigBrand:erig?.brand||'', erigDate:erig?.date||'' } } : {}) }
    }),
    doses: doses.filter(d => accessibleDoseIds.has(d.encounterId) || d.branch === user.branchName || user.allBranches).map(doseClient),
    notes: notes.filter(n => scopedIds.has(n.encounterId) || user.allBranches).map(noteClient),
    payments: [...(user.allBranches || canPage(user.role, 'payments')
      ? payments.filter(p => user.allBranches || p.branch === user.branchName)
      : payments.filter(p => scopedIds.has(p.encounterId))).map(paymentClient),
        ...otherPaid.filter(t => t.payment !== null).map(t => otherPaymentClient({ ...t, service: t.visitId ? paidVisitServices.filter(x => x.visitId === t.visitId).map(x => x.service).join(' + ') : t.service, payment: t.payment! })), ...otherPending
      ],
    referrals: referrals.filter(r => user.allBranches || r.from === user.branchName || r.to === user.branchName).map(referralClient),
    audit: (user.allBranches || ALL_BRANCH_ROLES.includes(user.role) ? auditRows : auditRows.filter(a => a.branch === user.branchName && (!user.strictBranchScope || !['Employees','Payroll','Users','Signature'].includes(a.module)))).map(publicAudit),
    ...extras
  })
})

clinicalRouter.post('/workspace/refresh', requirePage('dashboard'), async (req, res) => {
  const user = req.user!
  await refreshWorkspaceInventory(user)
  if (['patients', 'admissions', 'exposure', 'treatments', 'notes', 'schedule'].some(p => canPage(user.role, p))) {
    await repairStaleOpenBills(user)
  }
  return res.json({ ok: true })
})

clinicalRouter.get('/registry/next', requirePage('admissions'), async (req, res) => {
  const branch = String(req.query.branch || req.user!.branchName || 'Guimba')
  const date = String(req.query.date || clinicDate())
  if (!req.user!.allBranches && branch !== req.user!.branchName) {
    return res.status(403).json({ error: 'This is not your branch' })
  }
  const registry = await peekRegistry(prisma, branch, date)
  res.json({ registry })
})

const patientSchema = z.object({
  first: z.string().trim().min(1),
  last: z.string().trim().min(1),
  middle: z.string().optional().default(''),
  suffix: z.string().optional().default(''),
  birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sex: z.enum(['Female', 'Male']),
  contact: z.string().trim().min(1, 'Cellphone number is required'),
  address: z.string().trim().min(1, 'Address is required'),
  municipality: z.string().trim().min(1, 'Municipality is required'),
  municipalityOther: z.string().optional().default(''),
  guardian: z.string().optional().default(''),
  senior: z.boolean().optional().default(false),
  pwd: z.boolean().optional().default(false),
  vetmed: z.boolean().optional().default(false),
  philhealth: z.boolean().optional().default(false),
  branch: z.string().min(1)
})

const hasPatientAddress = (p: { address?: string | null, municipality?: string | null, municipalityOther?: string | null }) =>
  !!(p.address?.trim() && p.municipality?.trim() && (p.municipality !== 'Others' || p.municipalityOther?.trim()))

function matchCandidates(birthday: string, db: Pick<Prisma.TransactionClient, 'patient'> = prisma) {
  return db.patient.findMany({ where: { birthday },
    select: { id: true, name: true, branch: true, first: true, middle: true, last: true, birthday: true } })
}

const identitySchema = z.object({
  first: z.string().trim().min(1), middle: z.string().trim().optional(),
  last: z.string().trim().min(1), birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
})

// Keep identifying search terms out of URLs and access logs.
clinicalRouter.post('/patients/match', requirePage('admissions'), async (req, res) => {
  const parsed = identitySchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter first name, last name and birthday.' })
  const rows = await matchCandidates(parsed.data.birthday)
  const matches = rows.filter(p => samePerson(p, parsed.data))
  if (matches.length > 1) return res.status(409).json({ error: 'Multiple matches. Ask an administrator to verify the patient.' })
  const hit = matches[0]
  res.json({ match: hit ? { id: hit.id, name: hit.name, branch: hit.branch } : null })
})

clinicalRouter.get('/patients/match', requirePage('admissions'), async (req, res) => {
  const last = String(req.query.last || ''), first = String(req.query.first || '')
  const middle = String(req.query.middle || ''), birthday = String(req.query.birthday || '')
  if (!last || !first || !birthday) return res.json({ match: null })
  const all = await matchCandidates(birthday)
  const hit = all.find(p => samePerson(p, { last, first, middle, birthday }))
  if (!hit) return res.json({ match: null })
  if (req.user!.strictBranchScope && !await temporaryPatientAllowed(req.user!, hit.id)) return res.json({ match: { id: hit.id, name: hit.name, branch: hit.branch } })
  const lastEnc = await prisma.encounter.findFirst({ where: { patientId: hit.id, ...(req.user!.strictBranchScope ? { OR: [{ branch: req.user!.branchName || '' }, { transferredTo: req.user!.branchName || '' }] } : {}) }, orderBy: { date: 'desc' } })
  res.json({
    match: {
      id: hit.id,
      name: hit.name,
      birthday: hit.birthday,
      branch: hit.branch,
      lastRegistry: lastEnc?.registry || '',
      sameBranch: hit.branch === (req.query.branch || req.user!.branchName)
    }
  })
})

clinicalRouter.post('/patients', requirePage('patients'), async (req, res) => {
  const parsed = patientSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Last name, first name, birthday, gender, cellphone, address and municipality are required. Specify the municipality when Others is selected.' })
  let photo: string | null | undefined
  try { photo = optionalPhoto(req.body) }
  catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Choose a valid patient photo.' }) }
  const form = parsed.data
  if (!hasPatientAddress(form)) return res.status(400).json({ error: 'Address and municipality are required. Specify the municipality when Others is selected.' })
  if (!req.user!.allBranches && form.branch !== req.user!.branchName) {
    return res.status(403).json({ error: 'This is not your branch' })
  }
  const all = await matchCandidates(form.birthday)
  const hit = all.find(p => samePerson(p, form))
  if (hit) {
    if (req.user!.strictBranchScope && !await temporaryPatientAllowed(req.user!, hit.id)) return res.status(409).json({ error: 'Matching record at another branch. In Admissions, choose Returning patient and Find at another branch.' })
    const lastEnc = await prisma.encounter.findFirst({ where: { patientId: hit.id, ...(req.user!.strictBranchScope ? { OR: [{ branch: req.user!.branchName || '' }, { transferredTo: req.user!.branchName || '' }] } : {}) }, orderBy: { date: 'desc' } })
    return res.status(409).json({
      error: hit.branch === form.branch
        ? 'Existing patient found — use Returning patient instead'
        : 'Same person found at ' + hit.branch + ' · use Returning patient (same patient, not New patient). Complete last case = new admission + new registry',
      match: { id: hit.id, name: hit.name, birthday: hit.birthday, branch: hit.branch, lastRegistry: lastEnc?.registry || '' }
    })
  }
  const created = await prisma.$transaction(async tx => {
    const id = await nextPrefixedId(tx, 'Patient', 'PT-')
    // Both creation paths now hold the same transaction-scoped Patient ID lock.
    if ((await matchCandidates(form.birthday, tx)).some(p => samePerson(p, form))) return null
    const age = ageFrom(form.birthday)
    return tx.patient.create({
      data: {
        id,
        ...form,
        middle: form.middle || '',
        name: fullName(form),
        age,
        senior: age >= 60,
        classification: form.philhealth ? 'PhilHealth' : 'Walk-in',
        ...(photo ? { photo } : {})
      }
    })
  })
  if (!created) return res.status(409).json({ error: 'Patient already registered. Refresh and use Returning patient.' })
  await audit(req, { module: 'Patients', action: 'Created patient master record' + (photo ? ' · photo recorded' : ''), record: created.name, branch: created.branch })
  res.json(patientClient(created))
})

clinicalRouter.patch('/patients/:id', requirePage('patients'), async (req, res) => {
  const parsed = patientSchema.partial().extend({
    first: z.string().trim().min(1).optional(),
    last: z.string().trim().min(1).optional(),
    birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    sex: z.enum(['Female', 'Male']).optional()
  }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter valid patient details, including address and municipality.' })
  let photo: string | null | undefined
  try { photo = optionalPhoto(req.body) }
  catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Choose a valid patient photo.' }) }
  const existing = await prisma.patient.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ error: 'Patient not found' })
  if (req.user!.strictBranchScope && !await temporaryPatientAllowed(req.user!, existing.id)) return res.status(403).json({ error: 'This patient is not available at your duty branch.' })
  if (req.user!.strictBranchScope && parsed.data.branch && parsed.data.branch !== existing.branch) return res.status(403).json({ error: 'Temporary duty cannot change the patient home branch.' })
  const next = { ...existing, ...parsed.data }
  if (!hasPatientAddress(next)) return res.status(400).json({ error: 'Address and municipality are required. Specify the municipality when Others is selected.' })
  const age = ageFrom(next.birthday)
  const turnOnPh = !existing.philhealth && !!next.philhealth
  const result = await prisma.$transaction(async tx => {
    const patient = await tx.patient.update({
      where: { id: existing.id },
      data: {
        ...parsed.data,
        name: fullName(next),
        age,
        senior: age >= 60,
        classification: next.philhealth ? 'PhilHealth' : 'Walk-in',
        ...(photo !== undefined ? { photo } : {})
      }
    })
    let encounter: Encounter | null = null
    let refunds: Awaited<ReturnType<typeof reclassifyWalkInInTx>>['refunds'] = []
    let eligible = false
    let payments: Awaited<ReturnType<typeof reclassifyWalkInInTx>>['payments'] = []
    if (next.philhealth) {
      const visits = await tx.encounter.findMany({
        where: { patientId: existing.id, past: false },
        orderBy: { date: 'desc' }
      })
      const candidate = (enc: Encounter) => !enc.booster && !enc.preExp && enc.rer && enc.category === 'III' && enc.remark !== 'Transferred' && inScopeEncounter(req.user!, enc)
      const walkIn = visits.find(enc => enc.billing === PHILHEALTH_VERIFICATION_PENDING && candidate(enc)) || (turnOnPh ? visits.find(enc => enc.billing === 'Walk-in' && candidate(enc)) : undefined)
      if (walkIn && walkIn.rer && walkIn.category === 'III' && !walkIn.preExp) {
        const branchRow = await tx.branch.findUnique({ where: { name: walkIn.branch } })
        if (branchRow?.accreditation === 'Accredited') {
          const done = await reclassifyWalkInInTx(tx, walkIn, patient.name, 'PhilHealth')
          encounter = done.updated
          refunds = done.refunds
          eligible = done.eligible
          payments = done.payments
        }
      }
    }
    return { patient, encounter, refunds, eligible, payments }
  })
  await audit(req, { module: 'Patients', action: 'Updated patient details' + (photo === undefined ? '' : photo ? ' · photo recorded' : ' · photo removed'), record: result.patient.name, branch: result.patient.branch })
  if (result.encounter) {
    await audit(req, {
      module: 'Payment',
      action: 'Reclassified ' + result.encounter.registry + ' to ' + result.encounter.billing + (result.refunds.length ? ' · refund requested' : result.eligible ? '' : ' · refund window closed'),
      record: result.encounter.registry,
      branch: result.encounter.branch
    })
  }
  res.json({
    patient: patientClient(result.patient),
    encounter: result.encounter ? encounterClient(result.encounter) : null,
    payments: result.payments.map(paymentClient),
    refunds: result.refunds.map(refundClient),
    refundEligible: result.eligible
  })
})

const admitSchema = z.object({
  identity: identitySchema.optional(),
  mode: z.enum(['Returning patient', 'New patient']),
  patientId: z.string().optional(),
  patient: patientSchema.optional(),
  visit: z.object({
    branch: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().or(z.literal('')),
    billing: z.string().optional().default('')
  })
})

clinicalRouter.post('/admissions', requirePage('admissions'), async (req, res) => {
  const parsed = admitSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Incomplete admission. Address and municipality are required for a new patient.' })
  const { mode, visit } = parsed.data
  const actualAdmissionDate = new Date(visit.date + 'T00:00:00Z')
  if (Number.isNaN(actualAdmissionDate.getTime()) || actualAdmissionDate.toISOString().slice(0,10) !== visit.date) return res.status(400).json({ error: 'Enter a valid admission date.' })
  if (visit.date > clinicDate()) return res.status(400).json({ error: 'Admission date cannot be in the future.' })
  if (visit.date < clinicDate() && !visit.time) return res.status(400).json({ error: 'Enter the actual admission time for the earlier date.' })
  const user = req.user!
  if (!user.allBranches && visit.branch !== user.branchName) {
    return res.status(403).json({ error: 'This is not your branch' })
  }
  const branchRow = await prisma.branch.findUnique({ where: { name: visit.branch } })
  if (!branchRow) return res.status(400).json({ error: 'Unknown branch' })
  const accredited = branchRow.accreditation === 'Accredited'
  if (visit.billing === 'For PhilHealth') return res.status(400).json({ error: 'For PhilHealth is no longer available for new admissions.' })

  let patient = parsed.data.patientId
    ? await prisma.patient.findUnique({ where: { id: parsed.data.patientId } })
    : null
  const external = !!patient && user.strictBranchScope && !await temporaryPatientAllowed(user, patient.id)
  if (external && patient && (mode !== 'Returning patient' || !parsed.data.identity || !samePerson(patient, parsed.data.identity))) {
    return res.status(403).json({ error: 'Verify the patient using Find at another branch.' })
  }

  let photo: string | null | undefined
  if (mode === 'New patient') {
    try { photo = optionalPhoto(req.body.patient) }
    catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Choose a valid patient photo.' }) }
    if (!parsed.data.patient) return res.status(400).json({ error: 'Last name, first name, birthday, gender, cellphone, address and municipality are required. Specify the municipality when Others is selected.' })
    const form = parsed.data.patient
    if (!hasPatientAddress(form)) return res.status(400).json({ error: 'Address and municipality are required. Specify the municipality when Others is selected.' })
    const all = await matchCandidates(form.birthday)
    const hit = all.find(p => samePerson(p, form))
    if (hit) {
      if (user.strictBranchScope && !await temporaryPatientAllowed(user, hit.id)) return res.status(409).json({ error: 'Matching record at another branch. In Admissions, choose Returning patient and Find at another branch.' })
      const lastEnc = await prisma.encounter.findFirst({ where: { patientId: hit.id, ...(req.user!.strictBranchScope ? { OR: [{ branch: req.user!.branchName || '' }, { transferredTo: req.user!.branchName || '' }] } : {}) }, orderBy: { date: 'desc' } })
      return res.status(409).json({
        error: hit.branch === visit.branch
          ? 'Existing patient found — use Returning patient instead'
          : 'Same person found at ' + hit.branch + ' · use Returning patient (same patient, not New patient). Complete last case = new admission + new registry',
        match: { id: hit.id, name: hit.name, birthday: hit.birthday, branch: hit.branch, lastRegistry: lastEnc?.registry || '' }
      })
    }
  } else if (!patient) {
    return res.status(400).json({ error: 'Select the returning patient' })
  }

  const [allEnc, allDoses] = patient ? await Promise.all([
    prisma.encounter.findMany({ where: { patientId: patient.id } }),
    prisma.dose.findMany({ where: { encounter: { patientId: patient.id } } })
  ]) : [[], []]
  if (patient) {
    const active = allEnc.filter(e => !e.past && e.remark !== 'Transferred')
      .sort((a,b) => b.date.localeCompare(a.date) || b.registry.localeCompare(a.registry))
    const latest = active[0]
    if (latest && !canAccessBranch(user, servicingBranch(latest)) && statusOf(latest, allDoses) !== 'Complete') {
      return res.status(409).json({ error: 'Case not complete. Contact the servicing branch for referral or review.' })
    }
    if (external && !latest) return res.status(409).json({ error: 'No completed case found. Ask an administrator for review.' })
    const open = allEnc
      .filter(e => !e.past && ['Ongoing', 'For RER'].includes(statusOf(e, allDoses)))
      .sort((a, b) => b.date.localeCompare(a.date))[0]
    if (open) {
      const other = servicingBranch(open) !== visit.branch && !canAccessBranch(user, servicingBranch(open))
      if (other || (user.strictBranchScope && !inScopeEncounter(user, open))) return res.status(409).json({ error: 'Contact the servicing branch for a referral before continuing this case.' })
      return res.json({
        continued: true,
        otherBranch: other || servicingBranch(open) !== visit.branch,
        caseBranch: servicingBranch(open),
        encounter: encounterClient(open)
      })
    }
  }

  if (patient && !hasPatientAddress(patient)) return res.status(400).json({ error: 'Update the patient address and municipality in their patient profile before creating a new admission.' })

  const result = await prisma.$transaction(async tx => {
    if (mode === 'New patient' && parsed.data.patient) {
      const form = parsed.data.patient
      const forPH = visit.billing === 'For PhilHealth'
      const id = await nextPrefixedId(tx, 'Patient', 'PT-')
      if ((await matchCandidates(form.birthday, tx)).some(p => samePerson(p, form))) return null
      const age = ageFrom(form.birthday)
      patient = await tx.patient.create({
        data: {
          id, ...form, branch: visit.branch, name: fullName(form), age,
          senior: age >= 60,
          philhealth: form.philhealth || forPH,
          classification: (form.philhealth || forPH) ? 'PhilHealth' : 'Walk-in',
          ...(photo ? { photo } : {})
        }
      })
    }
    if (!patient) throw new Error('Select the returning patient')
    if (mode === 'Returning patient') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'admit:' + patient.id}))`
      const count = await tx.encounter.count({ where: { patientId: patient.id } })
      if (count !== allEnc.length) return null
    }
    if (visit.billing === 'For PhilHealth' && !patient.philhealth) {
      patient = await tx.patient.update({
        where: { id: patient.id },
        data: { philhealth: true, classification: 'PhilHealth' }
      })
    }
    const billing = accredited
      ? (patient.philhealth ? 'PhilHealth' : 'Walk-in')
      : 'Walk-in'
    const registry = await issueRegistry(tx, visit.branch, visit.date)
    const encId = await nextPrefixedId(tx, 'Encounter', 'ENC-')
    const now = new Date().toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' })
    const enc = await tx.encounter.create({
      data: {
        id: encId,
        registry,
        patientId: patient.id,
        branch: visit.branch,
        date: visit.date,
        time: visit.date < clinicDate() && visit.time ? new Date('2000-01-01T' + visit.time + ':00').toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : now,
        consentBy: patient.guardian ? patient.guardian.split(' (')[0] : patient.name,
        animal: '',
        biteType: '',
        pet: null,
        vaccinated: null,
        stray: null,
        owned: null,
        washed: null,
        tandok: null,
        side: '',
        biteDate: '',
        pepEligible: false,
        animalStatus: '',
        day14Workflow: 'optional',
        vaccine: '',
        brand: '',
        regimen: '',
        wound: [],
        history: blankHistory,
        tt: blankTt,
        erig: blankErig,
        progress: blankProgress,
        billing,
        rer: false
      }
    })
    return { patient, enc, billing, registry }
  })
  if (!result) return res.status(409).json({ error: mode === 'New patient'
    ? 'Patient already registered. Refresh and use Returning patient.'
    : 'Admissions changed. Refresh and check the existing case.' })

  await audit(req, {
    module: 'Admission',
    action: 'Admission ' + result.registry + ' created',
    record: result.registry,
    branch: visit.branch,
    newValue: mode + (visit.date < clinicDate() ? ' · Late entry · Actual admission ' + visit.date + ' ' + visit.time : '')
  })
  res.json({
    continued: false,
    patient: patientClient(result.patient),
    encounter: encounterClient(result.enc),
    payment: null,
    billing: result.billing,
    registry: result.registry
  })
})

function openBillLines(enc: { billing: string, booster: boolean, preExp: boolean, category: string, brand: string }) {
  const vaccine = boosterServiceForBrand(enc.brand) || 'Anti-rabies vaccine'
  const vaccinePrice = vaccine === 'Speeda' ? 1500 : 750
  if (enc.preExp) return [{ service: vaccine, price: vaccinePrice, status: 'Pending' as const, remarks: 'Not yet paid · pre-exposure' }]
  if (enc.booster) { const service = boosterServiceForBrand(enc.brand); return service ? [{ service, price: service === 'Speeda' ? 1500 : 750, status: 'Pending' as const, remarks: 'Not yet paid' }] : [] }
  if ((enc.billing === 'PhilHealth' || enc.billing === 'For PhilHealth') && enc.category === 'III' && !enc.preExp) return PHILHEALTH_CATEGORY_III_PACKAGE.map(item => ({ service: item.service, price: 0, status: 'Not billed' as const, quantity: item.quantity, unitPriceCentavos: item.unitValueCentavos, claimValueCentavos: item.quantity * item.unitValueCentavos, remarks: enc.billing === 'PhilHealth' ? '₱0 patient charge · PhilHealth package value, claim not confirmed' : 'Not billed · pending referral for PhilHealth' }))
  if (enc.billing === 'PhilHealth') return [{ service: 'Anti-rabies vaccine', price: 0, status: 'Not billed' as const, remarks: '₱0 · PhilHealth' }]
  if (enc.billing === 'For PhilHealth') return [{ service: 'Anti-rabies vaccine', price: 0, status: 'Not billed' as const, remarks: 'Not billed · give Day 0 then refer for PhilHealth' }]
  if (enc.billing && enc.billing !== 'Walk-in') return []
  if (enc.category === 'II') return [{ service: vaccine, price: vaccinePrice, status: 'Pending' as const, remarks: 'Not yet paid' }]
  if (enc.category === 'III') return [
    { service: vaccine, price: vaccinePrice, status: 'Pending' as const, remarks: 'Not yet paid' },
    { service: 'ERIG (serum)', price: 2600, status: 'Pending' as const, remarks: 'Not yet paid' },
    { service: 'Tetanus Toxoid', price: 300, status: 'Pending' as const, remarks: 'Not yet paid' }
  ]
  if (enc.category === 'I') return [{ service: 'Category I', price: 0, status: 'Not billed' as const, remarks: 'Category I · no charge' }]
  return []
}

function openBillsMatch(
  open: { service: string, amount: number, status: string }[],
  specs: { service: string, price: number, status: string }[]
) {
  if (open.length !== specs.length) return false
  const used = new Set<number>()
  return specs.every(spec => {
    const i = open.findIndex((p, idx) => !used.has(idx) && p.service === spec.service && Number(p.amount) === spec.price && p.status === spec.status)
    if (i < 0) return false
    used.add(i)
    return true
  })
}

function needsOpenBillRewrite(enc: Encounter, rows: Payment[], externalDay0 = false) {
  if (rows.some(p => p.status === 'Paid')) return false
  const specs = openBillLines(enc).filter(spec => !externalDay0 || !isBoosterVaccineLine(spec.service))
  if (!specs.length && !externalDay0) return false
  const open = rows.filter(p => (p.status === 'Pending' || p.status === 'Not billed') && (!p.followUpDay || p.followUpDay === 'D0'))
  if (enc.booster) {
    const vaccine = open.filter(p => isBoosterVaccineLine(p.service))
    if (!vaccine.length) return true
    if (vaccine.length > 1) return false
    const row = vaccine[0]
    if (row.service === specs[0].service && row.status === 'Pending' && Number(row.amount) > 0) return false
    const previousDefault = row.service === 'Speeda' ? 1500 : row.service === 'Not set yet' ? 0 : 750
    const unchangedDefault = Number(row.amount) === previousDefault || (row.status === 'Not billed' && Number(row.amount) === 0)
    return unchangedDefault && !openBillsMatch(vaccine, specs)
  }
  return !openBillsMatch(open, specs)
}

async function repairStaleOpenBills(user: AuthedUser) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-billing-repair'))`
    const encounters = (await tx.encounter.findMany()).filter(e => inScopeEncounter(user, e))
    const payments = await tx.payment.findMany({ where: { encounterId: { in: encounters.map(e => e.id) } } })
    const linkedIds = [...new Set(encounters.flatMap(e => [e.id, e.continuedFromEncounterId, e.receivingEncounterId]).filter(Boolean) as string[])]
    const externalDay0s = new Set((await tx.dose.findMany({ where: { encounterId: { in: linkedIds }, day: 'D0', externalFacility: { not: '' } }, select: { encounterId: true } })).map(d => d.encounterId))
    const stale = encounters.filter(enc => {
      const rows = payments.filter(p => p.encounterId === enc.id)
      // Do not silently rewrite a pre-existing generic bill merely because its brand is Speeda.
      const externalDay0 = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].some(id => !!id && externalDay0s.has(id))
      if (!enc.booster && enc.brand?.trim().toLowerCase() === 'speeda' && !needsOpenBillRewrite({ ...enc, brand: '' }, rows, externalDay0)) return false
      return enc.day0BillingMode !== 'recorded' && !enc.past && enc.rer && enc.billing !== 'PhilHealth' && enc.billing !== 'For PhilHealth' && needsOpenBillRewrite(enc, rows, externalDay0)
    })
    if (!stale.length) return
    const names = new Map((await tx.patient.findMany({
      where: { id: { in: stale.map(e => e.patientId) } },
      select: { id: true, name: true }
    })).map(p => [p.id, p.name]))
    for (const enc of stale) {
      await syncOpenBill(tx, enc, enc, names.get(enc.patientId) || '')
      await tx.auditLog.create({ data: { userId: user.id, userName: user.name + ' (' + user.role + ')', module: 'Payment', action: 'Automatic open bill repair', record: enc.registry, branch: enc.branch, time: clinicDate() + ' - ' + clinicTime(), device: 'Workspace refresh' } })
    }
  })
}

async function syncRecordedRerBill(tx: Prisma.TransactionClient, enc: Encounter, patientName: string, rows: Payment[], repairNewBoosterDose = false) {
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  const day0 = await tx.dose.findFirst({ where: { encounterId: { in: linked }, day: 'D0' } })
  const localDay0 = !!day0 && !day0.externalFacility && day0.branch === servicingBranch(enc)
  const source = enc.continuedFromEncounterId ? await tx.encounter.findUnique({ where: { id: enc.continuedFromEncounterId } }) : null
  const tt = (enc.tt || {}) as { given?: boolean; refused?: boolean }
  const erig = (enc.erig || {}) as { date?: string; brand?: string; refused?: boolean }
  const sourceTt = (source?.tt || {}) as { given?: boolean }
  const sourceErig = (source?.erig || {}) as { date?: string; brand?: string }
  // Legacy admission placeholders are not treatment or payment transactions.
  if (enc.billing === 'Walk-in' && !localDay0) {
    const placeholders = rows.filter(p => isBoosterVaccineLine(p.service) && Number(p.amount) === 0 && !Number(p.claimValueCentavos || 0) && ['Pending', 'Not billed'].includes(p.status) && (!p.followUpDay || p.followUpDay === 'D0'))
    if (placeholders.length) {
      await tx.payment.deleteMany({ where: { id: { in: placeholders.map(p => p.id) }, amount: 0, status: { in: ['Pending', 'Not billed'] } } })
      rows = rows.filter(p => !placeholders.some(row => row.id === p.id))
    }
  }
  const specs: { service: string; price: number; vaccine?: boolean }[] = []
  if (localDay0 && (enc.preExp || enc.booster || enc.category !== 'I')) {
    const service = boosterServiceForBrand(enc.brand) || 'Anti-rabies vaccine'
    specs.push({ service, price: service === 'Speeda' ? 1500 : 750, vaccine: true })
  }
  if (!enc.preExp && tt.given && !tt.refused && !sourceTt.given) specs.push({ service: 'Tetanus Toxoid', price: 300 })
  if (!enc.preExp && !enc.booster && erig.date && erig.brand && !erig.refused && !(sourceErig.date && sourceErig.brand)) specs.push({ service: 'ERIG (serum)', price: 2600 })
  const obsolete = rows.filter(p => p.status === 'Pending' && (!p.followUpDay || p.followUpDay === 'D0') && ((!localDay0 && isBoosterVaccineLine(p.service)) || (p.service === 'Tetanus Toxoid' && !tt.given && Number(p.amount) === 300) || (p.service === 'ERIG (serum)' && !(erig.date && erig.brand) && Number(p.amount) === 2600)))
  if (obsolete.length) await tx.payment.deleteMany({ where: { id: { in: obsolete.map(p => p.id) }, status: 'Pending' } })
  const remaining = rows.filter(p => !obsolete.some(o => o.id === p.id))
  let txn = remaining.find(p => p.status === 'Pending' && (!p.followUpDay || p.followUpDay === 'D0') && p.txn)?.txn || ''
  const vaccineRows = remaining.filter(p => (!p.followUpDay || p.followUpDay === 'D0') && isBoosterVaccineLine(p.service))
  const vaccineSpec = specs.find(spec => spec.vaccine)
  if (repairNewBoosterDose && enc.billing === 'Walk-in' && localDay0 && vaccineSpec && vaccineRows.length === 1) {
    const old = vaccineRows[0]
    if (old.status === 'Not billed' && old.classification === 'PhilHealth' && Number(old.amount) === 0 && !Number(old.claimValueCentavos || 0)) {
      if (!txn) txn = await issueTxn(tx, enc.branch, clinicDate())
      const changed = await tx.payment.updateMany({ where: { id: old.id, status: 'Not billed', classification: 'PhilHealth', amount: 0 }, data: { service: vaccineSpec.service, classification: 'Walk-in', amount: vaccineSpec.price, unitPriceCentavos: vaccineSpec.price * 100, quantity: 1, claimValueCentavos: null, method: '—', reference: '—', status: 'Pending', remarks: 'Day 0 · not yet paid', txn, followUpDay: 'D0' } })
      if (!changed.count) throw new Error('The booster bill changed. Reload and try again.')
      const corrected = await tx.payment.findUniqueOrThrow({ where: { id: old.id } })
      remaining[remaining.findIndex(p => p.id === old.id)] = corrected
      await tx.auditLog.create({ data: { userName: 'System', module: 'Payment', action: 'Corrected booster billing classification', record: enc.registry, branch: enc.branch, oldValue: JSON.stringify({ classification: old.classification, status: old.status, amount: old.amount, txn: old.txn }), newValue: JSON.stringify({ classification: corrected.classification, status: corrected.status, amount: corrected.amount, txn: corrected.txn }), time: clinicDate(), device: 'Automatic billing repair' } })
    }
  }
  for (const spec of specs) {
    if (remaining.some(p => spec.vaccine ? ((!p.followUpDay || p.followUpDay === 'D0') && isBoosterVaccineLine(p.service)) : p.service === spec.service)) continue
    if (!txn) txn = await issueTxn(tx, enc.branch, clinicDate())
    const payment = await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), registry: enc.registry, encounterId: enc.id, patient: patientName, branch: enc.branch, date: clinicDate(), service: spec.service, classification: 'Walk-in', amount: spec.price, method: '—', reference: '—', status: 'Pending', remarks: 'Not yet paid', txn, ...(spec.vaccine ? { followUpDay: 'D0' } : {}) } })
    remaining.push(payment)
  }
  return remaining
}

async function syncOpenBill(tx: Prisma.TransactionClient, _before: Encounter, updated: Encounter, patientName: string, repairNewBoosterDose = false) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (updated.continuedFromEncounterId || updated.id)}))`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rer-payment:' + updated.id}))`
  const rows = await tx.payment.findMany({ where: { encounterId: updated.id }, orderBy: { createdAt: 'asc' } })
  if (updated.day0BillingMode === 'recorded' && (updated.billing === 'Walk-in' || updated.booster || updated.preExp)) return syncRecordedRerBill(tx, updated, patientName, rows, repairNewBoosterDose)
  if (updated.day0BillingMode === 'recorded' && (updated.billing === 'PhilHealth' || updated.billing === 'For PhilHealth') && !rows.length) {
    const localDay0 = await tx.dose.findFirst({ where: { encounterId: updated.id, day: 'D0', externalFacility: '', branch: servicingBranch(updated) }, select: { id: true } })
    if (!localDay0) return rows
  }
  const externalDay0 = !!await tx.dose.findFirst({ where: { encounterId: { in: [updated.id, updated.continuedFromEncounterId, updated.receivingEncounterId].filter(Boolean) as string[] }, day: 'D0', externalFacility: { not: '' } }, select: { id: true } })
  if (rows.length && _before.rer && (_before.billing === 'PhilHealth' || _before.billing === 'For PhilHealth') && updated.category === _before.category && updated.billing === _before.billing) return rows
  if (!needsOpenBillRewrite(updated, rows, externalDay0)) return rows
  const specs = openBillLines(updated).filter(spec => !externalDay0 || !isBoosterVaccineLine(spec.service))
  const open = rows.filter(p => (p.status === 'Pending' || p.status === 'Not billed') && (!p.followUpDay || p.followUpDay === 'D0'))
  const txn = rows.find(p => p.txn)?.txn || await issueTxn(tx, updated.branch, updated.date)
  if (updated.booster) {
    if (externalDay0) return rows
    const vaccine = open.filter(p => isBoosterVaccineLine(p.service))
    if (vaccine.length > 1) return rows
    const spec = specs[0]
    const existingVaccine = vaccine[0]
    const data = { registry: updated.registry, encounterId: updated.id, patient: patientName || rows[0]?.patient || '', branch: updated.branch, date: updated.date, service: spec.service, classification: 'Walk-in', amount: spec.price, method: '—', reference: '—', status: 'Pending', remarks: spec.remarks, txn, followUpDay: 'D0' }
    const saved = existingVaccine ? await tx.payment.update({ where: { id: existingVaccine.id }, data: { service: data.service, amount: data.amount, classification: data.classification, status: data.status, followUpDay: data.followUpDay } }) : await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), ...data } })
    return [...rows.filter(p => p.id !== existingVaccine?.id), saved]
  }
  if (open.length) await tx.payment.deleteMany({ where: { id: { in: open.map(p => p.id) } } })
  const created: Payment[] = []
  for (const spec of specs) {
    created.push(await tx.payment.create({
      data: {
        id: await nextPrefixedId(tx, 'Payment', 'PAY-'),
        registry: updated.registry,
        encounterId: updated.id,
        patient: patientName || rows[0]?.patient || '',
        branch: updated.branch,
        date: updated.date,
        service: spec.service,
        classification: updated.booster ? 'Walk-in' : (updated.billing || 'Walk-in'),
        ...(updated.billing === 'Walk-in' && isBoosterVaccineLine(spec.service) ? { followUpDay: 'D0' } : {}),
        amount: spec.price,
        ...('claimValueCentavos' in spec ? { claimValueCentavos: spec.claimValueCentavos, unitPriceCentavos: spec.unitPriceCentavos, quantity: spec.quantity } : {}),
        method: spec.status === 'Not billed' && updated.billing === 'PhilHealth' ? 'PhilHealth' : '—',
        reference: '—',
        status: spec.status,
        remarks: spec.remarks,
        txn
      }
    }))
  }
  return [...rows.filter(p => !open.some(item => item.id === p.id)), ...created]
}

clinicalRouter.patch('/encounters/:id', requirePage('exposure'), async (req, res) => {
  const existing = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ error: 'Admission not found' })
  if (!inScopeEncounter(req.user!, existing)) return res.status(403).json({ error: 'This is not your branch' })
  if (existing.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  const body = req.body as Record<string, unknown>
  if (existing.billing === PHILHEALTH_VERIFICATION_PENDING && 'billing' in body && body.billing !== PHILHEALTH_VERIFICATION_PENDING) return res.status(409).json({ error: 'Confirm PhilHealth membership in the patient record before changing this visit billing.' })
  const day0Selection = body.day0Selection
  if (day0Selection != null && !['local', 'external', 'not-given'].includes(String(day0Selection))) return res.status(400).json({ error: 'Select a valid Day 0 status.' })
  const externalInput = body.externalDay0 as { date?: unknown; facility?: unknown; remarks?: unknown } | undefined
  if (day0Selection === 'external' && (!externalInput || typeof externalInput.date !== 'string' || !realDate.safeParse(externalInput.date).success || externalInput.date > clinicDate() || typeof externalInput.facility !== 'string' || !externalInput.facility.trim() || externalInput.facility.trim().length > 200 || (externalInput.remarks != null && (typeof externalInput.remarks !== 'string' || externalInput.remarks.length > 500)))) return res.status(400).json({ error: 'Enter the actual date and facility or location for Day 0.' })
  const day0Input = body.day0 as { given?: boolean; date?: unknown; dose?: unknown; side?: unknown; animalStatus?: unknown; signature?: unknown; signatureMethod?: unknown; savedSignatureId?: unknown; savedSignatureVersion?: unknown } | undefined
  if ((day0Selection === 'local' && !day0Input?.given) || (day0Selection && day0Selection !== 'local' && day0Input?.given)) return res.status(400).json({ error: 'Day 0 status does not match the dose details.' })
  if (day0Input?.given && day0Input.date != null && (typeof day0Input.date !== 'string' || !realDate.safeParse(day0Input.date).success || day0Input.date > clinicDate())) return res.status(400).json({ error: 'Enter a valid Day 0 date that is not in the future.' })
  if (day0Input?.given && (typeof day0Input.dose !== 'string' || typeof day0Input.side !== 'string' || !validDoseSide(day0Input.dose, day0Input.side))) return res.status(400).json({ error: 'Select the appropriate Day 0 injection side.' })
  if (day0Input?.signature) {
    if (!day0Input.given) return res.status(400).json({ error: 'Record Day 0 to save the vaccinator signature.' })
    try { readSignature(day0Input.signature, day0Input.signatureMethod) } catch { return res.status(400).json({ error: 'Choose a valid vaccinator signature.' }) }
  }
  if (day0Input?.savedSignatureId && (typeof day0Input.savedSignatureId !== 'string' || typeof day0Input.savedSignatureVersion !== 'string' || !day0Input.given || day0Input.signature)) return res.status(400).json({ error: 'Select a valid Day 0 saved signature.' })
  if (body.rer === true && (body.booster === true || (body.booster !== false && existing.booster)) && !boosterServiceForBrand(typeof body.brand === 'string' ? body.brand : existing.brand)) return res.status(400).json({ error: 'Select the ARV brand before saving a booster RER.' })
  if (!('complaintRegions' in body) && (body.site || body.side || body.bodyView)) {
    const legacy = { region: body.site ?? existing.site, side: body.side ?? existing.side, view: body.bodyView ?? existing.bodyView }
    if (legacy.region !== existing.site || legacy.side !== existing.side || legacy.view !== existing.bodyView) {
      if (Array.isArray(existing.complaintRegions) && existing.complaintRegions.length) {
        return res.status(409).json({ error: 'Reload the record before editing bite sites.' })
      }
      if (legacy.region) body.complaintRegions = [legacy]
    }
  }
  const regions = body.complaintRegions
  if ('complaintRegions' in body) {
    const allowedNames = new Set([...complaintRegionNames, existing.site])
    if (!Array.isArray(regions) || regions.length > 100 || regions.some(entry =>
      !validSite(entry) || !allowedNames.has(entry.region)
    )) return res.status(400).json({ error: 'Select a valid body region, side and location for each site.' })
    body.complaintRegions = regions.map(({ region, side, view }) => ({ region, side, view }))
    if (body.rer === true && !(body.preExp ?? existing.preExp) && !regions.length) return res.status(400).json({ error: 'Add at least one body region.' })
    const first = regions[0]
    body.site = first?.region || ''
    body.side = first?.side === 'Both' ? '' : first?.side || ''
    body.bodyView = first?.view === 'Both' ? '' : first?.view || ''
  }
  if ('bodyView' in body && !['', 'Front', 'Back'].includes(String(body.bodyView))) return res.status(400).json({ error: 'Select a valid front or back location.' })
  const nextCategory = typeof body.category === 'string' ? body.category : existing.category
  const nextBooster = typeof body.booster === 'boolean' ? body.booster : existing.booster
  const nextPreExp = typeof body.preExp === 'boolean' ? body.preExp : existing.preExp
  if (!nextPreExp && (body.rer === true || 'category' in body) && !['I', 'II', 'III'].includes(nextCategory)) {
    return res.status(400).json({ error: 'Select the exposure category assessed by clinic personnel.' })
  }
  if (day0Input?.given && day0Input.dose === FOUR_SITE_ID && (!nextBooster || nextPreExp || (body.regimen || existing.regimen) !== 'ID')) return res.status(400).json({ error: 'The 4-site ID dose is available only for booster Day 0.' })
  if (day0Input?.given && !nextPreExp && !['Alive', 'Lost/Stray', 'Dead'].includes(String(day0Input.animalStatus || ''))) return res.status(400).json({ error: 'Select the status of the biting animal for Day 0.' })
  const classificationChanged = !!existing.rer && (nextPreExp !== existing.preExp || nextBooster !== existing.booster || (!nextPreExp && nextCategory !== existing.category))
  const typeChanged = nextPreExp !== existing.preExp || nextBooster !== existing.booster
  const classificationReason = typeof body.classificationCorrectionReason === 'string' ? body.classificationCorrectionReason.trim() : ''
  if (classificationReason.length > 500) return res.status(400).json({ error: 'Correction reason must be 500 characters or fewer.' })
  if (body.category === 'III' && !body.booster && !body.preExp && !existing.booster) body.rig = body.rig || 'ERIG'
  const becomingBooster = body.booster === true
  const becomingPreExp = nextPreExp && !existing.preExp
  const leavingBooster = body.booster === false && existing.booster
  if (!body.preExp && (becomingBooster || (existing.booster && !leavingBooster))) {
    body.rig = ''
    body.erig = blankErig
  }
  if (becomingBooster) body.billing = 'Walk-in'
  if (leavingBooster) {
    const paid = await prisma.payment.findFirst({ where: { encounterId: existing.id, status: 'Paid', amount: { gt: 0 } } })
    if (!paid) {
      const [patient, branchRow] = await Promise.all([
        prisma.patient.findUnique({ where: { id: existing.patientId } }),
        prisma.branch.findUnique({ where: { name: existing.branch } })
      ])
      body.billing = patient?.philhealth
        ? (branchRow?.accreditation === 'Accredited' ? 'PhilHealth' : 'Walk-in')
        : 'Walk-in'
    }
  }
  if (nextPreExp) body.billing = 'Walk-in'
  if (body.preExp) {
    body.rig = ''
    body.animal = ''
    body.animalOther = ''
    body.biteType = ''
    body.pet = null
    body.vaccinated = null
    body.stray = null
    body.owned = null
    body.owner = ''
    body.biteDate = ''
    body.biteTime = ''
    body.side = ''
    body.site = ''
    body.bodyView = ''
    body.complaintRegions = []
    body.place = ''
    body.washed = null
    body.tandok = null
    body.wound = []
    body.category = ''
    body.pepEligible = false
    body.animalStatus = ''
    body.tt = blankTt
    body.erig = blankErig
  } else if (body.category === 'I') {
    body.pepEligible = false
  } else if ((body.category === 'II' || body.category === 'III') && body.pepEligible == null) {
    body.pepEligible = true
  }
  // Preserve previously recorded exposure and treatment details when correcting
  // the treatment type; they are hidden in the PrEP form, not erased.
  if (nextPreExp && existing.rer) {
    for (const key of ['animal','animalOther','biteType','pet','vaccinated','stray','owned','owner','biteDate','biteTime','side','site','bodyView','complaintRegions','place','washed','tandok','wound','rig','tt','erig']) delete body[key]
  }
  if (nextBooster && existing.rer) {
    delete body.rig
    delete body.erig
  }
  if (nextCategory === 'II' && !nextBooster && !nextPreExp) {
    if (existing.billing !== 'Walk-in') {
      const paid = await prisma.payment.findFirst({ where: { encounterId: existing.id, status: 'Paid' } })
      if (paid) return res.status(409).json({ error: 'This case has a recorded payment. Review billing before changing it to Category II.' })
    }
    body.billing = 'Walk-in'
  } else if (nextCategory === 'III' && (existing.category === 'II' || existing.preExp) && !nextBooster && !nextPreExp && existing.billing === 'Walk-in') {
    const [paid, patient, branchRow] = await Promise.all([
      prisma.payment.findFirst({ where: { encounterId: existing.id, status: 'Paid' } }),
      prisma.patient.findUnique({ where: { id: existing.patientId } }),
      prisma.branch.findUnique({ where: { name: existing.branch } })
    ])
    if (!paid && patient?.philhealth) body.billing = branchRow?.accreditation === 'Accredited' ? 'PhilHealth' : 'Walk-in'
  }
  // A clinical edit must not silently release a referral from billing hold.
  if (existing.billing === PHILHEALTH_VERIFICATION_PENDING) body.billing = PHILHEALTH_VERIFICATION_PENDING
  const nextBilling = typeof body.billing === 'string' ? body.billing : existing.billing
  if (nextCategory === 'III' && !nextBooster && !nextPreExp && (nextBilling === 'PhilHealth' || nextBilling === 'For PhilHealth')) {
    const patient = await prisma.patient.findUnique({ where: { id: existing.patientId }, select: { philhealth: true } })
    if (!patient?.philhealth) return res.status(400).json({ error: 'Confirm PhilHealth membership in the patient record first.' })
  }
  if (missingRequiredConsent(existing.consentSignature, body.consentSignature, body.rer === true)) return res.status(400).json({ error: 'Patient or guardian consent signature is required to save the RER.' })
  // Signature is captured once for this admission; subsequent edits cannot replace it.
  if (body.consentSignature != null && body.consentSignature !== '' && body.consentSignature !== existing.consentSignature) {
    if (existing.consentSignature) return res.status(409).json({ error: 'A signature is already saved for this admission.' })
    const signature = body.consentSignature
    if (typeof signature !== 'string' || signature.length > 350000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(signature)) {
      return res.status(400).json({ error: 'A valid PNG signature is required.' })
    }
    const bytes = Buffer.from(signature.slice('data:image/png;base64,'.length), 'base64')
    if (bytes.length < 100 || bytes.length > 250000 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      return res.status(400).json({ error: 'A valid PNG signature is required.' })
    }
    if (typeof body.consentBy !== 'string' || !body.consentBy.trim()) {
      return res.status(400).json({ error: 'Enter the signer name.' })
    }
  }
  if (existing.consentSignature && (body.consent === false || ('consentBy' in body && body.consentBy !== existing.consentBy))) {
    return res.status(409).json({ error: 'The signer and signed status cannot be changed after capture.' })
  }
  const signatureToSave = !existing.consentSignature && typeof body.consentSignature === 'string' && body.consentSignature
    ? body.consentSignature : null
  const doctorSignatureToSave = !existing.doctorSignature && typeof body.doctorSignature === 'string' && body.doctorSignature
    ? body.doctorSignature : null
  const savedDoctorSignatureId = typeof body.savedDoctorSignatureId === 'string' ? body.savedDoctorSignatureId : ''
  const savedDoctorSignatureVersion = typeof body.savedDoctorSignatureVersion === 'string' ? body.savedDoctorSignatureVersion : ''
  if (savedDoctorSignatureId && (doctorSignatureToSave || existing.doctorSignature)) return res.status(409).json({ error: 'Use the signature replacement controls for a saved doctor signature.' })
  if (savedDoctorSignatureId && (typeof body.doctor !== 'string' || !body.doctor.trim())) return res.status(400).json({ error: 'Select the doctor name.' })
  if (body.doctorSignature && body.doctorSignature !== existing.doctorSignature) {
    if (existing.doctorSignature) return res.status(409).json({ error: 'A doctor signature is already saved for this admission.' })
    const signature = body.doctorSignature
    if (typeof signature !== 'string' || signature.length > 350000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(signature))
      return res.status(400).json({ error: 'A valid PNG signature is required.' })
    const bytes = Buffer.from(signature.slice('data:image/png;base64,'.length), 'base64')
    if (bytes.length < 100 || bytes.length > 250000 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      return res.status(400).json({ error: 'A valid PNG signature is required.' })
    if (typeof body.doctor !== 'string' || !body.doctor.trim())
      return res.status(400).json({ error: 'Enter the doctor name.' })
    if (body.doctorSignatureMethod !== 'upload' && body.doctorSignatureMethod !== 'pen')
      return res.status(400).json({ error: 'Select a valid signature method.' })
  }
  if (existing.doctorSignature && 'doctor' in body && body.doctor !== existing.doctor)
    return res.status(409).json({ error: 'The doctor name cannot be changed after a signature is saved.' })
  const allowed = [
    'chief' , 'animal', 'animalOther', 'biteType', 'pet', 'vaccinated', 'stray', 'owned', 'owner',
    'biteDate', 'biteTime', 'side', 'site', 'bodyView', 'complaintRegions', 'place', 'washed', 'tandok', 'wound', 'category',
    'booster', 'preExp', 'vaccine', 'brand', 'regimen', 'history', 'bp', 'weight', 'temp',
    'consent', 'consentBy', 'tt', 'rig', 'erig', 'pepEligible', 'animalStatus', 'progress',
    'doctor', 'rer', 'billing'
  ]
  const data: Record<string, unknown> = {}
  for (const k of allowed) if (k in body) data[k] = body[k]
  if (day0Selection || becomingBooster || becomingPreExp) data.day0BillingMode = 'recorded'
  // The browser may request reuse, but only the server can attach the saved signature and metadata.
  const refusalEvents: Array<{ kind: TreatmentKind; signer: string; time: string; reason: string }> = []
  for (const kind of ['tt', 'erig'] as TreatmentKind[]) {
    if (!(kind in data)) continue
    const incoming = data[kind]
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return res.status(400).json({ error: 'Invalid treatment details.' })
    const previous = (existing[kind] || {}) as Record<string, unknown>
    const input = { ...(incoming as Record<string, unknown>) }
    for (const key of ['refusalSignature','refusalSigner','refusalSignedAt','refusalRecordedBy','refusalRecordedByName']) delete input[key]
    const reason = typeof input.refusalReason === 'string' ? input.refusalReason.trim() : ''
    if (reason.length > 500) return res.status(400).json({ error: 'Refusal reason must be 500 characters or fewer.' })
    input.refusalReason = reason
    if (kind === 'tt') {
      if (['given', 'refused', 'withPrevious'].filter(key => input[key] === true).length > 1 && treatmentChanged('tt', previous, input)) return res.status(400).json({ error: 'Choose only one: Given, Refused or With Previous for TT.' })
      const remarks = typeof input.previousRemarks === 'string' ? input.previousRemarks.trim() : ''
      if (remarks.length > 500) return res.status(400).json({ error: 'Previous TT remarks must be 500 characters or fewer.' })
      input.previousRemarks = remarks
      if (input.withPrevious === true && !remarks && (previous.withPrevious !== true || treatmentChanged('tt', previous, input))) return res.status(400).json({ error: 'Enter remarks for the previous TT.' })
    }
    if (input.refused === true && (previous.refused !== true || (!previous.refusalSignature && body[kind + 'RefusalConfirmed'] === true))) {
      if (body[kind + 'RefusalConfirmed'] !== true) return res.status(400).json({ error: 'Confirm the patient or guardian authorizes signature reuse for ' + kind.toUpperCase() + ' refusal.' })
      const signature = existing.consentSignature || signatureToSave
      const signer = existing.consentBy || (typeof body.consentBy === 'string' ? body.consentBy.trim() : '')
      if (!signature || !signer) return res.status(400).json({ error: 'A saved patient or guardian signature and name are required for refusal.' })
      const time = new Date().toISOString()
      Object.assign(input, { refusalSignature: signature, refusalSigner: signer, refusalSignedAt: time, refusalRecordedBy: req.user!.id, refusalRecordedByName: req.user!.name })
      refusalEvents.push({ kind, signer, time, reason })
    } else if (input.refused === true && previous.refused === true) {
      for (const key of ['refusalSignature','refusalSigner','refusalSignedAt','refusalRecordedBy','refusalRecordedByName']) if (previous[key] != null) input[key] = previous[key]
    }
    data[kind] = input
  }
  const corrections = (['tt', 'erig'] as TreatmentKind[]).filter(kind => kind in data && treatmentRecorded(kind, existing[kind]) && treatmentChanged(kind, existing[kind], data[kind]))
  const correctionReason = typeof body.treatmentCorrectionReason === 'string' ? body.treatmentCorrectionReason.trim() : ''
  if (corrections.length && !['Admin', 'Superadmin', 'Nurse'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a Nurse, Admin or Superadmin can correct saved TT or ERIG details.' })
  if (corrections.length && (!correctionReason || correctionReason.length > 500)) return res.status(400).json({ error: 'Enter a correction reason of up to 500 characters.' })
  const pendingDay0SignerId=typeof body.pendingDay0SignerId==='string'?body.pendingDay0SignerId:''
  const pendingDay0Vaccinator=typeof body.pendingDay0Vaccinator==='string'?body.pendingDay0Vaccinator:''
  const pendingDay0SignerVersion=typeof body.pendingDay0SignerVersion==='string'?body.pendingDay0SignerVersion:''
  if(pendingDay0SignerId&&!pendingDay0Vaccinator)return res.status(400).json({error:'Select the Day 0 vaccinator.'})
  if (signatureToSave) {
    data.consent = true
    data.consentSignature = signatureToSave
    data.consentSignedAt = new Date()
    data.consentRecordedBy = req.user!.id
  }
  if (doctorSignatureToSave) {
    data.doctorSignature = doctorSignatureToSave
    data.doctorSignatureMethod = body.doctorSignatureMethod
    data.doctorSignedAt = new Date()
    data.doctorRecordedBy = req.user!.id
  }
  const prevTt = (existing.tt || {}) as { given?: boolean; refused?: boolean }
  const nextTt = ('tt' in data ? data.tt : prevTt) as { given?: boolean; refused?: boolean; withPrevious?: boolean }
  const firstTt = !!nextTt.given && !prevTt.given && !nextTt.refused
  const reverseTt = corrections.includes('tt') && prevTt.given === true && nextTt.given !== true
  if (reverseTt && !nextTt.withPrevious && !nextTt.refused) return res.status(400).json({ error: 'Choose With Previous or Refused to correct a recorded TT dose.' })
  const servicing = servicingBranch(existing)
  try {
    const result = await prisma.$transaction(async tx => {
      let externalDose: Awaited<ReturnType<typeof tx.dose.findFirst>> = null
      const legacyPrepBilling = existing.preExp && nextPreExp && existing.billing !== 'Walk-in'
      if (classificationChanged || (becomingBooster && !existing.booster) || becomingPreExp || legacyPrepBilling) {
        const linked = [existing.id, existing.continuedFromEncounterId, existing.receivingEncounterId].filter(Boolean) as string[]
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (existing.continuedFromEncounterId || existing.id)}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (existing.continuedFromEncounterId || existing.id)}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rer-payment:' + existing.id}))`
        const current = await tx.encounter.findUniqueOrThrow({ where: { id: existing.id }, select: { category: true, booster: true, preExp: true, billing: true, rer: true } })
        if (current.category !== existing.category || current.booster !== existing.booster || current.preExp !== existing.preExp || current.billing !== existing.billing || current.rer !== existing.rer) throw new Error('Treatment details changed. Reload and try again.')
        if (legacyPrepBilling && await tx.dose.findFirst({ where: { encounterId: { in: linked } }, select: { id: true } })) {
          throw new Error('Recorded doses need clinical review before changing PrEP billing to Walk-in.')
        }
        const protectedBill = await tx.payment.findFirst({ where: { encounterId: { in: linked }, OR: [{ status: { in: ['Paid', 'Review'] } }, { claimValueCentavos: { gt: 0 } }] }, select: { id: true } })
        if (protectedBill) throw new Error('Existing payment or PhilHealth claim value requires Admin review before changing treatment type.')
        if (classificationChanged) {
          const priorDoses = await tx.dose.findMany({ where: { encounterId: { in: linked } }, select: { day: true, dose: true } })
          if (priorDoses.length && !['Nurse', 'Admin', 'Superadmin'].includes(req.user!.role)) throw new Error('Only a Nurse, Admin or Superadmin can correct classification after a recorded dose.')
          if (priorDoses.length && !classificationReason) throw new Error('Enter a reason for the classification correction.')
          if (typeChanged && priorDoses.some(d => d.day !== 'D0' || (d.dose === FOUR_SITE_ID && !nextBooster))) throw new Error('Recorded doses need clinical review before changing treatment type.')
        }
      }
      if ('tt' in data) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (existing.continuedFromEncounterId || existing.id)}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rer-payment:' + existing.id}))`
        const current = await tx.encounter.findUniqueOrThrow({ where: { id: existing.id } })
        if (treatmentChanged('tt', existing.tt, current.tt)) throw new Error('Treatment details changed. Reload and try again.')
      }
      if (day0Selection) {
        const linked = [existing.id, existing.continuedFromEncounterId, existing.receivingEncounterId].filter(Boolean) as string[]
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (existing.continuedFromEncounterId || existing.id)}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (existing.continuedFromEncounterId || existing.id)}))`
        const prior = await tx.dose.findFirst({ where: { encounterId: { in: linked }, day: 'D0' } })
        if (prior) throw new Error('Day 0 already has a record. Reload and try again.')
        if (day0Selection !== 'local') {
          const bills = await tx.payment.findMany({ where: { encounterId: existing.id, OR: [{ followUpDay: 'D0' }, { followUpDay: null }] } })
          if (bills.some(p => p.classification === 'Walk-in' && isBoosterVaccineLine(p.service) && p.status !== 'Pending')) throw new Error('Day 0 has a paid or review bill. Ask Admin to review it first.')
        }
        if (day0Selection === 'external' && externalInput) {
          externalDose = await tx.dose.create({ data: { id: existing.id + '-D0', encounterId: existing.id, day: 'D0', date: String(externalInput.date), time: '', dose: '', side: '', brand: '', batch: '', route: '', advised: '', animalStatus: '', vaccinator: '', branch: servicingBranch(existing), externalFacility: String(externalInput.facility).trim(), externalSource: 'Patient-reported', externalRemarks: String(externalInput.remarks || '').trim(), recordedBy: req.user!.id } })
          await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: 'External dose recorded', record: existing.registry + ' · D0', branch: servicingBranch(existing), oldValue: '', newValue: JSON.stringify({ date: externalInput.date, facility: externalInput.facility, source: 'Patient-reported', remarks: externalInput.remarks }), time: clinicDate(), device: req.userAgent } })
        }
      }
      if (refusalEvents.length) {
        await tx.$queryRaw`SELECT id FROM "Encounter" WHERE id = ${existing.id} FOR UPDATE`
        const current = await tx.encounter.findUniqueOrThrow({ where: { id: existing.id } })
        if (current.consentSignature !== existing.consentSignature || current.consentBy !== existing.consentBy || refusalEvents.some(event => treatmentChanged(event.kind, existing[event.kind], current[event.kind]))) throw new Error('Treatment details changed. Reload and try again.')
      }
      if (corrections.length) {
        const current = await tx.encounter.findUniqueOrThrow({ where: { id: existing.id } })
        if (corrections.some(kind => treatmentChanged(kind, existing[kind], current[kind]))) throw new Error('Treatment details changed. Reload and try again.')
      }
      if('pendingDay0SignerId' in body){if(pendingDay0SignerId)await resolveStaffSignature(tx,pendingDay0SignerId,'Nurse',pendingDay0Vaccinator,servicing,pendingDay0SignerVersion);data.pendingDay0SignerId=pendingDay0SignerId||null;data.pendingDay0Vaccinator=pendingDay0SignerId?pendingDay0Vaccinator:null;data.pendingDay0SignerVersion=pendingDay0SignerId?pendingDay0SignerVersion:null}
      if (savedDoctorSignatureId) {
        const signer=await resolveStaffSignature(tx,savedDoctorSignatureId,'Doctor',String(body.doctor),servicing,savedDoctorSignatureVersion)
        data.doctorSignature=signer.image;data.doctorSignatureMethod=signer.method;data.doctorSignedAt=new Date();data.doctorRecordedBy=req.user!.id
        await auditSavedSignatureUse(tx,req.user!,savedDoctorSignatureId,existing.registry+' · Doctor',servicing,req.userAgent)
      }
      let line: InventoryLine | null = null
      let movement: Movement | null = null
      if (firstTt) {
        const consumed = await applyConsume(tx, 'Tetanus Toxoid', servicing, 1)
        if ('error' in consumed) throw new Error(consumed.error)
        line = consumed.line
        movement = await tx.movement.create({
          data: {
            id: await nextId(tx.movement, 'MOV-', 4),
            date: clinicDate(),
            time: new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' }),
            by: req.user!.name,
            shift: consumed.line.shift,
            item: 'Tetanus Toxoid',
            branch: servicing,
            type: 'Stock Out · treatment',
            qty: consumed.vials,
            uses: 1,
            stockLineId: consumed.line.id,
            batch: consumed.line.batch,
            ref: existing.registry,
            reason: 'Treatment usage'
          }
        })
      }
      if (reverseTt) {
        const related = [existing.id, existing.continuedFromEncounterId, existing.receivingEncounterId].filter(Boolean) as string[]
        const bills = await tx.payment.findMany({
          where: { encounterId: { in: related }, service: 'Tetanus Toxoid' }
        })
        const unconfirmedPackageLines = bills.filter(bill =>
          bill.encounterId === existing.id && bill.status === 'Not billed' && bill.amount === 0 &&
          bill.classification === 'PhilHealth' && bill.method === 'PhilHealth' &&
          ['', '—'].includes(bill.reference) && bill.remarks.endsWith('PhilHealth package value, claim not confirmed')
        )
        const protectedBill = bills.find(bill => !unconfirmedPackageLines.includes(bill) &&
          (['Paid', 'Review'].includes(bill.status) || (bill.claimValueCentavos || 0) > 0 ||
            (bill.status === 'Pending' && bill.amount !== 300)))
        if (protectedBill) throw new Error('TT correction requires Admin billing review for the existing TT charge.')
        const history = await tx.movement.findMany({
          where: { ref: existing.registry, item: 'Tetanus Toxoid', type: { in: ['Stock Out · treatment', 'Stock correction · TT reversal'] } }
        })
        const reversed = new Set(history.filter(row => row.type === 'Stock correction · TT reversal').map(row => row.reason.split('\n')[0]))
        const originals = history.filter(row => row.type === 'Stock Out · treatment' && row.qty === 1 && row.uses === 1 && !reversed.has(row.id))
        const original = originals[0]
        if (originals.length !== 1 || original.branch !== servicing) throw new Error('TT correction requires Admin inventory review to verify the original stock deduction.')
        const batches = await tx.inventoryLine.findMany({
          where: { branch: original.branch, item: original.item, batch: original.batch, ...(original.stockLineId ? { id: original.stockLineId } : {}) },
          select: { id: true }
        })
        if (batches.length !== 1) throw new Error('TT correction requires Admin inventory review to verify the original batch.')
        const stockId = batches[0].id
        await tx.$queryRaw`SELECT id FROM "InventoryLine" WHERE id = ${stockId} FOR UPDATE`
        const stock = await tx.inventoryLine.findUniqueOrThrow({ where: { id: stockId } })
        if (stock.batch !== original.batch || stock.branch !== original.branch || stock.item !== original.item) throw new Error('Stock changed. Reload and try again.')
        const sameShift = stock.date === original.date && stock.shift === original.shift && stock.date === clinicDate()
        line = await tx.inventoryLine.update({
          where: { id: stockId },
          data: { stock: { increment: 1 }, ...(sameShift && stock.used > 0 ? { used: { decrement: 1 } } : {}) }
        })
        movement = await tx.movement.create({ data: {
          id: 'TTR-' + original.id, stockLineId: stockId, date: clinicDate(), time: clinicTime(),
          by: req.user!.name, shift: line.shift, item: line.item, branch: line.branch,
          type: 'Stock correction · TT reversal', qty: 1, batch: line.batch,
          ref: existing.registry, reason: original.id + '\n' + correctionReason
        } })
        await tx.auditLog.create({ data: {
          userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')',
          module: 'Inventory', action: 'Restored TT vial after treatment correction',
          record: existing.registry + ' · ' + original.id + ' · ' + line.batch,
          branch: line.branch, oldValue: String(stock.stock),
          newValue: JSON.stringify({ stock: line.stock, reason: correctionReason, movement: movement.id }),
          time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent
        } })
        for (const bill of unconfirmedPackageLines) {
          const removed = await tx.payment.deleteMany({ where: {
            id: bill.id, status: bill.status, amount: bill.amount, classification: bill.classification,
            method: bill.method, reference: bill.reference, remarks: bill.remarks,
            claimValueCentavos: bill.claimValueCentavos
          } })
          if (removed.count !== 1) throw new Error('TT correction requires Admin billing review because the TT billing entry changed.')
          await tx.auditLog.create({ data: {
            userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')',
            module: 'Payment', action: 'Removed unconfirmed TT package line after treatment correction',
            record: existing.registry + ' · ' + bill.id, branch: bill.branch,
            oldValue: JSON.stringify({ txn: bill.txn, service: bill.service, status: bill.status, claimValueCentavos: bill.claimValueCentavos }),
            newValue: correctionReason, time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent
          } })
        }
      }
      if (signatureToSave || doctorSignatureToSave || savedDoctorSignatureId) {
        const claimed = await tx.encounter.updateMany({ where: { id: existing.id, ...(signatureToSave ? { consentSignature: null } : {}), ...((doctorSignatureToSave || savedDoctorSignatureId) ? { doctorSignature: null } : {}) }, data })
        if (!claimed.count) throw new Error('A signature was already saved for this admission. Reload the record.')
      }
      const updated = signatureToSave || doctorSignatureToSave || savedDoctorSignatureId
        ? await tx.encounter.findUniqueOrThrow({ where: { id: existing.id } })
        : await tx.encounter.update({ where: { id: existing.id }, data })
      if (classificationChanged && classificationReason) await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'RER', action: 'Treatment classification corrected', record: existing.registry, branch: servicing, oldValue: JSON.stringify({ category: existing.category, booster: existing.booster, preExp: existing.preExp, billing: existing.billing }), newValue: JSON.stringify({ category: updated.category, booster: updated.booster, preExp: updated.preExp, billing: updated.billing, reason: classificationReason }), time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent } })
      for (const event of refusalEvents) await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: event.kind.toUpperCase() + ' refusal confirmed', record: existing.registry, branch: servicing, oldValue: 'Not refused', newValue: JSON.stringify({ signer: event.signer, confirmedAt: event.time, reason: event.reason, signature: 'Reused admission signature with confirmation' }), time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent } })
      for (const kind of corrections) await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: kind === 'tt' ? 'Corrected Tetanus Toxoid' : 'Corrected ERIG', record: existing.registry, branch: servicing, oldValue: JSON.stringify(treatmentSnapshot(kind, existing[kind])), newValue: JSON.stringify({ ...treatmentSnapshot(kind, updated[kind]), reason: correctionReason }), time: clinicDate() + ' · ' + new Date().toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }), device: req.userAgent } })
      const patient = await tx.patient.findUnique({ where: { id: updated.patientId } })
      const payments = await syncOpenBill(tx, existing, updated, patient?.name || '', classificationChanged || (becomingBooster && !existing.booster) || becomingPreExp)
      return { updated, line, movement, payments, externalDose }
    })
    await audit(req, { module: 'RER', action: 'RER saved for ' + result.updated.registry, record: result.updated.registry, branch: servicing })
    if (signatureToSave) await audit(req, { module: 'Consent', action: 'Admission signature recorded', record: result.updated.registry, branch: servicing })
    if (doctorSignatureToSave) await audit(req, { module: 'RER', action: 'Doctor signature recorded (' + body.doctorSignatureMethod + ')', record: result.updated.registry, branch: servicing })
    if (savedDoctorSignatureId) await audit(req, { module: 'RER', action: 'Saved doctor signature recorded · signer '+savedDoctorSignatureId, record: result.updated.registry, branch: servicing })
    const day0 = body.day0 as { given?: boolean; date?: string; dose?: string; time?: string; side?: string; vaccinator?: string; batch?: string; stockLineId?: string; animalStatus?: string; signature?: string; signatureMethod?: 'pen' | 'upload'; savedSignatureId?: string; savedSignatureVersion?: string } | undefined
    const vaccinator = String(day0?.vaccinator || body.vaccinator || '')
    const auto = day0?.given === true
      ? await autoDay0Extras(result.updated, req.user!.name, vaccinator, day0, req.user!.id)
      : {}
    if (auto.dose) {
      await audit(req, { module: 'Treatment', action: 'Day 0 recorded with RER · ' + result.updated.registry + (day0?.savedSignatureId?' · saved signer '+day0.savedSignatureId:''), record: result.updated.registry, branch: servicing })
    }
    res.json({
      ...encounterClient(result.updated),
      ...(result.line ? { line: inventoryClient(result.line), movement: movementClient(result.movement!) } : {}),
      payments: result.payments.map(paymentClient),
      ...(result.externalDose ? { dose: doseClient(result.externalDose) } : {}),
      ...auto
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to save'
    if (msg.startsWith('TT correction requires Admin')) return res.status(409).json({ error: msg })
    if (msg.startsWith('Stock changed') || msg.startsWith('No usable') || msg.startsWith('Insufficient') || msg.startsWith('The saved signature') || msg.startsWith('The selected') || msg.startsWith('Treatment details changed') || msg.startsWith('Day 0 already') || msg.startsWith('Day 0 has a paid') || msg.startsWith('The booster bill changed') || msg.startsWith('Existing payment or PhilHealth claim value') || msg.startsWith('Only a Nurse') || msg.startsWith('Enter a reason for the classification') || msg.startsWith('Recorded doses need clinical review')) return res.status(409).json({ error: msg })
    throw err
  }
})

const realDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})

clinicalRouter.get('/encounters/:id/animal-observations', requirePage('treatments'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  const ids = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  const rows = await prisma.animalObservation.findMany({ where: { encounterId: { in: ids } }, orderBy: [{ reportedDate: 'desc' }, { createdAt: 'desc' }] })
  res.json(rows)
})

clinicalRouter.post('/encounters/:id/animal-observations', requirePage('treatments'), async (req, res) => {
  const parsed = z.object({ status: z.enum(['Alive','Lost/Stray','Dead']), observedDate: realDate.nullable(), reportedDate: realDate, remarks: z.string().trim().max(500).default('') }).safeParse(req.body)
  if (!parsed.success || parsed.data.reportedDate > clinicDate() || (parsed.data.observedDate && parsed.data.observedDate > parsed.data.reportedDate)) return res.status(400).json({ error: 'Enter valid observation and report dates.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  if (!enc.rer || enc.preExp) return res.status(400).json({ error: 'Animal status is available for exposure cases.' })
  const row = await prisma.animalObservation.create({ data: { ...parsed.data, encounterId: enc.id, recordedBy: req.user!.name, branch: servicingBranch(enc) } })
  await audit(req, { module: 'Treatment', action: 'Animal status reported', record: enc.registry, newValue: parsed.data.status + ' · reported ' + parsed.data.reportedDate, branch: servicingBranch(enc) })
  res.json(row)
})

clinicalRouter.post('/encounters/:id/day14-workflow-review', requirePage('treatments'), async (req, res) => {
  const parsed = z.object({ clinician: z.string().trim().min(1).max(120), reason: z.string().trim().min(1).max(500) }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter the reviewing clinician and reason.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  const ids = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  const doses = await prisma.dose.findMany({ where: { encounterId: { in: ids } } })
  if (enc.day14Workflow !== 'legacy' || enc.regimen === 'IM' || enc.booster || enc.preExp || !enc.rer || !['Ongoing','Incomplete'].includes(caseInfo(enc, doses).status)) return res.status(409).json({ error: 'Only unresolved legacy PEP ID cases can be reviewed here.' })
  await prisma.$transaction(async tx => {
    await tx.encounter.updateMany({ where: { id: { in: ids } }, data: { day14Workflow: 'optional' } })
    await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name, module: 'Treatment', action: 'Day 14 workflow clinically reviewed', record: enc.registry, oldValue: 'legacy', newValue: 'Clinician: ' + parsed.data.clinician + ' · ' + parsed.data.reason, branch: servicingBranch(enc), time: clinicDate() + ' · ' + clinicTime(), device: req.get('user-agent')?.slice(0,180) || '' } })
  })
  const updated = await prisma.encounter.findUniqueOrThrow({ where: { id: enc.id } })
  res.json(encounterClient(updated))
})

const doseSchema = z.object({
  day: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().min(1),
  dose: z.string().min(1),
  side: z.enum(['L', 'R', 'L/R']),
  animalStatus: z.enum(['', 'Alive', 'Lost/Stray', 'Dead']),
  vaccinator: z.string().min(1),
  batch: z.string().optional().default(''),
  stockLineId: z.string().optional().default(''),
  signature: z.string().max(350000).optional(),
  signatureMethod: z.enum(['pen','upload']).optional(),
  savedSignatureId: z.string().min(1).max(200).optional(),
  savedSignatureVersion: z.string().min(1).max(100).optional()
})

clinicalRouter.get('/encounters/:id/external-dose-plans', requirePage('treatments'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  const plans = await prisma.$queryRaw<Array<{day:string;date:string;facility:string;remarks:string}>>`SELECT "day", "date", "facility", "remarks" FROM "ExternalDosePlan" WHERE "encounterId" = ${enc.id} ORDER BY "date"`
  return res.json(plans)
})

clinicalRouter.post('/encounters/:id/external-dose-plans/:day', requirePage('treatments'), async (req, res) => {
  const parsed = z.object({ date: realDate, facility: z.string().trim().min(1).max(200), remarks: z.string().trim().max(500).default('') }).strict().safeParse(req.body)
  if (!parsed.success || parsed.data.date <= clinicDate()) return res.status(400).json({ error: 'A scheduled dose must have a future date and facility.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (!enc.rer || enc.remark === 'Transferred' || enc.preExp || enc.booster || enc.died || enc.category === 'I' || !enc.pepEligible) return res.status(409).json({ error: 'Select an active PEP treatment.' })
  const day = req.params.day
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
      const doses = await tx.dose.findMany({ where: { encounterId: { in: linked } } })
      const days = protocolOf(enc, doses).days
      const index = days.findIndex(([d]) => d === day)
      if (index < 0 || doses.some(d => d.day === day)) throw new Error('This dose cannot be scheduled because it is invalid or already recorded.')
      const previous = index ? doses.find(d => d.day === days[index-1][0]) : null
      if (index && !previous) throw new Error('Record the previous dose first.')
      await tx.$executeRaw`INSERT INTO "ExternalDosePlan" ("encounterId", "day", "date", "facility", "remarks", "recordedBy") VALUES (${enc.id}, ${day}, ${parsed.data.date}, ${parsed.data.facility}, ${parsed.data.remarks}, ${req.user!.id}) ON CONFLICT ("encounterId", "day") DO UPDATE SET "date"=EXCLUDED."date", "facility"=EXCLUDED."facility", "remarks"=EXCLUDED."remarks", "recordedBy"=EXCLUDED."recordedBy"`
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name, module: 'Treatment', action: 'External dose scheduled (not given)', record: enc.registry + ' · ' + day, branch: servicingBranch(enc), oldValue: '', newValue: JSON.stringify(parsed.data), time: clinicDate(), device: req.userAgent } })
    })
    return res.json({day, ...parsed.data})
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to schedule external dose.'
    if (/^(This dose|Record the previous)/.test(message)) return res.status(409).json({error:message})
    throw error
  }
})

clinicalRouter.delete('/encounters/:id/external-dose-plans/:day', requirePage('treatments'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only.' })
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
    const old = await tx.$queryRaw<Array<{date:string;facility:string;remarks:string}>>`SELECT "date", "facility", "remarks" FROM "ExternalDosePlan" WHERE "encounterId"=${enc.id} AND "day"=${req.params.day}`
    await tx.$executeRaw`DELETE FROM "ExternalDosePlan" WHERE "encounterId"=${enc.id} AND "day"=${req.params.day}`
    if (old.length) await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name, module: 'Treatment', action: 'External dose schedule cancelled', record: enc.registry + ' · ' + req.params.day, branch: servicingBranch(enc), oldValue: JSON.stringify(old[0]), newValue: '', time: clinicDate(), device: req.userAgent } })
  })
  return res.json({ok:true})
})

clinicalRouter.post('/encounters/:id/external-dose', requirePage('treatments'), async (req, res) => {
  const parsed = z.object({ day: z.enum(['D0','D3','D7','D14','D28']), date: realDate, facility: z.string().trim().min(1).max(200), remarks: z.string().trim().max(500).default('') }).strict().safeParse(req.body)
  if (!parsed.success || parsed.data.date > clinicDate()) return res.status(400).json({ error: 'Enter a valid date and facility name.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id }, include: { patient: true } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (!enc.rer || enc.remark === 'Transferred' || enc.preExp || enc.booster || enc.died || enc.category === 'I' || !enc.pepEligible) return res.status(409).json({ error: 'Select an active PEP treatment with a saved RER.' })
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  const root = enc.continuedFromEncounterId || enc.id
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + root}))`
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + root}))`
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rer-payment:' + enc.id}))`
      const doses = await tx.dose.findMany({ where: { encounterId: { in: linked } } })
      if (doses.some(d => d.day === parsed.data.day)) throw new Error('This dose already has a record.')
      const days = protocolOf(enc, doses).days
      const index = days.findIndex(([day]) => day === parsed.data.day)
      if (index < 0) throw new Error('This dose is not part of the treatment schedule.')
      const previous = index ? doses.find(d => d.day === days[index - 1][0]) : null
      if (index && !previous) throw new Error('Record the previous dose first.')
      if (previous && parsed.data.date < previous.date) throw new Error('The dose date cannot be earlier than the previous dose.')
      const relevant = await tx.payment.findMany({ where: { encounterId: { in: linked }, ...(parsed.data.day === 'D0' ? { OR: [{ followUpDay: 'D0' }, { followUpDay: null }] } : { followUpDay: parsed.data.day }) } })
      const bills = relevant.filter(p => isBoosterVaccineLine(p.service) && p.classification === 'Walk-in')
      if (bills.some(p => p.status !== 'Pending')) throw new Error('This dose has a paid or review bill. Ask Admin to review it before recording an external dose.')
      const dose = await tx.dose.create({ data: { id: enc.id + '-' + parsed.data.day, encounterId: enc.id, day: parsed.data.day, date: parsed.data.date, time: '', dose: '', side: '', brand: '', batch: '', route: '', advised: '', animalStatus: '', vaccinator: '', branch: servicingBranch(enc), externalFacility: parsed.data.facility, externalSource: 'Patient-reported', externalRemarks: parsed.data.remarks, recordedBy: req.user!.id } })
      await tx.$executeRaw`DELETE FROM "ExternalDosePlan" WHERE "encounterId" IN (${enc.id}, ${enc.continuedFromEncounterId || ''}, ${enc.receivingEncounterId || ''}) AND "day" = ${parsed.data.day}`
      if (bills.length) await tx.payment.deleteMany({ where: { id: { in: bills.map(p => p.id) }, status: 'Pending' } })
      const payments = await tx.payment.findMany({ where: { encounterId: enc.id } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: 'External dose recorded', record: enc.registry + ' · ' + parsed.data.day, branch: servicingBranch(enc), oldValue: '', newValue: JSON.stringify({ date: parsed.data.date, facility: parsed.data.facility, source: 'Patient-reported', remarks: parsed.data.remarks }), time: clinicDate(), device: req.userAgent } })
      return { dose, payments, removedPaymentIds: bills.map(p => p.id) }
    })
    return res.json({ dose: doseClient(result.dose), payments: result.payments.map(paymentClient), removedPaymentIds: result.removedPaymentIds })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to record external dose.'
    if (/^(This dose|Record the previous|The dose date)/.test(message)) return res.status(409).json({ error: message })
    throw error
  }
})

clinicalRouter.patch('/encounters/:id/external-dose/:day', requirePage('treatments'), async (req, res) => {
  const parsed = z.object({ date: realDate, facility: z.string().trim().min(1).max(200), remarks: z.string().trim().max(500).default(''), reason: z.string().trim().min(1).max(500) }).strict().safeParse(req.body)
  if (!parsed.success || parsed.data.date > clinicDate()) return res.status(400).json({ error: 'Enter a valid date, facility and correction reason.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only.' })
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  try {
    const updated = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
      const doses = await tx.dose.findMany({ where: { encounterId: { in: linked } } })
      const existing = doses.find(d => d.encounterId === enc.id && d.day === req.params.day && d.externalFacility)
      if (!existing) throw new Error('External dose record not found.')
      if (existing.day === 'D0' && doses.some(d => d.day === 'D3')) throw new Error('Day 0 is locked because Day 3 has been recorded.')
      if (caseInfo(enc, doses).status === 'Complete' && !['Admin','Superadmin','Nurse'].includes(req.user!.role)) throw new Error('Only a Nurse, Admin or Superadmin can correct a completed treatment.')
      const days = protocolOf(enc, doses).days.map(([day]) => day), idx = days.indexOf(existing.day)
      const before = idx > 0 ? doses.find(d => d.day === days[idx-1]) : null
      const after = idx >= 0 ? days.slice(idx+1).map(day=>doses.find(d=>d.day===day)).find(Boolean) : null
      if ((before && parsed.data.date < before.date) || (after && parsed.data.date > after.date)) throw new Error('The corrected date must remain in dose order.')
      const result = await tx.dose.update({ where: { id: existing.id }, data: { date: parsed.data.date, externalFacility: parsed.data.facility, externalRemarks: parsed.data.remarks } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: 'External dose corrected', record: enc.registry + ' · ' + existing.day, branch: servicingBranch(enc), oldValue: JSON.stringify({ date: existing.date, facility: existing.externalFacility, remarks: existing.externalRemarks }), newValue: JSON.stringify({ date: parsed.data.date, facility: parsed.data.facility, remarks: parsed.data.remarks, reason: parsed.data.reason }), time: clinicDate(), device: req.userAgent } })
      return result
    })
    return res.json(doseClient(updated))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to correct external dose.'
    if (message.startsWith('Only a Nurse')) return res.status(403).json({ error: message })
    if (/^(External dose|Day 0|The corrected)/.test(message)) return res.status(409).json({ error: message })
    throw error
  }
})

clinicalRouter.post('/encounters/:id/followup-payment', requirePage('payments'), async (req, res) => {
  const parsed = z.object({ day: z.enum(['D3', 'D7', 'D14', 'D21', 'D28']), priceCentavos: z.number().int().positive().max(100000000), extras: z.array(z.object({ service: z.enum(['Tetanus Toxoid','ERIG (serum)']), priceCentavos: z.number().int().positive().max(100000000), pendingPaymentId: z.string().min(1).optional(), expectedAmountCentavos: z.number().int().nonnegative().optional() })).max(2).default([]), reason: z.string().trim().max(500).default(''), reference: z.string().trim().max(120).default(''), method: z.enum(['Cash','GCash','Bank transfer']).default('Cash'), discountType: z.enum(['Senior','PWD']).optional() }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid follow-up dose and price.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id }, include: { patient: true } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (!enc.rer || enc.remark === 'Transferred' || enc.billing !== 'Walk-in') return res.status(400).json({ error: 'Select an active cash follow-up case.' })
  const service = boosterServiceForBrand(enc.brand) || 'Anti-rabies vaccine'
  const defaultPrice = service === 'Speeda' ? 150000 : 75000
  if (new Set(parsed.data.extras.map(item => item.service)).size !== parsed.data.extras.length) return res.status(400).json({ error: 'Each additional service can only be selected once.' })
  if ((parsed.data.priceCentavos !== defaultPrice || parsed.data.extras.some(item => item.priceCentavos !== SERVICE_PRICES[item.service] * 100)) && !parsed.data.reason) return res.status(400).json({ error: 'Enter a reason for the price change.' })
  if (enc.booster && parsed.data.extras.some(item => item.service === 'ERIG (serum)')) return res.status(400).json({ error: 'ERIG cannot be added to a booster bill.' })
  if (parsed.data.discountType === 'Senior' && !enc.patient.senior || parsed.data.discountType === 'PWD' && !enc.patient.pwd) return res.status(400).json({ error: 'Verify the patient discount eligibility first.' })
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  const root = enc.continuedFromEncounterId || enc.id
  try {
    const row = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + root}))`
      const doses = await tx.dose.findMany({ where: { encounterId: { in: linked } } })
      if (doses.some(d => d.day === parsed.data.day && d.externalFacility)) throw new Error('This dose was recorded at another facility and has no local charge.')
      const existing = await tx.payment.findFirst({ where: { encounterId: { in: linked }, followUpDay: parsed.data.day } })
      const optionalExtra = !enc.preExp && !enc.booster && enc.regimen !== 'IM' && parsed.data.day === 'D28' && ['D0','D3','D7'].every(day => doses.some(d => d.day === day))
      if (!existing && !optionalExtra && caseInfo(enc, doses).next?.day !== parsed.data.day) throw new Error('Select the next scheduled follow-up dose.')
      if (existing && existing.status !== 'Pending') throw new Error('A payment for this dose already exists or requires Admin review.')
      const pendingExtras = existing?.txn ? await tx.payment.findMany({ where: { encounterId: existing.encounterId, txn: existing.txn, id: { not: existing.id }, status: 'Pending' } }) : []
      if (pendingExtras.some(p => !parsed.data.extras.some(item => item.pendingPaymentId === p.id))) throw new Error('The pending transaction changed. Reload and review all services before collecting.')
      if (parsed.data.extras.length) {
        const prior = await tx.payment.findMany({ where: { encounterId: { in: linked }, service: { in: parsed.data.extras.map(item => item.service) }, status: { in: ['Pending', 'Paid', 'Review'] }, amount: { gt: 0 } } })
        for (const item of parsed.data.extras) {
          const matches = prior.filter(p => p.service === item.service)
          const target = item.pendingPaymentId && pendingExtras.find(p => p.id === item.pendingPaymentId && p.service === item.service)
          if (item.pendingPaymentId && (!target || item.expectedAmountCentavos == null || Math.round(Number(target.amount) * 100) !== item.expectedAmountCentavos)) throw new Error('The pending transaction changed. Reload and review all services before collecting.')
          if (matches.some(p => !target || p.id !== target.id)) throw new Error('A selected service already has a pending or paid bill. Review it before collecting again.')
        }
      }

      if (!existing) {
        const legacy = await tx.payment.findMany({ where: { encounterId: { in: linked }, followUpDay: null, status: 'Paid', classification: 'Walk-in', amount: { gt: 0 } }, select: { service: true } })
        if (legacy.some(row => isBoosterVaccineLine(row.service))) throw new Error('An older ARV payment is not linked to a dose. Ask an administrator to review it before collecting.')
      }
      const discount = parsed.data.discountType ? Math.round(parsed.data.priceCentavos * 0.2) : 0
      const date = clinicDate(), branch = servicingBranch(enc), txn = existing?.txn || await issueTxn(tx, branch, date)
      const fields = { amount: (parsed.data.priceCentavos - discount) / 100, unitPriceCentavos: parsed.data.priceCentavos, quantity: 1, discountType: parsed.data.discountType || null, discountCentavos: discount, method: parsed.data.method, reference: parsed.data.reference || '—', status: 'Paid', remarks: 'Follow-up · ' + parsed.data.day + (parsed.data.reason ? ' · Price reason: ' + parsed.data.reason : ''), date }
      const payment = existing ? await tx.payment.update({ where: { id: existing.id }, data: fields }) : await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), encounterId: enc.id, registry: enc.registry, patient: enc.patient.name, branch, service, classification: 'Walk-in', txn, followUpDay: parsed.data.day, ...fields } })
      const payments = [payment]
      let gross = parsed.data.priceCentavos
      for (const item of parsed.data.extras) {
        const itemDiscount = parsed.data.discountType ? Math.round((gross + item.priceCentavos) * 0.2) - Math.round(gross * 0.2) : 0
        gross += item.priceCentavos
        const extraFields = { ...fields, amount: (item.priceCentavos - itemDiscount) / 100, unitPriceCentavos: item.priceCentavos, discountCentavos: itemDiscount }
        if (item.pendingPaymentId) {
          const claimed = await tx.payment.updateMany({ where: { id: item.pendingPaymentId, encounterId: existing!.encounterId, txn, status: 'Pending', amount: item.expectedAmountCentavos! / 100 }, data: extraFields })
          if (!claimed.count) throw new Error('The pending transaction changed. Reload and review all services before collecting.')
          payments.push(await tx.payment.findUniqueOrThrow({ where: { id: item.pendingPaymentId } }))
        } else payments.push(await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), encounterId: enc.id, registry: enc.registry, patient: enc.patient.name, branch, service: item.service, classification: 'Walk-in', txn, ...extraFields } }))
      }
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Payment', action: 'Cash follow-up payment recorded', record: txn, branch, oldValue: '', newValue: parsed.data.day + ' · ' + payments.map(p => p.service + ': ' + p.amount).join(' · '), time: clinicDate(), device: req.userAgent } })
      return payments
    })
    return res.json({ payments: row.map(paymentClient) })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (message.startsWith('Select the next') || message.startsWith('A payment for this dose') || message.startsWith('An older ARV payment') || message.startsWith('A selected service') || message.startsWith('The pending transaction changed') || message.startsWith('This dose was recorded')) return res.status(409).json({ error: message })
    throw err
  }
})

clinicalRouter.post('/encounters/:id/followup-review', requirePage('payments'), async (req, res) => {
  if (!['Admin','Superadmin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only Admin or Superadmin can resolve billing review.' })
  const parsed = z.object({ day: z.enum(['D3','D7','D14','D21','D28']), resolution: z.enum(['unpaid','paid']), paymentId: z.string().optional(), reason: z.string().trim().min(1).max(500) }).safeParse(req.body)
  if (!parsed.success || (parsed.data.resolution === 'paid' && !parsed.data.paymentId)) return res.status(400).json({ error: 'Select a resolution and enter a reason.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  const linked = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (enc.continuedFromEncounterId || enc.id)}))`
      const review = await tx.payment.findFirst({ where: { encounterId: { in: linked }, followUpDay: parsed.data.day, status: 'Review' } })
      if (!review) throw new Error('This review has changed. Reload and try again.')
      let payment
      if (parsed.data.resolution === 'unpaid') payment = await tx.payment.update({ where: { id: review.id }, data: { status: 'Pending', remarks: 'Reviewed unpaid · ' + parsed.data.reason } })
      else {
        const old = await tx.payment.findFirst({ where: { id: parsed.data.paymentId, encounterId: { in: linked }, followUpDay: null, status: 'Paid', classification: 'Walk-in', amount: { gt: 0 } } })
        if (!old || !isBoosterVaccineLine(old.service) || await tx.refund.findFirst({ where: { payment: old.id, status: 'Refunded' } })) throw new Error('Select an eligible unlinked payment that has not been refunded.')
        await tx.payment.delete({ where: { id: review.id } })
        payment = await tx.payment.update({ where: { id: old.id }, data: { followUpDay: parsed.data.day } })
      }
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Payment', action: 'Follow-up billing reviewed', record: enc.registry + ' · ' + parsed.data.day, branch: servicingBranch(enc), oldValue: 'Review · ' + review.id, newValue: parsed.data.resolution + ' · ' + payment.id + ' · ' + parsed.data.reason, time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent } })
      return { payment, removedId: parsed.data.resolution === 'paid' ? review.id : '' }
    })
    return res.json({ payment: paymentClient(result.payment), removedId: result.removedId })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (message.startsWith('This review') || message.startsWith('Select an eligible')) return res.status(409).json({ error: message })
    throw err
  }
})

const extraVaccineSchema = z.object({
  requestId: z.string().uuid(), day: z.enum(['D0','D3','D7','D14','D21','D28']),
  stockLineId: z.string().min(1), sites: z.number().int().min(1).max(10),
  kind: z.enum(['Repeat administration', 'Vaccine loss']),
  side: z.enum(['L','R','Not applicable']), reason: z.string().trim().min(1).max(500),
  vaccinator: z.string().trim().min(1).max(160)
})

clinicalRouter.get('/encounters/:id/extra-vaccine-use', requirePage('treatments'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  const rows = await prisma.movement.findMany({ where: { ref: enc.registry, type: 'Stock Out · extra vaccine use' }, orderBy: [{ date: 'desc' }, { time: 'desc' }] })
  const stockIds = rows.map(row => row.stockLineId).filter((id): id is string => !!id)
  const lines = await prisma.inventoryLine.findMany({ where: { id: { in: stockIds } }, select: { id: true, expiry: true } })
  return res.json(rows.map(row => { let details: Record<string, unknown> = {}; try { details = JSON.parse(row.reason) } catch {} const line = lines.find(item => item.id === row.stockLineId); return { ...movementClient(row), details: { ...details, ...(line ? { expiry: line.expiry } : {}) } } }))
})

clinicalRouter.post('/encounters/:id/extra-vaccine-use', requirePage('treatments'), async (req, res) => {
  if (!['Nurse','Admin','Superadmin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a Nurse, Admin or Superadmin can record additional vaccine use.' })
  const parsed = extraVaccineSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter the additional vaccine use, side, vaccinator and reason.' })
  const form = parsed.data
  if (form.kind === 'Repeat administration' && form.side === 'Not applicable') return res.status(400).json({ error: 'Select the side for repeat administration.' })
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only.' })
  const id = 'EXTRA-' + form.requestId
  const branch = servicingBranch(enc)
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'extra-vaccine:' + form.requestId}))`
      const prior = await tx.movement.findUnique({ where: { id } })
      if (prior) {
        let details: Record<string, unknown> = {}; try { details = JSON.parse(prior.reason) } catch {}
        if (prior.ref !== enc.registry || prior.branch !== branch || prior.stockLineId !== form.stockLineId || prior.uses !== form.sites || details.day !== form.day || details.kind !== form.kind || details.side !== form.side || details.note !== form.reason || details.vaccinator !== form.vaccinator) throw new Error('This request was already used for a different record.')
        const line = await tx.inventoryLine.findUniqueOrThrow({ where: { id: form.stockLineId } })
        return { movement: prior, line, duplicate: true }
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
      const dose = await tx.dose.findUnique({ where: { encounterId_day: { encounterId: enc.id, day: form.day } } })
      if (!dose || dose.externalFacility || dose.branch !== branch || dose.route !== 'ID') throw new Error('Select an intradermal dose recorded at this clinic.')
      const nurse = await resolveVaccinator(tx, branch, form.vaccinator)
      if (!nurse || nurse.name !== form.vaccinator) throw new Error('The selected vaccinator is not an active Nurse at this branch.')
      const selected = await tx.inventoryLine.findUnique({ where: { id: form.stockLineId } })
      if (!selected || selected.branch !== branch || selected.item !== dose.brand || !selected.usesPerVial) throw new Error('Select available stock for the recorded vaccine and branch.')
      const consumed = await applyConsume(tx, dose.brand, branch, form.sites, selected.batch, selected.id)
      if ('error' in consumed) throw new Error(consumed.error)
      const details = { day: form.day, doseId: dose.id, kind: form.kind, side: form.side, note: form.reason, vaccinator: form.vaccinator, expiry: consumed.line.expiry }
      const movement = await tx.movement.create({ data: { id, stockLineId: consumed.line.id, date: clinicDate(), time: clinicTime(), by: req.user!.name, shift: consumed.line.shift, item: consumed.line.item, branch, type: 'Stock Out · extra vaccine use', qty: consumed.vials, uses: form.sites, batch: consumed.line.batch, ref: enc.registry, reason: JSON.stringify(details) } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: 'Additional vaccine use recorded', record: enc.registry + ' · ' + form.day, branch, oldValue: '', newValue: JSON.stringify({ ...details, stockLineId: consumed.line.id, item: consumed.line.item, batch: consumed.line.batch, sites: form.sites, movementId: id }), time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent } })
      return { movement, line: consumed.line, duplicate: false }
    }, { isolationLevel: 'Serializable' })
    return res.json({ movement: movementClient(result.movement), line: inventoryClient(result.line), duplicate: result.duplicate })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (message.includes('Stock changed') || message.startsWith('No usable') || message.startsWith('Insufficient') || message.startsWith('Select ') || message.startsWith('The selected') || message.startsWith('This request')) return res.status(409).json({ error: message })
    if ((err as { code?: string })?.code === 'P2034') return res.status(409).json({ error: 'Stock changed while saving. Reload and try again.' })
    throw err
  }
})

clinicalRouter.post('/encounters/:id/doses', requirePage('treatments'), async (req, res) => {
  const parsed = doseSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Incomplete dose' })
  if (!validDoseSide(parsed.data.dose, parsed.data.side)) return res.status(400).json({ error: 'Select the appropriate injection side for the dose.' })
  let doseSignature: ReturnType<typeof readSignature>
  try { doseSignature = readSignature(parsed.data.signature, parsed.data.signatureMethod) } catch { return res.status(400).json({ error: 'Choose a valid vaccinator signature.' }) }
  if(parsed.data.savedSignatureId&&doseSignature)return res.status(400).json({error:'Choose either a saved or a newly captured signature.'})
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found' })
  if (parsed.data.dose === FOUR_SITE_ID && (!enc.booster || enc.preExp || enc.regimen !== 'ID' || parsed.data.day !== 'D0')) return res.status(400).json({ error: 'The 4-site ID dose is available only for booster Day 0.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  if (!enc.preExp && !parsed.data.animalStatus) return res.status(400).json({ error: 'Select the status of the biting animal.' })
  const servicing = servicingBranch(enc)
  const nurse = await resolveVaccinator(prisma, servicing, parsed.data.vaccinator)
  if (!nurse || nurse.name !== parsed.data.vaccinator) {
    return res.status(400).json({ error: 'Vaccinator must be an active Nurse at ' + servicing })
  }
  const doses = await prisma.dose.findMany({ where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean) } } })
  if (!enc.preExp && !enc.booster && enc.regimen !== 'IM' && parsed.data.day === 'D14') return res.status(400).json({ error: 'Day 14 is not part of the ID PEP schedule.' })
  if (enc.day14Workflow === 'optional' && parsed.data.day === 'D14' && doses.some(d => d.day === 'D28')) return res.status(409).json({ error: 'Day 28 is already recorded. Ask the clinician to review this case.' })
  const info = caseInfo(enc, doses)
  if (!enc.rer) return res.status(409).json({ error: 'Save the RER before recording a dose.' })
  if (info.status === 'No PEP') {
    return res.status(409).json({ error: 'This case is locked · no further doses' })
  }
  if (doses.some(d => d.day === parsed.data.day && d.encounterId === enc.id)) {
    return res.status(409).json({ error: 'This dose day is already recorded' })
  }
  const reported = [...doses, { encounterId: enc.id, day: parsed.data.day, date: parsed.data.date, animalStatus: parsed.data.animalStatus }]
  const protocol = protocolOf({ ...enc, animalStatus: parsed.data.animalStatus }, reported)
  const k = protocol.days.findIndex(x => x[0] === parsed.data.day)
  if (k < 0) return res.status(400).json({ error: 'Day is not on this protocol' })
  if (k > 0) {
    const prev = protocol.days[k - 1][0]
    const linked = new Set([enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[])
    const all = await prisma.dose.findMany({ where: { encounterId: { in: [...linked] } } })
    if (!all.some(d => d.day === prev)) {
      return res.status(409).json({
        error: prev === 'D14'
          ? 'Record Day 14 first. The animal was reported lost or dead within 14 days.'
          : 'Record the previous dose first'
      })
    }
  }
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
      const latestDoses = await tx.dose.findMany({ where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean) } } })
      if (latestDoses.some(d => d.day === parsed.data.day)) throw new Error('This dose day is already recorded.')
      const currentNurse = await resolveVaccinator(tx, servicing, parsed.data.vaccinator)
      if (!currentNurse || currentNurse.name !== parsed.data.vaccinator) throw new Error('The selected vaccinator is no longer available at this branch.')
      const actualSignature=parsed.data.savedSignatureId?await resolveStaffSignature(tx,parsed.data.savedSignatureId,'Nurse',parsed.data.vaccinator,servicing,parsed.data.savedSignatureVersion||''):doseSignature
      if(parsed.data.savedSignatureId)await auditSavedSignatureUse(tx,req.user!,parsed.data.savedSignatureId,enc.registry+' · '+parsed.data.day,servicing,req.userAgent)
      const dose = await createDoseInTx(tx, enc, { ...parsed.data, ...(actualSignature ? { signature: actualSignature.image, signatureMethod: actualSignature.method as 'pen' | 'upload', recordedBy: req.user!.id } : {}) }, req.user!.name, doses)
      await tx.$executeRaw`DELETE FROM "ExternalDosePlan" WHERE "encounterId" IN (${enc.id}, ${enc.continuedFromEncounterId || ''}, ${enc.receivingEncounterId || ''}) AND "day" = ${parsed.data.day}`
      const charge = await ensureFollowupCharge(tx, enc, parsed.data.day, parsed.data.date)
      const patient = parsed.data.day === 'D0' && enc.day0BillingMode === 'recorded' ? await tx.patient.findUnique({ where: { id: enc.patientId } }) : null
      const payments = patient ? await syncOpenBill(tx, enc, enc, patient.name, true) : null
      return { ...dose, charge, payments }
    })
    await audit(req, { module: 'Treatment', action: 'Recorded ' + parsed.data.day + ' · ' + enc.registry, record: enc.registry, branch: servicingBranch(enc), newValue: JSON.stringify({ date: result.created.date, time: result.created.time, dose: result.created.dose, side: result.created.side, brand: result.created.brand, batch: result.created.batch, vaccinator: result.created.vaccinator, animalStatus: result.created.animalStatus }) })
    res.json({
      ...doseClient(result.created),
      line: inventoryClient(result.consumed.line),
      movement: movementClient(result.movement),
      ...(result.payments ? { payments: result.payments.map(paymentClient) } : {}),
      ...(result.charge ? { followUpPayment: paymentClient(result.charge.payment), billingNeedsReview: result.charge.requiresReview } : {})
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to record dose'
    if (msg.startsWith('Inventory shift is not current') || msg.startsWith('Stock changed') || msg.startsWith('No usable') || msg.startsWith('Insufficient') || msg.startsWith('Collect the cash payment') || msg.startsWith('The saved signature') || msg.startsWith('The selected') || msg.startsWith('This dose day')) return res.status(409).json({ error: msg })
    throw err
  }
})

clinicalRouter.post('/encounters/:id/doses/:day/signature', requireAny('exposure', 'treatments'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found.' })
  const existing = await prisma.dose.findFirst({ where: { encounterId: enc.id, day: req.params.day } })
  if (!existing) return res.status(404).json({ error: 'Record the dose first.' })
  if (existing.externalFacility) return res.status(409).json({ error: 'Patient-reported external doses cannot be signed as locally administered.' })
  if (!req.user!.allBranches && existing.branch !== req.user!.branchName) return res.status(403).json({ error: 'This is not your branch.' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  const parsed = z.object({ image: z.string().min(1).max(350000), method: z.enum(['pen','upload']), expectedImage: z.string().max(350000).nullable(), reason: z.string().trim().max(500).default('') }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid signature.' })
  const relatedDoses = await prisma.dose.findMany({ where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean) } } })
  const completed = caseInfo(enc, relatedDoses).status === 'Complete'
  if (completed && !['Admin', 'Superadmin'].includes(req.user!.role)) return res.status(403).json({ error: 'Only Admin or Superadmin can correct a completed treatment.' })
  if (completed && !parsed.data.reason) return res.status(400).json({ error: 'Enter a reason for correcting a completed treatment.' })
  let signature
  try { signature = readSignature(parsed.data.image, parsed.data.method) } catch { return res.status(400).json({ error: 'Choose a valid signature image.' }) }
  if (!signature) return res.status(400).json({ error: 'Enter a signature.' })
  if ((existing.signature || null) !== parsed.data.expectedImage) return res.status(409).json({ error: 'The signature changed. Reload and try again.' })
  if (existing.signature && !parsed.data.reason) return res.status(400).json({ error: 'Enter a reason for replacing the signature.' })
  if (existing.signature === signature.image) return res.status(400).json({ error: 'Choose a different signature.' })
  const user = req.user!, time = new Date()
  const result = await prisma.$transaction(async tx => {
    const changed = await tx.dose.updateMany({ where: { id: existing.id, signature: existing.signature, vaccinator: existing.vaccinator }, data: { signature: signature!.image, signatureMethod: signature!.method, signedAt: time, recordedBy: user.id } })
    if (!changed.count) return null
    if (existing.signature) await tx.signatureCorrection.create({ data: { kind: 'vaccinator', recordId: existing.id, encounterId: enc.id, previousImage: existing.signature, previousSigner: existing.vaccinator, previousMethod: existing.signatureMethod, previousSignedAt: existing.signedAt, previousRecordedBy: existing.recordedBy, newSigner: existing.vaccinator, newMethod: signature!.method, reason: parsed.data.reason, correctedById: user.id, correctedByName: user.name } })
    await tx.auditLog.create({ data: { userId: user.id, userName: user.name + ' (' + user.role + ')', module: 'Signature', action: existing.signature ? 'Vaccinator signature corrected' : 'Vaccinator signature recorded', record: enc.registry + ' · ' + existing.day, branch: existing.branch, oldValue: existing.signature ? 'Previously signed' : 'Signature pending', newValue: parsed.data.reason || 'Signature recorded', time: clinicDate() + ' · ' + time.toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }), device: req.userAgent } })
    return tx.dose.findUniqueOrThrow({ where: { id: existing.id } })
  })
  if (!result) return res.status(409).json({ error: 'The signature or vaccinator changed. Reload and try again.' })
  return res.json(doseClient(result))
})

clinicalRouter.patch('/encounters/:id/doses/:day', requirePage('treatments'), async (req, res) => {
  const parsed = doseSchema.omit({ day: true }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Incomplete dose' })
  const reasonResult = z.string().trim().max(500).optional().safeParse(req.body.reason)
  if (!reasonResult.success) return res.status(400).json({ error: 'Enter a valid correction reason.' })
  const reason = reasonResult.data || ''
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id } })
  if (!enc) return res.status(404).json({ error: 'Admission not found' })
  if (parsed.data.dose === FOUR_SITE_ID && (!enc.booster || enc.preExp || enc.regimen !== 'ID' || req.params.day !== 'D0')) return res.status(400).json({ error: 'The 4-site ID dose is available only for booster Day 0.' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch' })
  if (enc.remark === 'Transferred') return res.status(409).json({ error: 'This visit was transferred and is read-only. Continue treatment at the receiving branch.' })
  if (!enc.preExp && !parsed.data.animalStatus) return res.status(400).json({ error: 'Select the status of the biting animal.' })
  const servicing = servicingBranch(enc)
  const existing = await prisma.dose.findFirst({ where: { encounterId: enc.id, day: req.params.day } })
  if (!existing) return res.status(404).json({ error: 'Dose not found' })
  if (existing.externalFacility) return res.status(409).json({ error: 'Use the external dose correction action for this record.' })
  if (!validDoseSideCorrection(parsed.data.dose, parsed.data.side, existing)) return res.status(400).json({ error: 'Select the appropriate injection side for the dose.' })
  const linkedIds = [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean)
  const doses = await prisma.dose.findMany({ where: { encounterId: { in: linkedIds } } })
  if (req.params.day === 'D0' && doses.some(d => d.day === 'D3')) return res.status(409).json({ error: 'Day 0 is locked because Day 3 has been recorded.' })
  if (req.params.day === 'D0' && parsed.data.dose === FOUR_SITE_ID && existing.dose !== FOUR_SITE_ID) {
    const day3Payment = await prisma.payment.findFirst({ where: { encounterId: { in: linkedIds }, followUpDay: 'D3', status: { in: ['Paid', 'Review'] } }, select: { id: true } })
    if (day3Payment) return res.status(409).json({ error: 'Day 3 payment requires Admin review before changing to a 4-site booster.' })
  }
  const completed = caseInfo(enc, doses).status === 'Complete'
  if (completed && !['Admin', 'Superadmin', 'Nurse'].includes(req.user!.role)) return res.status(403).json({ error: 'Only a Nurse, Admin or Superadmin can correct a completed treatment.' })
  if (completed && !reason) return res.status(400).json({ error: 'Enter a reason for correcting a completed treatment.' })
  let newSignature: ReturnType<typeof readSignature> = null
  if (parsed.data.signature || parsed.data.savedSignatureId) {
    if (existing.signature) return res.status(409).json({ error: 'A signature is already recorded. Use the signature replacement controls.' })
    if (!req.user!.allBranches && existing.branch !== req.user!.branchName) return res.status(403).json({ error: 'This is not your branch.' })
    if (parsed.data.signature && parsed.data.savedSignatureId) return res.status(400).json({ error: 'Choose either a saved or a newly captured signature.' })
    try { newSignature = readSignature(parsed.data.signature, parsed.data.signatureMethod) }
    catch { return res.status(400).json({ error: 'Choose a valid vaccinator signature.' }) }
  }
  if (existing.signature && existing.vaccinator !== parsed.data.vaccinator) return res.status(409).json({ error: 'The vaccinator cannot be changed while a signature is recorded.' })
  const nurse = await resolveVaccinator(prisma, servicing, parsed.data.vaccinator)
  if (!nurse || nurse.name !== parsed.data.vaccinator) {
    return res.status(400).json({ error: 'Vaccinator must be an active Nurse at ' + servicing })
  }
  const oldUses = doseUses(existing.dose, enc.vaccine)
  const newUses = doseUses(parsed.data.dose, enc.vaccine)
  const delta = newUses - oldUses
  const correctedAt = new Date()
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'dose-case:' + (enc.continuedFromEncounterId || enc.id)}))`
      const currentDoses = await tx.dose.findMany({ where: { encounterId: { in: linkedIds } } })
      if (req.params.day === 'D0' && currentDoses.some(d => d.day === 'D3')) throw new Error('Day 0 is locked because Day 3 has been recorded.')
      if (req.params.day === 'D0' && parsed.data.dose === FOUR_SITE_ID && existing.dose !== FOUR_SITE_ID) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (enc.continuedFromEncounterId || enc.id)}))`
        const day3Payment = await tx.payment.findFirst({ where: { encounterId: { in: linkedIds }, followUpDay: 'D3', status: { in: ['Paid', 'Review'] } }, select: { id: true } })
        if (day3Payment) throw new Error('Day 3 payment requires Admin review before changing to a 4-site booster.')
      }
      const isComplete = caseInfo(enc, currentDoses).status === 'Complete'
      if (isComplete && !['Admin', 'Superadmin', 'Nurse'].includes(req.user!.role)) throw new Error('Only a Nurse, Admin or Superadmin can correct a completed treatment.')
      if (isComplete && !reason) throw new Error('Enter a reason for correcting a completed treatment.')
      const currentDose = currentDoses.find(d => d.id === existing.id)
      if (!currentDose || ['date', 'time', 'dose', 'side', 'route', 'animalStatus', 'vaccinator', 'batch', 'signature'].some(key => currentDose[key as keyof typeof currentDose] !== existing[key as keyof typeof existing])) throw new Error('The dose changed. Reload and try again.')
      const currentNurse = await resolveVaccinator(tx, servicing, parsed.data.vaccinator)
      if (!currentNurse || currentNurse.name !== parsed.data.vaccinator) throw new Error('The selected vaccinator is no longer available at this branch.')
      if (parsed.data.savedSignatureId) newSignature=await resolveStaffSignature(tx,parsed.data.savedSignatureId,'Nurse',parsed.data.vaccinator,servicing,parsed.data.savedSignatureVersion||'')
      if (newSignature) {
        const claim = await tx.dose.updateMany({
          where: { id: existing.id, signature: null, vaccinator: existing.vaccinator },
          data: { signature: newSignature.image, signatureMethod: newSignature.method, signedAt: new Date(), recordedBy: req.user!.id }
        })
        if (!claim.count) throw new Error('The signature or vaccinator changed. Reload and try again.')
        await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Signature', action: 'Vaccinator signature recorded', record: enc.registry + ' · ' + existing.day, branch: existing.branch, oldValue: '', newValue: parsed.data.savedSignatureId ? 'Saved signer '+parsed.data.savedSignatureId : 'Signature recorded', time: clinicDate(), device: req.userAgent } })
      }
      let line: InventoryLine | null = null
      let movement: Movement | null = null
      if (delta !== 0 && !existing.batch) throw new Error('The original dose batch is missing. Ask Admin to review the stock record before correcting the number of sites.')
      if (delta !== 0 && !existing.stockLineId && await tx.inventoryLine.count({ where: { item: enc.brand, branch: servicing, batch: existing.batch } }) !== 1) throw new Error('The original stock line is ambiguous. Ask Admin to review this dose before correcting it.')
      if (delta !== 0) {
        const stockLineId = existing.stockLineId || (await tx.inventoryLine.findFirst({
          where: { item: enc.brand, branch: servicing, batch: existing.batch },
          select: { id: true }
        }))?.id
        if (stockLineId) await protectDiscardedVials(tx, stockLineId, existing.createdAt)
      }
      if (delta > 0) {
        const consumed = await applyConsume(tx, enc.brand, servicing, delta, existing.batch, existing.stockLineId || undefined)
        if ('error' in consumed) throw new Error(consumed.error)
        line = consumed.line
        movement = await tx.movement.create({
          data: {
            id: await nextId(tx.movement, 'MOV-', 4),
            date: clinicDate(correctedAt),
            time: clinicTime(correctedAt),
            by: req.user!.name,
            shift: consumed.line.shift,
            item: enc.brand,
            branch: servicing,
            type: 'Stock correction · dose',
            qty: consumed.vials,
            uses: delta,
            batch: consumed.line.batch,
            stockLineId: consumed.line.id,
            ref: enc.registry,
            reason: 'Corrected ' + req.params.day
          }
        })
      } else if (delta < 0) {
        const restored = await applyRestore(tx, enc.brand, servicing, existing.batch, -delta, existing.stockLineId || undefined)
        if ('error' in restored) throw new Error(restored.error)
        line = restored.line
        movement = await tx.movement.create({
          data: {
            id: await nextId(tx.movement, 'MOV-', 4),
            date: clinicDate(correctedAt),
            time: clinicTime(correctedAt),
            by: req.user!.name,
            shift: restored.line.shift,
            item: enc.brand,
            branch: servicing,
            type: 'Stock correction · dose',
            qty: restored.vials,
            uses: delta,
            batch: existing.batch,
            stockLineId: restored.line.id,
            ref: enc.registry,
            reason: 'Corrected ' + req.params.day
          }
        })
      }
      const updated = await tx.dose.update({
        where: { id: existing.id },
        data: {
          date: parsed.data.date,
          time: parsed.data.time,
          dose: parsed.data.dose,
          ...(enc.booster && req.params.day === 'D0' ? { advised: parsed.data.dose === FOUR_SITE_ID ? 'Series complete' : 'Day 3 · ' + addDays(parsed.data.date, 3) } : {}),
          side: parsed.data.side,
          route: parsed.data.dose.includes('IM') ? 'IM' : 'ID',
          animalStatus: parsed.data.animalStatus,
          vaccinator: parsed.data.vaccinator,
          batch: existing.batch
        }
      })
      if (parsed.data.animalStatus) await tx.encounter.update({ where: { id: enc.id }, data: { animalStatus: parsed.data.animalStatus } })
      const snapshot = (d: typeof existing) => ({ date: d.date, time: d.time, dose: d.dose, side: d.side, route: d.route, animalStatus: d.animalStatus, vaccinator: d.vaccinator, batch: d.batch })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Treatment', action: 'Corrected ' + req.params.day, record: enc.registry, branch: servicing, oldValue: JSON.stringify(snapshot(existing)), newValue: JSON.stringify({ ...snapshot(updated), reason: reason || undefined }), time: clinicDate() + ' · ' + new Date().toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }), device: req.userAgent } })
      return { updated, line, movement }
    })
    res.json({
      ...doseClient(result.updated),
      ...(result.line ? { line: inventoryClient(result.line), movement: movementClient(result.movement!) } : {})
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to correct dose'
    if (msg.startsWith('This batch has a vial discard')) return res.status(409).json({ error: msg })
    if (msg.startsWith('Only a Nurse')) return res.status(403).json({ error: msg })
    if (msg.startsWith('Enter a reason')) return res.status(400).json({ error: msg })
    if (msg.startsWith('The dose changed') || msg.startsWith('Day 0 is locked') || msg.startsWith('Day 3 payment')) return res.status(409).json({ error: msg })
    if (msg.startsWith('Stock changed') || msg.startsWith('No usable') || msg.startsWith('Insufficient') || msg.startsWith('Cannot reverse') || msg.startsWith('The original dose batch is missing') || msg.startsWith('The signature or vaccinator changed') || msg.startsWith('The saved signature') || msg.startsWith('The selected')) {
      return res.status(409).json({ error: msg })
    }
    throw err
  }
})

type AutoDay0Extras = {
  dose?: ReturnType<typeof doseClient>
  line?: ReturnType<typeof inventoryClient>
  movement?: ReturnType<typeof movementClient>
  doseSkip?: 'pay'
  doseError?: string
  payments?: ReturnType<typeof paymentClient>[]
}

async function autoDay0Extras(
  enc: Encounter,
  by: string,
  vaccinator?: string,
  day0?: { date?: string; dose?: string; time?: string; side?: string; vaccinator?: string; batch?: string; stockLineId?: string; animalStatus?: string; signature?: string; signatureMethod?: 'pen' | 'upload'; savedSignatureId?: string; savedSignatureVersion?: string },
  recordedBy?: string
): Promise<AutoDay0Extras> {
  try {
    return await prisma.$transaction(async tx => {
      const pays = await tx.payment.findMany({ where: { encounterId: enc.id } })
      const skip = autoDay0Skip(enc, pays)
      if (skip) return {}
      const existing = await tx.dose.findFirst({ where: { encounterId: enc.id, day: 'D0' } })
      if (existing) return {}
      if (!day0) {
        const selected=enc.pendingDay0Vaccinator||vaccinator
        const auto = await tryAutoDay0(tx, enc, pays, by, selected, enc.pendingDay0SignerId||undefined, recordedBy, enc.pendingDay0SignerVersion||undefined)
        if ('skipped' in auto) return {}
        return {
          dose: doseClient(auto.created),
          line: inventoryClient(auto.consumed.line),
          movement: movementClient(auto.movement)
        }
      }
      const servicing = servicingBranch(enc)
      const nurse = await resolveVaccinator(tx, servicing, day0.vaccinator || vaccinator, by)
      if (!nurse) throw new Error('No Nurse at ' + servicing + ' · add an employee first')
      if (nurse.name !== day0.vaccinator) throw new Error('No Nurse matching the selected vaccinator at ' + servicing)
      const signature = day0.savedSignatureId ? await resolveStaffSignature(tx,day0.savedSignatureId,'Nurse',nurse.name,servicing,day0.savedSignatureVersion||'') : day0.signature ? readSignature(day0.signature, day0.signatureMethod) : null
      if(day0.savedSignatureId){if(!recordedBy)throw new Error('The saved signature requires an identified user.');await auditSavedSignatureUse(tx,{id:recordedBy,name:by},day0.savedSignatureId,enc.registry+' · D0',servicing)}
      const result = await createDoseInTx(tx, enc, {
        ...(signature ? { signature: signature.image, signatureMethod: signature.method as 'pen' | 'upload', recordedBy } : {}),
        day: 'D0',
        date: day0.date || enc.date,
        time: day0.time || enc.time || new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' }),
        dose: day0.dose || day0DoseOf(enc),
        side: day0.side === 'L/R' ? 'L/R' : day0.side === 'R' ? 'R' : 'L',
        animalStatus: day0.animalStatus === 'Lost/Stray' || day0.animalStatus === 'Dead' || day0.animalStatus === 'Alive' ? day0.animalStatus : '',
        vaccinator: nurse.name,
        batch: day0.batch || '', stockLineId: day0.stockLineId || ''
      }, by)
      const patient = await tx.patient.findUnique({ where: { id: enc.patientId } })
      const payments = enc.day0BillingMode === 'recorded' ? await syncOpenBill(tx, enc, enc, patient?.name || '', true) : null
      return {
        ...(payments ? { payments: payments.map(paymentClient) } : {}),
        dose: doseClient(result.created),
        line: inventoryClient(result.consumed.line),
        movement: movementClient(result.movement)
      }
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to record Day 0'
    if (msg.startsWith('Inventory shift is not current') || msg.startsWith('Stock changed') || msg.startsWith('No usable') || msg.startsWith('Insufficient') || msg.startsWith('Day is not') || msg.startsWith('No Nurse') || msg.startsWith('The saved signature') || msg.startsWith('The selected')) {
      return { doseError: msg }
    }
    throw err
  }
}

const followupSchema = z.object({
  id: z.string().min(1), version: z.number().int().nonnegative(),
  sms: z.boolean(), calls: z.boolean(), messenger: z.boolean(), remarks: z.string().trim().max(500)
})

clinicalRouter.post('/defaulters', requirePage('defaulters'), async (req, res) => {
  const input = followupSchema.safeParse(req.body)
  if (!input.success) return res.status(400).json({ error: 'Check the follow-up details.' })
  const { id, version, ...details } = input.data
  const enc = await prisma.encounter.findUnique({ where: { id } })
  if (!enc || !canAccessBranch(req.user!, servicingBranch(enc))) return res.status(403).json({ error: 'Outside your branch.' })
  const ids = [id, enc.continuedFromEncounterId || ''].filter(Boolean)
  const doses = await prisma.dose.findMany({ where: { encounterId: { in: ids } } })
  const previous = enc.defaulterFollowup as Prisma.JsonObject
  if (enc.past || enc.receivingEncounterId || enc.remark === 'Transferred' || caseInfo(enc, doses).status !== 'Incomplete' || (previous.version ?? 0) !== version)
    return res.status(409).json({ error: 'Case or follow-up changed. Refresh the report.' })
  const followup = { ...details, version: version + 1 }
  const saved = await prisma.encounter.updateMany({
    where: { id, defaulterFollowup: { equals: previous }, transferredTo: enc.transferredTo, receivingEncounterId: enc.receivingEncounterId },
    data: { defaulterFollowup: followup }
  })
  if (!saved.count) return res.status(409).json({ error: 'Record changed. Refresh the report.' })
  await audit(req, { module: 'Defaulters', action: 'Updated follow-up', branch: servicingBranch(enc), record: enc.registry,
    oldValue: JSON.stringify(previous), newValue: JSON.stringify(followup) })
  res.json(followup)
})

clinicalRouter.post('/notes', requirePage('notes'), async (req, res) => {
  const patientId = String(req.body.patientId || '')
  const encounterId = String(req.body.encounterId || '')
  if (!patientId) return res.status(400).json({ error: 'Select a patient' })
  if (!encounterId) return res.status(400).json({ error: 'Select the registry this SOAP belongs to' })
  const enc = await prisma.encounter.findUnique({ where: { id: encounterId } })
  if (!enc || enc.patientId !== patientId) return res.status(400).json({ error: 'SOAP must be tied to this visit registry' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch' })
  let signature: ReturnType<typeof readSignature>
  try { signature = readSignature(req.body.signature, req.body.signatureMethod) }
  catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid signature.' }) }
  const savedSignatureId=typeof req.body.savedSignatureId==='string'?req.body.savedSignatureId:''
  const savedSignatureVersion=typeof req.body.savedSignatureVersion==='string'?req.body.savedSignatureVersion:''
  if(savedSignatureId&&signature)return res.status(400).json({error:'Choose either a saved or a newly captured signature.'})
  const staff = String(req.body.staff || req.user!.name).trim()
  if (signature && !staff) return res.status(400).json({ error: 'Select the signer name.' })
  let created: Awaited<ReturnType<typeof prisma.progressNote.create>>
  try { created = await prisma.$transaction(async tx => {
    if(savedSignatureId){const row=await tx.staffSignature.findUnique({where:{id:savedSignatureId}});if(!row||!['Doctor','Nurse'].includes(row.kind))throw new Error('The saved signature is no longer available. Reload and try again.');signature=await resolveStaffSignature(tx,savedSignatureId,row.kind as 'Doctor'|'Nurse',staff,servicingBranch(enc),savedSignatureVersion);await auditSavedSignatureUse(tx,req.user!,savedSignatureId,enc.registry+' · SOAP',servicingBranch(enc),req.userAgent)}
    const id = await nextPrefixedId(tx, 'ProgressNote', 'PN-', 5)
    return tx.progressNote.create({
      data: {
        id,
        patientId,
        encounterId,
        date: String(req.body.date || clinicDate()),
        s: req.body.s || {},
        animal: String(req.body.animal || ''),
        o: req.body.o || {},
        a: req.body.a || {},
        p: req.body.p || {},
        staff,
        ...(signature ? { signature: signature.image, signatureMethod: signature.method, signedAt: new Date(), recordedBy: req.user!.id } : {}),
        branch: servicingBranch(enc)
      }
    })
  }) } catch(error){const message=error instanceof Error?error.message:'';if(message.startsWith('The saved signature')||message.startsWith('The selected'))return res.status(409).json({error:message});throw error}
  await audit(req, { module: 'Progress note', action: 'Progress note linked to ' + enc.registry + (signature ? ' · signature recorded (' + signature.method + (savedSignatureId?' · saved signer '+savedSignatureId:'') + ')' : ''), record: enc.registry, branch: created.branch })
  res.json(noteClient(created))
})

// Clinical amendments preserve the previous signed version and are committed with the audit entry.
const noteText = z.string().max(2000)
const noteCorrectionSchema = z.object({
  revision: z.number().int().nonnegative(), reason: z.string().trim().min(1).max(500),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), animal: z.string().max(100), staff:z.string().trim().min(1).max(150),
  s: z.object({fever:z.boolean(),rashes:z.boolean(),numbness:z.boolean(),headaches:z.boolean(),others:noteText}),
  o: z.object({temp:noteText,bp:noteText,hr:noteText,weakness:z.boolean(),hydrophobia:z.boolean(),aerophobia:z.boolean(),photophobia:z.boolean(),rashes:z.boolean(),others:noteText}),
  a: z.object({spBite:z.boolean(),healed:z.boolean(),others:noteText}),
  p: z.object({day:noteText,erig:z.boolean(),returnDay:noteText,observe:z.boolean(),others:noteText}),
  signature: z.string().max(350000).optional(), signatureMethod: z.enum(['pen','upload']).optional().or(z.literal('')),
  savedSignatureId:z.string().max(200).optional(), savedSignatureVersion:z.string().max(100).optional(), savedSignatureConfirmed:z.boolean().optional()
}).superRefine((v,ctx)=>{
  const saved=!!v.savedSignatureId, fresh=!!v.signature
  if(saved===fresh||(saved&&(!v.savedSignatureVersion||v.savedSignatureConfirmed!==true))||(fresh&&!['pen','upload'].includes(v.signatureMethod||'')))ctx.addIssue({code:z.ZodIssueCode.custom,message:'Select a new signature or confirm the saved signature.'})
})
const noteVoidSchema = z.object({revision:z.number().int().nonnegative(),reason:z.string().trim().min(1).max(500)})
const mayAmendNote = (user: AuthedUser) => ['Nurse','Admin','Superadmin'].includes(user.role) && canPage(user.role,'notes')
clinicalRouter.get('/notes/:id/history', requirePage('notes'), async (req,res)=>{
  const note=await prisma.progressNote.findUnique({where:{id:String(req.params.id)},include:{encounter:true}})
  if(!note)return res.status(404).json({error:'Progress note not found.'})
  if(!mayAmendNote(req.user!)||!inScopeEncounter(req.user!,note.encounter))return res.status(403).json({error:'Not authorized for this progress note.'})
  return res.json(await prisma.progressNoteRevision.findMany({where:{noteId:note.id},orderBy:{createdAt:'desc'}}))
})
clinicalRouter.post('/notes/:id/:action', requirePage('notes'), async (req,res)=>{
  const action=String(req.params.action)
  if(!['correct','void'].includes(action))return res.status(404).json({error:'Not found.'})
  if(!mayAmendNote(req.user!))return res.status(403).json({error:'Only a Nurse, Admin or Superadmin can correct or void a progress note.'})
  const parsed=action==='correct'?noteCorrectionSchema.safeParse(req.body):noteVoidSchema.safeParse(req.body)
  if(!parsed.success)return res.status(400).json({error:'Provide valid note details, a reason and a new signature for corrections.'})
  const data=parsed.data, user=req.user!
  const note=await prisma.progressNote.findUnique({where:{id:String(req.params.id)},include:{encounter:true}})
  if(!note)return res.status(404).json({error:'Progress note not found.'})
  if(!inScopeEncounter(user,note.encounter))return res.status(403).json({error:'This is not your branch.'})
  if(note.voidedAt||note.revision!==data.revision)return res.status(409).json({error:'This note has changed or was voided. Reload before trying again.'})
  const correction=action==='correct'?noteCorrectionSchema.parse(req.body):null
  let captured:ReturnType<typeof readSignature>=null
  if(correction?.signature){try{captured=readSignature(correction.signature,correction.signatureMethod)}catch{return res.status(400).json({error:'Choose a valid new signature.'})};if(!captured)return res.status(400).json({error:'A signature is required for the corrected note.'})}
  let result:ReturnType<typeof noteClient>|null
  try{result=await prisma.$transaction(async tx=>{
    let patch:Prisma.ProgressNoteUpdateManyMutationInput
    if(correction){
      let signature=captured
      if(correction.savedSignatureId){
        const row=await tx.staffSignature.findUnique({where:{id:correction.savedSignatureId}})
        if(!row||!['Doctor','Nurse'].includes(row.kind))throw new Error('The saved signature is no longer available. Reload and try again.')
        signature=await resolveStaffSignature(tx,correction.savedSignatureId,row.kind as 'Doctor'|'Nurse',correction.staff,note.branch,correction.savedSignatureVersion||'')
      }
      if(!signature)throw new Error('A signature is required for the corrected note.')
      patch={date:correction.date,animal:correction.animal,staff:correction.staff,s:correction.s,o:correction.o,a:correction.a,p:correction.p,signature:signature.image,signatureMethod:signature.method,signedAt:new Date(),recordedBy:user.id,revision:{increment:1}}
    }else patch={voidedAt:new Date(),voidReason:data.reason,voidedBy:user.name,revision:{increment:1}}
    const updated=await tx.progressNote.updateMany({where:{id:note.id,revision:data.revision,voidedAt:null,signature:note.signature},data:patch})
    if(!updated.count)return null
    const {encounter,...previous}=note
    await tx.progressNoteRevision.create({data:{noteId:note.id,action,reason:data.reason,snapshot:JSON.parse(JSON.stringify(previous)),actorId:user.id,actorName:user.name}})
    if(correction?.savedSignatureId)await auditSavedSignatureUse(tx,user,correction.savedSignatureId,note.encounter.registry+' · SOAP correction',note.branch,req.userAgent)
    await tx.auditLog.create({data:{userId:user.id,userName:user.name+' ('+user.role+')',module:'Progress note',action:action==='void'?'Progress note voided':'Progress note corrected',record:note.encounter.registry+' · '+note.id,oldValue:'Previous signed version retained in note history',newValue:'Reason: '+data.reason,time:clinicDate()+' · '+clinicTime(),branch:note.branch,device:req.userAgent}})
    return noteClient(await tx.progressNote.findUniqueOrThrow({where:{id:note.id}}))
  })}catch(error){const message=error instanceof Error?error.message:'';if(message.startsWith('The saved signature')||message.startsWith('The selected'))return res.status(409).json({error:message});throw error}
  if(!result)return res.status(409).json({error:'This note changed. Reload before trying again.'})
  return res.json(result)
})

const SERVICE_PRICES: Record<string, number> = {
  'Anti-rabies vaccine': 750,
  'ERIG (serum)': 2600,
  'Booster dose': 750,
  'Tetanus Toxoid': 300,
  Speeda: 1500,
  'Hepatitis B': 1100,
  'Pneumococcal vaccine': 2500,
  Flu: 1600,
  'Flu Regular': 1600,
  'Flu Student': 1500,
  'Flu Senior-PWD': 1350
}

const rerPriceAdjustmentSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
  discountType: z.enum(['Senior','PWD']).optional(),
  items: z.array(z.object({ service: z.string().trim().min(1), qty: z.literal(1), unitPriceCentavos: z.number().int().positive().max(100000000), pendingPaymentId: z.string().min(1).optional(), expectedAmountCentavos: z.number().int().nonnegative().optional() })).min(1).max(25)
}).refine(x => new Set(x.items.map(i => i.pendingPaymentId).filter(Boolean)).size === x.items.filter(i => i.pendingPaymentId).length, 'Duplicate payment line.')

clinicalRouter.post('/payments', requirePage('payments'), async (req, res) => {
  const encounterId = String(req.body.encounterId || '')
  const enc = await prisma.encounter.findUnique({ where: { id: encounterId }, include: { patient: true } })
  if (!enc) return res.status(400).json({ error: 'Select the patient encounter' })
  if (!req.user!.allBranches && enc.branch !== req.user!.branchName && servicingBranch(enc) !== req.user!.branchName) {
    return res.status(403).json({ error: 'This is not your branch' })
  }
  if (enc.booster && !boosterServiceForBrand(enc.brand)) return res.status(400).json({ error: 'Select the ARV brand in the RER before collecting a booster payment.' })
  if (enc.billing === PHILHEALTH_VERIFICATION_PENDING) return res.status(409).json({ error: 'PhilHealth verification is required before billing this referral.' })
  const intent = req.body.intent === 'update' ? 'update' : 'collect'
  const booster = enc.booster
  const classification = booster ? 'Walk-in' : String(req.body.classification || enc.billing || enc.patient.classification)
  if (classification === 'For PhilHealth' && enc.billing !== 'For PhilHealth') return res.status(400).json({ error: 'For PhilHealth is no longer available for new bills.' })
  if (enc.preExp && classification !== 'Walk-in') return res.status(400).json({ error: 'Pre-exposure treatment is billed as Walk-in, not PhilHealth.' })
  if (enc.preExp && enc.billing !== 'Walk-in') return res.status(409).json({ error: 'Review and save the PrEP RER billing before collecting payment.' })
  if (intent === 'collect' && enc.category === 'III' && !enc.preExp && !booster && ['PhilHealth','For PhilHealth'].includes(enc.billing) && classification === 'Walk-in') return res.status(400).json({ error: 'PhilHealth visits have no cash follow-up charge.' })
  if (enc.category === 'II' && !enc.preExp && (classification === 'PhilHealth' || classification === 'For PhilHealth')) return res.status(400).json({ error: 'Category II is billed as Walk-in under the clinic policy.' })
  if ((classification === 'PhilHealth' || classification === 'For PhilHealth') && !enc.patient.philhealth) return res.status(400).json({ error: 'Confirm PhilHealth membership in the patient record first.' })
  const free = !booster && (classification === 'PhilHealth' || classification === 'For PhilHealth')
  const date = String(req.body.date || clinicDate())
  const branch = String(req.body.branch || enc.branch)
  const remarks = String(req.body.remarks || '')
  const method = free ? (classification === 'PhilHealth' ? 'PhilHealth' : '—') : String(req.body.method || 'Cash')
  const reference = free ? '—' : String(req.body.reference || '—')
  const priceInput = req.body.priceAdjustment == null ? null : rerPriceAdjustmentSchema.safeParse(req.body.priceAdjustment)
  if (priceInput && !priceInput.success) return res.status(400).json({ error: 'Enter a valid price and quantity for every service.' })
  if (priceInput && (intent !== 'collect' || free)) return res.status(400).json({ error: 'Custom prices are available when collecting a paid bill.' })
  const saved = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'followup:' + (enc.continuedFromEncounterId || enc.id)}))`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rer-payment:' + enc.id}))`
    const externalDay0 = await tx.dose.findFirst({ where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[] }, day: 'D0', externalFacility: { not: '' } }, select: { id: true } })
    if (externalDay0 && !free && Array.isArray(req.body.lines) && req.body.lines.some((line: {service?: string}) => isBoosterVaccineLine(String(line.service || '')))) throw new Error('Day 0 was recorded at another facility. Use the follow-up payment action for a local dose.')
    if (booster && enc.billing !== 'Walk-in') {
      await tx.encounter.update({ where: { id: enc.id }, data: { billing: 'Walk-in', rig: '', erig: blankErig } })
    }
    const pendings = await tx.payment.findMany({
      where: { encounterId: enc.id, status: 'Pending', OR: [{ followUpDay: null }, { followUpDay: 'D0' }] },
      orderBy: { createdAt: 'asc' }
    })
    const requestedLines = Array.isArray(req.body.lines) ? req.body.lines : req.body.service ? [{ service: req.body.service, qty: 1 }] : []
    const requestedVaccine = (requestedLines as Array<{ service?: unknown; qty?: unknown }>).filter(line => Number(line.qty) > 0 && isBoosterVaccineLine(String(line.service || '')))
    if ((booster || enc.preExp) && requestedVaccine.length) {
      const localDay0 = await tx.dose.findFirst({ where: { encounterId: enc.id, day: 'D0', externalFacility: '', branch: servicingBranch(enc) }, select: { id: true } })
      if (!localDay0) throw new Error('Record Day 0 at this clinic before billing its vaccine.')
    }
    if (requestedVaccine.length && !pendings.some(row => isBoosterVaccineLine(row.service)) && await tx.dose.findFirst({ where: { encounterId: enc.id, day: 'D0' }, select: { id: true } })) throw new Error('Use the follow-up dose payment from Treatment to avoid a duplicate ARV charge.')
    if (booster && intent === 'collect' && pendings.filter(p => isBoosterVaccineLine(p.service) && Number(p.amount) > 0).length > 1) throw new Error('Review duplicate ARV lines on the booster bill before payment.')
    if (booster && pendings.some(p => p.service === 'ERIG (serum)' && Number(p.amount) > 0) && (intent === 'collect' || requestedLines.some(line => String((line as { service?: unknown }).service || '') === 'ERIG (serum)'))) throw new Error('Review the existing ERIG line on the booster bill before payment.')
    if (booster && ((requestedLines.length > 0 && requestedVaccine.length !== 1) || requestedVaccine.some(line => String(line.service || '').split(' × ')[0] !== boosterServiceForBrand(enc.brand)))) throw new Error('Use the ARV charge for the selected booster brand.')
    if (booster && intent === 'collect' && pendings.some(p => isBoosterVaccineLine(p.service) && Number(p.amount) > 0 && p.service !== boosterServiceForBrand(enc.brand))) throw new Error('The booster bill does not match the selected ARV brand. Reload and review it before payment.')
    if (booster && intent === 'collect' && pendings.some(p => isBoosterVaccineLine(p.service) && Number(p.amount) > 0 && p.service === boosterServiceForBrand(enc.brand) && !Number.isInteger(Number(p.amount) / SERVICE_PRICES[p.service]))) throw new Error('Review the existing booster amount before payment.')
    if (addsOtherOnlyServices(requestedLines as Array<{ service?: unknown; qty?: unknown }>, pendings, SERVICE_PRICES)) throw new Error('Record Flu, Hepatitis B and Pneumococcal in Other Treatments.')
    const txn = pendings[0]?.txn || (await tx.payment.findFirst({ where: { encounterId: enc.id, txn: { not: '' } }, orderBy: { createdAt: 'asc' } }))?.txn || await issueTxn(tx, branch, date)
    if (intent === 'collect' && !free && !booster && enc.brand?.trim().toLowerCase() === 'speeda' && pendings.some(p => p.service === 'Anti-rabies vaccine' && Number(p.amount) > 0)) {
      throw new Error('This pending bill uses the generic ARV price but the selected brand is Speeda. Review and re-save the RER before collecting.')
    }
    if (intent === 'collect' && priceInput?.success) {
      if (!enc.rer) throw new Error('Save the RER before collecting. The bill is not ready.')
      const due = pendings.filter(p => Number(p.amount) > 0)
      const items = priceInput.data.items
      if (priceInput.data.discountType && items.some(item => item.service === 'Flu Senior-PWD' || item.service === 'Flu Student')) throw new Error('Use Flu for a Senior/PWD discount; legacy or student prices need review.')
      if (!Array.isArray(req.body.lines) || req.body.lines.length !== items.length || items.some((item, i) => { const source = req.body.lines as Array<{ service?: unknown; qty?: unknown }>; return String(source[i]?.service || '').replace(/ × \d+$/, '') !== item.service || Number(source[i]?.qty) !== item.qty })) throw new Error('The bill changed. Reload and try again.')
      if (addsOtherOnlyServices(items, pendings, SERVICE_PRICES)) throw new Error('Record Flu, Hepatitis B and Pneumococcal in Other Treatments.')
      const current = new Map(due.map(row => [row.id, row]))
      const supplied = items.filter(item => item.pendingPaymentId)
      if (new Set(supplied.map(item => item.pendingPaymentId)).size !== supplied.length || supplied.some(item => !current.has(item.pendingPaymentId!))) throw new Error('The bill changed. Reload and try again.')
      const omitted = due.filter(row => !supplied.some(item => item.pendingPaymentId === row.id))
      if (omitted.some(row => !['Tetanus Toxoid', 'ERIG (serum)'].includes(row.service))) throw new Error('Only TT or ERIG may be removed from the pending bill.')
      if (omitted.length) {
        const removed = await tx.payment.deleteMany({ where: { id: { in: omitted.map(row => row.id) }, status: 'Pending' } })
        if (removed.count !== omitted.length) throw new Error('The bill changed. Reload and try again.')
        await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Payment', action: 'Pending services removed before collection', record: txn, branch, oldValue: omitted.map(row => row.service).join(' · '), newValue: 'Not collected', time: clinicDate(), device: req.userAgent } })
      }
      const additional = new Set<string>(), changed: string[] = []
      for (const item of items) {
        if (!SERVICE_PRICES[item.service] || (booster && item.service === 'ERIG (serum)')) throw new Error('Select a valid RER service.')
        const lineAmount = Math.round(item.unitPriceCentavos * item.qty)
        if (!Number.isSafeInteger(lineAmount) || lineAmount <= 0 || lineAmount > 100000000) throw new Error('Enter a valid price and quantity for every service.')
        const existing = item.pendingPaymentId ? current.get(item.pendingPaymentId) : undefined
        if (existing) {
          const oldCents = Math.round(Number(existing.amount) * 100)
          const oldQty = 1
          if (item.expectedAmountCentavos !== oldCents || existing.service.replace(/ × \d+$/, '') !== item.service || item.qty !== oldQty) throw new Error('The bill changed. Reload and try again.')
          const originalUnit = oldCents
          if (item.unitPriceCentavos === originalUnit && lineAmount !== oldCents) throw new Error('The bill changed. Reload and review the quantity and price.')
          if (item.unitPriceCentavos !== originalUnit) changed.push(item.service + ': ' + originalUnit + ' → ' + item.unitPriceCentavos)
        } else {
          if (item.pendingPaymentId || item.expectedAmountCentavos != null || due.some(row => row.service === item.service) || additional.has(item.service)) throw new Error('The bill changed. Reload and try again.')
          if (['Tetanus Toxoid', 'ERIG (serum)'].includes(item.service)) {
            const linkedIds = [enc.id, enc.continuedFromEncounterId, enc.receivingEncounterId].filter(Boolean) as string[]
            const prior = await tx.payment.findFirst({ where: { encounterId: { in: linkedIds }, service: item.service, status: { in: ['Pending', 'Paid', 'Review'] }, amount: { gt: 0 } }, select: { id: true } })
            if (prior) throw new Error('This service already has a pending or paid bill. Review it before collecting again.')
          }
          additional.add(item.service)
          const defaultUnit = SERVICE_PRICES[item.service] * 100
          if (item.unitPriceCentavos !== defaultUnit) changed.push(item.service + ': ' + defaultUnit + ' → ' + item.unitPriceCentavos)
        }
      }
      if (changed.length && !priceInput.data.reason) throw new Error('Enter a reason for the price correction.')
      const txnForPayment = due.length ? txn : await issueTxn(tx, branch, date)
      const paidRows: Payment[] = []
      let accumulatedGross = 0
      for (const item of items) {
        const grossCentavos = Math.round(item.unitPriceCentavos * item.qty)
        const discountCentavos = priceInput.data.discountType ? Math.round((accumulatedGross + grossCentavos) * 0.2) - Math.round(accumulatedGross * 0.2) : 0
        accumulatedGross += grossCentavos
        const amount = (grossCentavos - discountCentavos) / 100
        const discountType = priceInput.data.discountType || null
        const existing = item.pendingPaymentId ? current.get(item.pendingPaymentId) : undefined
        if (existing) {
          const claim = await tx.payment.updateMany({ where: { id: existing.id, status: 'Pending', amount: existing.amount }, data: { amount, unitPriceCentavos: item.unitPriceCentavos, quantity: item.qty, discountType, discountCentavos, status: 'Paid', method, reference, date, branch, remarks: remarks || existing.remarks } })
          if (!claim.count) throw new Error('The bill changed. Reload and try again.')
          paidRows.push(await tx.payment.findUniqueOrThrow({ where: { id: existing.id } }))
        } else {
          paidRows.push(await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), registry: enc.registry, encounterId: enc.id, patient: enc.patient.name, branch, date, service: item.service, classification, amount, unitPriceCentavos: item.unitPriceCentavos, quantity: item.qty, discountType, discountCentavos, method, reference, status: 'Paid', remarks: remarks || 'Follow-up', txn: txnForPayment } }))
        }
      }
      if (changed.length) await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Payment', action: 'RER payment prices corrected', record: txnForPayment, branch, oldValue: 'Price changes in centavos', newValue: changed.join(' · ') + ' · Reason: ' + priceInput.data.reason, time: clinicDate() + ' · ' + new Date().toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' }), device: req.userAgent } })
      return paidRows
    }
    if (intent === 'collect') {
      const due = pendings.filter(p => Number(p.amount) > 0)
      const extras = (Array.isArray(req.body.lines) ? req.body.lines : []).map((line: { service?: string, qty?: number }) => {
        const service = String(line.service || '').replace(/ × \d+$/, '')
        const qty = Math.max(0, Number(line.qty) || 0)
        return { service, qty, price: SERVICE_PRICES[service] }
      }).filter(line => line.qty > 0 && line.price && !(booster && line.service === 'ERIG (serum)'))
      if (!due.length) {
        if (!enc.rer) throw new Error('Save the RER before collecting. The bill is not ready.')
        if (free) throw new Error('PhilHealth and For PhilHealth visits have no follow-up bill.')
        if (!extras.length) throw new Error('Add at least one service')
        const followTxn = await issueTxn(tx, branch, date)
        const rows: Payment[] = []
        for (const line of extras) {
          rows.push(await tx.payment.create({
            data: {
              id: await nextPrefixedId(tx, 'Payment', 'PAY-'),
              registry: enc.registry,
              encounterId: enc.id,
              patient: enc.patient.name,
              branch,
              date,
              service: line.service,
              classification,
              amount: line.price * line.qty,
              method,
              reference,
              status: 'Paid',
              remarks: remarks || 'Follow-up',
              txn: followTxn
            }
          }))
        }
        return rows
      }
      const keepNames = extras.map(line => line.service)
      const payRows = [...due]
      if (keepNames.length) {
        const drop = due.filter(p => !keepNames.includes(String(p.service).replace(/ × \d+$/, ''))).map(p => p.id)
        if (drop.length) {
          await tx.payment.deleteMany({ where: { id: { in: drop } } })
          for (let i = payRows.length - 1; i >= 0; i--) if (drop.includes(payRows[i].id)) payRows.splice(i, 1)
        }
        const have = payRows.map(p => String(p.service).replace(/ × \d+$/, ''))
        for (const line of extras) {
          const idx = have.indexOf(line.service)
          if (idx >= 0) {
            have[idx] = ''
            continue
          }
          payRows.push(await tx.payment.create({
            data: {
              id: await nextPrefixedId(tx, 'Payment', 'PAY-'),
              registry: enc.registry,
              encounterId: enc.id,
              patient: enc.patient.name,
              branch,
              date,
              service: line.service,
              classification,
              amount: line.price * line.qty,
              method: '—',
              reference: '—',
              status: 'Pending',
              remarks: remarks || 'Not yet paid',
              txn
            }
          }))
        }
      }
      if (!payRows.length) throw new Error('Add at least one service')
      const rows: Payment[] = []
      for (const row of payRows) {
        rows.push(await tx.payment.update({
          where: { id: row.id },
          data: { status: 'Paid', method, reference, date, branch, remarks: remarks || row.remarks }
        }))
      }
      return rows
    }
    const rawLines = Array.isArray(req.body.lines) && req.body.lines.length
      ? req.body.lines
      : [{ service: req.body.service || 'Anti-rabies vaccine', qty: 1 }]
    const lines = rawLines.map((line: { service?: string, qty?: number }) => {
      const service = String(line.service || '').replace(/ × \d+$/, '')
      const qty = Math.max(0, Number(line.qty) || 0)
      return { service, qty, price: SERVICE_PRICES[service] }
    }).filter(line => line.qty > 0 && line.price && !(booster && line.service === 'ERIG (serum)'))
    if (!free && !lines.length) throw new Error('Add at least one service')
    const bill = free ? [{ service: lines[0]?.service || 'Anti-rabies vaccine', qty: 1, price: 0 }] : lines
    const rows: Payment[] = []
    for (let i = 0; i < bill.length; i++) {
      const line = bill[i]
      const data = {
        registry: enc.registry,
        encounterId: enc.id,
        patient: enc.patient.name,
        branch,
        date,
        service: line.service,
        classification,
        amount: free ? 0 : line.price * line.qty,
        method: free ? method : '—',
        reference: '—',
        status: free ? 'Not billed' : 'Pending',
        remarks: remarks || 'Not yet paid',
        txn
      }
      if (pendings[i]) rows.push(await tx.payment.update({ where: { id: pendings[i].id }, data }))
      else rows.push(await tx.payment.create({ data: { id: await nextPrefixedId(tx, 'Payment', 'PAY-'), ...data } }))
    }
    const keep = new Set(rows.map(p => p.id))
    const drop = pendings.filter(p => !keep.has(p.id)).map(p => p.id)
    if (drop.length) await tx.payment.deleteMany({ where: { id: { in: drop } } })
    return rows
  }).catch(err => {
    const msg = err instanceof Error ? err.message : 'Unable to save the bill'
    if (msg.startsWith('This pending bill uses the generic ARV price') || msg.startsWith('Save the RER') || msg.startsWith('Add at least') || msg.startsWith('Record Flu,') || msg.startsWith('Record Day 0 at this clinic') || msg.startsWith('Use the ARV charge') || msg.startsWith('Use the follow-up dose payment') || msg.startsWith('Review duplicate ARV') || msg.startsWith('Review the existing ERIG') || msg.startsWith('The booster bill does not match') || msg.startsWith('Review the existing booster amount') || msg.startsWith('The bill changed') || msg.startsWith('Select a valid RER service') || msg.startsWith('Enter a valid price') || msg.startsWith('Enter a reason for the price correction') || msg.startsWith('Use Flu')) return { error: msg }
    throw err
  })
  if ('error' in saved) return res.status(400).json(saved)
  await audit(req, { module: 'Payment', action: intent === 'update' ? 'Pending bill updated' : free ? 'PhilHealth bill confirmed' : 'Admission bill paid', record: saved.map(p => p.id).join(', '), branch: saved[0].branch, newValue: saved.map(p => p.service + ' ' + p.amount).join(' · ') })
  res.json({ ...paymentClient(saved[0]), payments: saved.map(paymentClient) })
})

clinicalRouter.post('/referrals', requirePage('referrals'), async (req, res) => {
  const encounterId = String(req.body.encounterId || '')
  const enc = await prisma.encounter.findUnique({ where: { id: encounterId }, include: { patient: true } })
  if (!enc) return res.status(400).json({ error: 'Choose a case from a non-accredited branch and a different accredited receiving branch' })
  const from = enc.transferredTo || enc.branch
  if (!canAccessBranch(req.user!, from)) return res.status(403).json({ error: 'This is not your branch.' })
  const to = String(req.body.to || '')
  const [fromB, toB] = await Promise.all([
    prisma.branch.findUnique({ where: { name: from } }),
    prisma.branch.findUnique({ where: { name: to } })
  ])
  if (!fromB || !toB || fromB.accreditation === 'Accredited' || toB.accreditation !== 'Accredited' || from === to) {
    return res.status(400).json({ error: 'Choose a case from a non-accredited branch and a different accredited receiving branch' })
  }
  const created = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'referral-source:' + enc.id}))`
    const current = await tx.encounter.findUnique({ where: { id: enc.id } })
    const existing = await tx.referral.findFirst({ where: { encounterId: enc.id, status: { in: ['Pending acceptance', 'Accepted'] } } })
    if (!current || current.past || !current.rer || current.remark === 'Transferred' || current.receivingEncounterId || existing) return null
    const id = await nextPrefixedId(tx, 'Referral', 'REF-')
    const referral = await tx.referral.create({
      data: {
        id,
        patient: enc.patient.name,
        patientId: enc.patientId,
        encounterId: enc.id,
        registry: enc.registry,
        originRegistry: enc.registry,
        from, to,
        date: String(req.body.date || clinicDate()),
        reason: String(req.body.reason || 'Continue PEP at PhilHealth-accredited branch'),
        treatment: 'In progress',
        classification: String(req.body.classification || 'PhilHealth'),
        status: 'Pending acceptance',
        remarks: String(req.body.remarks || '')
      }
    })
    await recordReferralNotification(tx, referral, 'sent')
    return referral
  })
  if (!created) return res.status(409).json({ error: 'This visit already has an active referral or has been transferred.' })
  await audit(req, { module: 'Referral', action: 'Referral sent to ' + to, record: enc.registry, branch: from })
  res.json(referralClient(created))
})

clinicalRouter.post('/referrals/:id/accept', requirePage('referrals'), async (req, res) => {
  const ref = await prisma.referral.findUnique({ where: { id: req.params.id } })
  if (!ref) return res.status(404).json({ error: 'Referral not found' })
  if (ref.status === 'Accepted') return res.status(409).json({ error: 'Referral already accepted' })
  if (!req.user!.allBranches && ref.to !== req.user!.branchName) {
    return res.status(403).json({ error: 'Accept this referral at ' + ref.to })
  }
  const source = await prisma.encounter.findUnique({ where: { id: ref.encounterId } })
  if (!source) return res.status(404).json({ error: 'Source registry was not found' })
  const [patient, receivingBranch] = await Promise.all([prisma.patient.findUnique({ where: { id: source.patientId } }), prisma.branch.findUnique({ where: { name: ref.to } })])
  if (!patient || !receivingBranch) return res.status(400).json({ error: 'Patient or receiving branch was not found.' })
  const billing = receivingBilling(source, patient, receivingBranch, ref)
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'referral-source:' + source.id}))`
    const currentRef = await tx.referral.findUnique({ where: { id: ref.id } })
    const currentSource = await tx.encounter.findUnique({ where: { id: source.id } })
    const alreadyAccepted = await tx.referral.findFirst({ where: { encounterId: source.id, status: 'Accepted' } })
    if (!currentRef || currentRef.status !== 'Pending acceptance' || !currentSource || currentSource.past || currentSource.remark === 'Transferred' || currentSource.receivingEncounterId || alreadyAccepted) return null
    const receivingRegistry = await issueRegistry(tx, ref.to, ref.date)
    const receivingId = await nextPrefixedId(tx, 'Encounter', 'ENC-R', 7)
    const receiving = await tx.encounter.create({
      data: { ...receivingFrom(source, {
        id: receivingId,
        registry: receivingRegistry,
        branch: ref.to,
        date: ref.date,
        seriesStartDate: source.seriesStartDate || source.date,
        continuedFromEncounterId: source.id,
        originRegistry: source.registry,
        referredFrom: source.branch
      }), billing }
    })
    const receivingPayments = billing === 'PhilHealth' ? await syncOpenBill(tx, { ...receiving, rer: false }, receiving, patient.name) : []
    await tx.encounter.update({
      where: { id: source.id },
      data: { remark: 'Transferred', referredTo: ref.to, receivingRegistry, receivingEncounterId: receiving.id }
    })
    const updatedRef = await tx.referral.update({
      where: { id: ref.id },
      data: { status: 'Accepted', receivingRegistry, receivingEncounterId: receiving.id }
    })
    await recordReferralNotification(tx, updatedRef, 'accepted')
    // Referral refunds are requested per transaction at the original branch.
    const refund: Refund | null = null
    const previousDoses = await tx.dose.findMany({ where: { encounterId: source.id } })
    return { receiving, updatedRef, receivingRegistry, refund, receivingPayments, previousDoses }
  })
  if (!result) return res.status(409).json({ error: 'This referral or source visit has already been accepted or transferred. Refresh the referral list.' })
  await audit(req, {
    module: 'Referral',
    action: 'Referral accepted · ' + source.registry + ' linked to ' + result.receivingRegistry,
    record: result.receivingRegistry,
    branch: ref.to
  })
  res.json({
    referral: referralClient(result.updatedRef),
    encounter: { ...encounterClient(result.receiving), referredConsent: source.consentSignature ? { signature: source.consentSignature, signer: source.consentBy, branch: source.branch, registry: source.registry } : null },
    originId: source.id,
    receivingRegistry: result.receivingRegistry,
    payments: result.receivingPayments.map(paymentClient),
    previousDoses: result.previousDoses.map(doseClient),
    refund: result.refund ? refundClient(result.refund) : null
  })
})

async function reclassifyWalkInInTx(
  tx: Prisma.TransactionClient,
  enc: Encounter,
  patientName: string,
  billing: 'PhilHealth' | 'For PhilHealth'
) {
  const doses = await tx.dose.findMany({
    where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean) } }
  })
  const eligible = refundEligible(enc, doses)
  const updated = await tx.encounter.update({
    where: { id: enc.id },
    data: { billing }
  })
  const pays = await tx.payment.findMany({ where: { encounterId: enc.id } })
  const refunds: Awaited<ReturnType<typeof tx.refund.create>>[] = []
  const label = billing
  for (const pay of pays) {
    if (pay.status === 'Pending' || (pay.classification === 'Walk-in' && pay.status === 'Not billed')) {
      await tx.payment.update({
        where: { id: pay.id },
        data: {
          classification: label,
          amount: 0,
          method: billing === 'PhilHealth' ? 'PhilHealth' : '—',
          reference: '—',
          status: 'Not billed',
          remarks: 'Reclassified to ' + label
        }
      })
    } else if (pay.status === 'Paid' && Number(pay.amount) > 0 && pay.classification !== 'PhilHealth' && pay.classification !== 'For PhilHealth') {
      await tx.payment.update({
        where: { id: pay.id },
        data: { remarks: [pay.remarks, 'Reclassified to ' + label + ' · original payment kept'].filter(Boolean).join(' · ') }
      })
    }
  }
  // Refunds are requested and reviewed separately; never create them automatically.
  // Explicit reclassification can establish the package only if there are no paid rows;
  // syncOpenBill deliberately preserves any existing paid transaction.
  await syncOpenBill(tx, enc, updated, patientName)
  const payments = await tx.payment.findMany({ where: { encounterId: enc.id } })
  return { updated, refunds, eligible, payments }
}

function receivingFrom(source: Encounter, patch: {
  id: string
  registry: string
  branch: string
  date: string
  seriesStartDate: string
  continuedFromEncounterId: string
  originRegistry: string
  referredFrom: string
}) {
  return {
    id: patch.id,
    registry: patch.registry,
    patientId: source.patientId,
    branch: patch.branch,
    date: patch.date,
    time: source.time,
    chief: source.chief,
    animal: source.animal,
    animalOther: source.animalOther,
    biteType: source.biteType,
    pet: source.pet,
    vaccinated: source.vaccinated,
    stray: source.stray,
    owned: source.owned,
    owner: source.owner,
    biteDate: source.biteDate,
    biteTime: source.biteTime,
    side: source.side,
    site: source.site,
    bodyView: source.bodyView,
    complaintRegions: (source.complaintRegions ?? []) as Prisma.InputJsonValue,
    place: source.place,
    washed: source.washed,
    tandok: source.tandok,
    wound: source.wound as object,
    category: source.category,
    booster: source.booster,
    preExp: source.preExp,
    vaccine: source.vaccine,
    brand: source.brand,
    regimen: source.regimen,
    history: source.history as object,
    bp: source.bp,
    weight: source.weight,
    temp: source.temp,
    consent: source.consent,
    consentBy: source.consentBy,
    tt: source.tt as object,
    rig: source.rig,
    erig: source.erig as object,
    pepEligible: source.pepEligible,
    stopAfter: source.stopAfter,
    animalStatus: source.animalStatus,
    day14Workflow: source.day14Workflow,
    day0BillingMode: source.day0BillingMode,
    progress: source.progress as object,
    doctor: source.doctor,
    remark: '',
    transferredTo: '',
    died: source.died,
    rer: source.rer,
    billing: source.billing,
    past: false,
    seriesStartDate: patch.seriesStartDate,
    continuedFromEncounterId: patch.continuedFromEncounterId,
    originRegistry: patch.originRegistry,
    referredFrom: patch.referredFrom,
    referredTo: '',
    receivingRegistry: '',
    receivingEncounterId: ''
  }
}

clinicalRouter.post('/encounters/:id/reclassify', requirePage('patients'), async (req, res) => {
  const enc = await prisma.encounter.findUnique({ where: { id: req.params.id }, include: { patient: true } })
  if (!enc) return res.status(404).json({ error: 'Admission not found' })
  if (!inScopeEncounter(req.user!, enc)) return res.status(403).json({ error: 'This is not your branch' })
  if (enc.booster) return res.status(400).json({ error: 'Booster is not covered by PhilHealth' })
  if (!enc.rer || enc.category !== 'III' || enc.preExp) return res.status(400).json({ error: 'Only assessed Category III cases can be reclassified to PhilHealth under the clinic policy.' })
  if (enc.billing !== 'Walk-in') return res.status(400).json({ error: 'Only walk-in visits can be reclassified to PhilHealth' })
  const branchRow = await prisma.branch.findUnique({ where: { name: enc.branch } })
  if (branchRow?.accreditation !== 'Accredited') return res.status(400).json({ error: 'This branch is not PhilHealth-accredited. Refer the patient to an accredited branch.' })
  const billing = 'PhilHealth' as const
  const result = await prisma.$transaction(async tx => {
    const patient = await tx.patient.update({
      where: { id: enc.patientId },
      data: { philhealth: true, classification: 'PhilHealth' }
    })
    const done = await reclassifyWalkInInTx(tx, enc, patient.name, billing)
    return { patient, ...done }
  })
  await audit(req, {
    module: 'Payment',
    action: 'Reclassified ' + enc.registry + ' to ' + billing + (result.refunds.length ? ' · refund requested' : result.eligible ? '' : ' · refund window closed'),
    record: enc.registry,
    branch: enc.branch
  })
  res.json({
    encounter: encounterClient(result.updated),
    patient: patientClient(result.patient),
    payments: result.payments.map(paymentClient),
    refunds: result.refunds.map(refundClient),
    refundEligible: result.eligible
  })
})

clinicalRouter.get('/audit', requirePage('audit'), async (req, res) => {
  const user = req.user!
  const rows = await prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 200 })
  res.json({
    audit: (user.allBranches ? rows : rows.filter(a => a.branch === user.branchName)).map(publicAudit)
  })
})
