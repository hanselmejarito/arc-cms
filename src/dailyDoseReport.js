// Count clinic doses by administration branch/date; external records are separate.
export function dailyDoseRows(doses, branch, inPeriod, period) {
 const days=['D0','D3','D7','D14','D21/D28','OTHER']
 const groups=new Map()
 for(const d of doses||[]){
  if(!d.date||!d.branch||(branch!=='All branches'&&d.branch!==branch)||!inPeriod(d.date,period)) continue
  const key=JSON.stringify([d.branch,d.date])
  if(!groups.has(key))groups.set(key,{branch:d.branch,date:d.date,counts:Object.fromEntries(days.map(day=>[day,0])),external:0})
  const row=groups.get(key)
  if(d.externalFacility){row.external++;continue}
  const day=['D21','D28'].includes(d.day)?'D21/D28':days.includes(d.day)?d.day:'OTHER'
  row.counts[day]++
 }
 return [...groups.values()].sort((a,b)=>b.date.localeCompare(a.date)||a.branch.localeCompare(b.branch)).map(row=>[row.branch,row.date,...days.map(day=>row.counts[day]),days.reduce((sum,day)=>sum+row.counts[day],0),row.external])
}
