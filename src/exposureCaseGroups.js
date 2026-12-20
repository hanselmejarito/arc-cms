// Group explicitly linked referrals; never merge unrelated visits by patient name.
export function consolidatedExposureCases(encounters, doses = []) {
 const cases=(encounters||[]).filter(e=>!e.past&&!e.preExp&&e.rer)
 const byId=new Map(cases.map(e=>[e.id,e])), parent=new Map(cases.map(e=>[e.id,e.id]))
 const root=id=>{while(parent.get(id)!==id){id=parent.get(id)}return id}
 for(const e of cases){for(const id of [e.continuedFromEncounterId,e.receivingEncounterId]){const other=byId.get(id);const verified=!Array.isArray(e.reportDoseEncounterIds)||e.reportDoseEncounterIds.includes(id);if(other&&other.patientId===e.patientId&&verified){const a=root(e.id),b=root(other.id);if(a!==b)parent.set(b,a)}}}
 // A branch may see only part of an accepted chain, including non-adjacent visits.
 const visibleOrigins = new Map()
 for (const e of cases) {
   const origin = e.reportOrigin?.id
   if (!origin || !e.reportDoseEncounterIds?.includes(origin)) continue
   const previous = visibleOrigins.get(origin)
   if (previous && previous.patientId === e.patientId) parent.set(root(e.id), root(previous.id))
   else visibleOrigins.set(origin,e)
 }
 const latest = new Map()
 for (const dose of doses) {
   if (dose.externalFacility || !dose.date || !dose.branch) continue
   const previous = latest.get(dose.encounterId)
   if (!previous || later(dose,previous)) latest.set(dose.encounterId,dose)
 }
 const groups=new Map()
 for(const e of cases){const key=root(e.id);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e)}
 return [...groups.values()].flatMap(group=>{
  const ids=new Set(group.map(e=>e.id))
  const originals=group.filter(e=>!e.continuedFromEncounterId||!ids.has(e.continuedFromEncounterId))
  const first=(originals.length?originals:group).slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.id).localeCompare(String(b.id)))[0]
  if (!first.reportOrigin && first.continuedFromEncounterId && !ids.has(first.continuedFromEncounterId) && (!Array.isArray(first.reportDoseEncounterIds)||first.reportDoseEncounterIds.includes(first.continuedFromEncounterId))) return []
  const doseIds=[...new Set(group.flatMap(e=>[e.id,...(e.reportDoseEncounterIds||[e.receivingEncounterId])]).filter(Boolean))]
  const recordedRig = group.map(e=>e.reportRig).find(Boolean)
  const last = doseIds.map(id => latest.get(id)).filter(Boolean)
    .reduce((a,b) => !a || later(b,a) ? b : a,null)
  const branch = last?.branch || first.reportOrigin?.branch || first.branch
  const date = first.reportOrigin?.date || first.date
  return [{...first,branch,date,died:group.some(e=>e.died||e.reportDied),reportDoseEncounterIds:doseIds,...(recordedRig?{reportRig:recordedRig}:{})}]
 })
}

function later(a,b) {
  if (a.date !== b.date) return a.date > b.date
  if (a.time && b.time && a.time !== b.time) return minutes(a.time) > minutes(b.time)
  return Number(a.day.slice(1)) > Number(b.day.slice(1))
}

function minutes(time) {
  const [,hour,minute,period] = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?/i) || []
  return (period ? Number(hour)%12 + (period.toUpperCase()==='PM'?12:0) : Number(hour))*60 + Number(minute)
}
