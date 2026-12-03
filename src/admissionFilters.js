export function admissionTreatmentType(encounter) {
  if (!encounter || encounter.rer === false) return ''
  if (encounter.preExp) return 'PrEP'
  if (encounter.booster) return 'Booster'
  if (encounter.category !== 'I' && encounter.pepEligible) return 'PEP'
  return ''
}

export function treatmentDetails(encounter) {
  if (!encounter) return '—'
  if (!encounter.rer) return 'Not assessed'
  const type = admissionTreatmentType(encounter)
  const category = !encounter.preExp && encounter.category ? 'Cat. ' + encounter.category : ''
  const route = ['ID', 'IM'].includes(encounter.regimen) ? encounter.regimen : ''
  return [type, category, route].filter(Boolean).join(' · ') || '—'
}

export function matchesAdmissionFilters(encounter, type, status, doses, statusOf, transferredTreatmentStatus, caseInfo) {
  if (type && admissionTreatmentType(encounter) !== type) return false
  if (!status) return true
  return statusOf(encounter, doses) === status || transferredTreatmentStatus(encounter, doses, caseInfo) === status
}
