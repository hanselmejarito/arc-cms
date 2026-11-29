function dateParts(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? [year, month, day] : null
}

function ageOnDate(birthday, admissionDate) {
  const birth = dateParts(birthday), visit = dateParts(admissionDate)
  if (!birth || !visit || birthday > admissionDate) return null
  return visit[0] - birth[0] - (visit[1] < birth[1] || (visit[1] === birth[1] && visit[2] < birth[2]) ? 1 : 0)
}

export function patientDemographics(encounters, patients) {
  const firstAdmission = new Map()
  for (const encounter of encounters || []) {
    if (!encounter.patientId || encounter.reportAdmissionKind === 'Referral') continue
    const current = firstAdmission.get(encounter.patientId)
    if (!current || (dateParts(encounter.date) && (!dateParts(current) || encounter.date < current))) firstAdmission.set(encounter.patientId, encounter.date || '')
  }
  const people = (patients || []).filter(p => firstAdmission.has(p.id)).map(p => ({ ...p, ageAtAdmission: ageOnDate(p.birthday, firstAdmission.get(p.id)) }))
  const ranges = [['<15', 0, 14], ['15–29', 15, 29], ['30–44', 30, 44], ['45–59', 45, 59], ['60+', 60, Infinity]]
  const rows = ranges.map(([label, min, max]) => {
    const matching = people.filter(p => p.ageAtAdmission != null && p.ageAtAdmission >= min && p.ageAtAdmission <= max)
    return [label, matching.filter(p => p.sex === 'Male').length, matching.filter(p => p.sex === 'Female').length, matching.length]
  })
  const unknown = people.filter(p => p.ageAtAdmission == null)
  if (unknown.length) rows.push(['Unknown age', unknown.filter(p => p.sex === 'Male').length, unknown.filter(p => p.sex === 'Female').length, unknown.length])
  return rows
}
