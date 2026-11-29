export type AdmissionForReport = { id: string; patientId: string; date: string; time: string; createdAt: Date; continuedFromEncounterId: string | null }
export function admissionKindsForReport(encounters: AdmissionForReport[], groups: Map<string, string[]>) {
 const ordered=[...encounters].sort((a,b)=>a.date.localeCompare(b.date)||a.time.localeCompare(b.time)||a.createdAt.getTime()-b.createdAt.getTime()||a.id.localeCompare(b.id))
 const seen=new Set<string>()
 const result=new Map<string,'New'|'Returning'|'Referral'>()
 for(const encounter of ordered){
  const referral=!!encounter.continuedFromEncounterId&&(groups.get(encounter.id)||[]).includes(encounter.continuedFromEncounterId)
  if(referral){result.set(encounter.id,'Referral');continue}
  result.set(encounter.id,seen.has(encounter.patientId)?'Returning':'New')
  seen.add(encounter.patientId)
 }
 return result
}
