type EncounterLink = { id:string; continuedFromEncounterId:string|null; receivingEncounterId?:string|null; patientId?:string }
type AcceptedReferral = { encounterId:string; receivingEncounterId:string; status:string }

export function acceptedDoseGroups(encounters: EncounterLink[], referrals: AcceptedReferral[]) {
  const byId = new Map(encounters.map(e=>[e.id,e]))
  const parent = new Map(encounters.map(e=>[e.id,e.id]))
  const root = (id:string):string => { let value=id; while (parent.get(value)!==value) value=parent.get(value)!; return value }
  for (const ref of referrals) {
    if (ref.status !== 'Accepted') continue
    const source=byId.get(ref.encounterId), receiving=byId.get(ref.receivingEncounterId)
    if (!source || !receiving || !source.patientId || source.patientId !== receiving.patientId || source.receivingEncounterId !== receiving.id || receiving.continuedFromEncounterId !== source.id) continue
    const a=root(source.id), b=root(receiving.id)
    if (a!==b) parent.set(b,a)
  }
  const components = new Map<string,string[]>()
  for (const e of encounters) { const key=root(e.id), group=components.get(key)||[]; group.push(e.id); components.set(key,group) }
  const result = new Map<string,string[]>()
  for (const group of components.values()) for (const id of group) result.set(id,group)
  return result
}
// Only share source dose history for a verified accepted link into an accessible receiving visit.
export function accessibleDoseEncounterIds(encounters: EncounterLink[], referrals: AcceptedReferral[], allEncounters?: EncounterLink[]) {
  const ids = new Set(encounters.map(e=>e.id))
  if (allEncounters) {
    const groups=acceptedDoseGroups(allEncounters,referrals)
    for (const encounter of encounters) for (const id of groups.get(encounter.id)||[]) ids.add(id)
    return ids
  }
  for (const e of encounters) {
    if (e.continuedFromEncounterId && referrals.some(r=>r.status==='Accepted' && r.encounterId===e.continuedFromEncounterId && r.receivingEncounterId===e.id)) ids.add(e.continuedFromEncounterId)
    if (e.receivingEncounterId && referrals.some(r=>r.status==='Accepted' && r.encounterId===e.id && r.receivingEncounterId===e.receivingEncounterId)) ids.add(e.receivingEncounterId)
  }
  return ids
}
