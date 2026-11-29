export function boosterReportRows(encounters, branches) {
 return branches.map(branch=>{
  const items=(encounters||[]).filter(e=>e.branch===branch&&e.reportAdmissionKind!=='Referral')
  const booster=items.filter(e=>e.booster)
  return [branch,booster.filter(e=>e.billing==='PhilHealth').length,booster.filter(e=>e.billing==='Walk-in').length,booster.filter(e=>!['PhilHealth','Walk-in'].includes(e.billing)).length,booster.length,items.filter(e=>e.preExp).length,items.filter(e=>!e.preExp&&!e.booster&&e.category!=='I'&&e.pepEligible).length]
 })
}
