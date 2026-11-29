// Patient flags are distinct people; treatment types and categories are admissions.
export function branchPatientSummary(encounters, patients, branches, allBranches) {
 const byId=new Map((patients||[]).map(p=>[p.id,p]))
 const cases=(encounters||[]).filter(e=>e.reportAdmissionKind!=='Referral')
 const summarize=items=>{
  const ids=new Set(items.map(e=>e.patientId).filter(Boolean))
  const countFlag=key=>[...ids].filter(id=>byId.get(id)?.[key]).length
  return [ids.size,countFlag('senior'),countFlag('pwd'),countFlag('vetmed'),countFlag('philhealth'),items.filter(e=>!e.preExp&&!e.booster&&e.category!=='I'&&e.pepEligible).length,items.filter(e=>e.booster).length,items.filter(e=>e.preExp).length,...['I','II','III'].map(category=>items.filter(e=>!e.preExp&&e.category===category).length)]
 }
 const rows=branches.map(branch=>[branch,...summarize(cases.filter(e=>e.branch===branch))])
 if(allBranches)rows.push(['Total',...summarize(cases)])
 return rows
}
