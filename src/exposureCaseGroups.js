// Group explicitly linked referrals; never merge unrelated visits by patient name.
export function consolidatedExposureCases(encounters) {
 const cases=(encounters||[]).filter(e=>!e.past&&!e.preExp&&e.rer)
 const byId=new Map(cases.map(e=>[e.id,e])), parent=new Map(cases.map(e=>[e.id,e.id]))
 const root=id=>{while(parent.get(id)!==id){id=parent.get(id)}return id}
 for(const e of cases){for(const id of [e.continuedFromEncounterId,e.receivingEncounterId]){const other=byId.get(id);const verified=!Array.isArray(e.reportDoseEncounterIds)||e.reportDoseEncounterIds.includes(id);if(other&&other.patientId===e.patientId&&verified){const a=root(e.id),b=root(other.id);if(a!==b)parent.set(b,a)}}}
 const groups=new Map()
 for(const e of cases){const key=root(e.id);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e)}
 return [...groups.values()].flatMap(group=>{
  const ids=new Set(group.map(e=>e.id))
  const originals=group.filter(e=>!e.continuedFromEncounterId||!ids.has(e.continuedFromEncounterId))
  const first=(originals.length?originals:group).slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.id).localeCompare(String(b.id)))[0]
  if (first.continuedFromEncounterId && !ids.has(first.continuedFromEncounterId) && (!Array.isArray(first.reportDoseEncounterIds)||first.reportDoseEncounterIds.includes(first.continuedFromEncounterId))) return []
  const doseIds=[...new Set(group.flatMap(e=>[e.id,...(e.reportDoseEncounterIds||[e.receivingEncounterId])]).filter(Boolean))]
  const recordedRig = group.map(e=>e.reportRig).find(Boolean)
  return [{...first,died:group.some(e=>e.died||e.reportDied),reportDoseEncounterIds:doseIds,...(recordedRig?{reportRig:recordedRig}:{})}]
 })
}
