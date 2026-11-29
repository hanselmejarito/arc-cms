import assert from 'node:assert/strict'
import { admissionKindsForReport } from '../lib/admissionReport'
const record=(id:string,patientId:string,date:string,continuedFromEncounterId:string|null=null)=>({id,patientId,date,time:'10:00',createdAt:new Date(date+'T02:00:00Z'),continuedFromEncounterId})
const all=[record('first','a','2026-11-01'),record('second','a','2026-11-20'),record('referral','a','2026-11-21','second'),record('same-name-other-id','b','2026-11-21')]
const groups=new Map([['second',['second','referral']],['referral',['second','referral']]])
const result=admissionKindsForReport(all,groups)
assert.deepEqual([...result.values()],['New','Returning','Referral','New'])
assert.equal(admissionKindsForReport(all.slice(0,1),groups).get('first'),'New')
console.log('Admission classifications and referral continuation: PASS')
