// Each cell counts distinct patients who have the row flag and at least one matching admission.
export function patientFlagMatrix(encounters, patients) {
 const people=new Map((patients||[]).map(p=>[p.id,p]))
 const cases=(encounters||[]).filter(e=>e.patientId&&e.reportAdmissionKind!=='Referral')
 const groups=[['Senior','senior'],['PWD','pwd'],['Vetmed','vetmed']]
 const count=(rows,match=()=>true)=>new Set(rows.filter(match).map(e=>e.patientId)).size
 const summarize=(label,rows)=>[label,count(rows),count(rows,e=>people.get(e.patientId)?.philhealth),...['I','II','III'].map(c=>count(rows,e=>!e.preExp&&e.category===c)),count(rows,e=>!!e.booster),count(rows,e=>!!e.preExp),count(rows,e=>!e.preExp&&!e.booster&&e.category!=='I'&&!!e.pepEligible)]
 const rows=groups.map(([label,key])=>summarize(label,cases.filter(e=>people.get(e.patientId)?.[key])))
 rows.push(summarize('Total',cases.filter(e=>groups.some(([,key])=>people.get(e.patientId)?.[key]))))
 return rows
}
