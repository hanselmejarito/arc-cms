export function patientClassificationCounts(encounters) {
 const groups = new Map([['Walk-in',new Set()],['PhilHealth',new Set()],['Unclassified',new Set()]])
 for (const encounter of encounters || []) {
  if (!encounter.patientId) continue
  const classification = ['Walk-in','PhilHealth'].includes(encounter.billing) ? encounter.billing : 'Unclassified'
  groups.get(classification).add(encounter.patientId)
 }
 return [...groups].map(([classification, patients]) => [classification, patients.size])
}
