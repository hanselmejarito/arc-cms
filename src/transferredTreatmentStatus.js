// Only show a treatment outcome for a verified accepted referral and available dose history.
export function transferredTreatmentStatus(encounter, doses, caseInfo) {
 if(encounter?.remark!=='Transferred'||!encounter.receivingEncounterId||!encounter.reportDoseEncounterIds?.includes(encounter.receivingEncounterId))return ''
 const linked=(doses||[]).filter(d=>encounter.reportDoseEncounterIds.includes(d.encounterId))
 if(!linked.some(d=>d.day==='D0'))return ''
 const normalized=linked.map(d=>({...d,encounterId:encounter.id}))
 return caseInfo({...encounter,died:!!(encounter.died||encounter.reportDied)},normalized).status
}
