import assert from 'node:assert/strict'
import { accessibleDoseEncounterIds } from '../lib/referralDoseAccess'
const a={id:'a',patientId:'p',continuedFromEncounterId:null,receivingEncounterId:'b'}, b={id:'b',patientId:'p',continuedFromEncounterId:'a',receivingEncounterId:'c'}, c={id:'c',patientId:'p',continuedFromEncounterId:'b',receivingEncounterId:null}
const refs=[{encounterId:'a',receivingEncounterId:'b',status:'Accepted'},{encounterId:'b',receivingEncounterId:'c',status:'Accepted'}]
assert.deepEqual([...accessibleDoseEncounterIds([a],refs,[a,b,c])].sort(),['a','b','c'])
assert.deepEqual([...accessibleDoseEncounterIds([c],refs,[a,b,c])].sort(),['a','b','c'])
assert.deepEqual([...accessibleDoseEncounterIds([a],[refs[0],{...refs[1],status:'Pending acceptance'}],[a,b,c])].sort(),['a','b'])
assert.deepEqual([...accessibleDoseEncounterIds([a],refs,[a,b,{...c,patientId:'different'}])].sort(),['a','b'])
assert.deepEqual([...accessibleDoseEncounterIds([a],refs,[a,{...b,continuedFromEncounterId:'other'},c])],['a'])
console.log('Referral chain access respects accepted links and patient identity: PASS')
