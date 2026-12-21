const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict')
function load(file, deps = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const out = {}
  new Function('exports', 'require', code)(out, name => deps[name] || require(name))
  return out
}
const server = load('lib/clinical.ts')
const client = load('src/data.js', { './complaintRegions.js':load('src/complaintRegions.js'), './timeFormat': load('src/timeFormat.js'), '../lib/shiftPreview': load('lib/shiftPreview.ts') })
const e = { id: 'test', date: '2026-11-01', biteDate: '2026-11-01', rer: true, died: false, preExp: false, booster: false, category: 'III', pepEligible: true, regimen: 'ID', remark: '', animalStatus: 'Alive' }
const base = [{ encounterId: 'test', day: 'D0', date: '2026-11-01', animalStatus: 'Alive' }, { encounterId: 'test', day: 'D3', date: '2026-11-04', animalStatus: 'Alive' }, { encounterId: 'test', day: 'D7', date: '2026-11-08', animalStatus: 'Alive' }]
const optional = { ...e, day14Workflow: 'optional', animalStatus: 'Dead' }
const clinicalSource = fs.readFileSync('src/screens/Clinical.jsx', 'utf8')
const helpers = clinicalSource.slice(clinicalSource.indexOf('function displayedDoseDays('), clinicalSource.indexOf("import { OtherTreatmentHistory"))
const helperJs = ts.transpileModule(helpers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const { doseAdvice } = new Function('protocolOf', 'linkedDoses', 'addDays', 'seriesStart', 'dayLabel', 'fmt', helperJs + '; return { doseAdvice }')(client.protocolOf, client.linkedDoses, client.addDays, client.seriesStart, client.dayLabel, client.fmt)
assert.equal(doseAdvice(optional, base, 'D14', '2026-11-15'), 'This historical dose requires clinical review.')
assert.equal(doseAdvice(optional, base, 'unknown', '2026-11-15'), 'This historical dose requires clinical review.')
assert.equal(doseAdvice(optional, base, 'D28', '2026-11-29'), 'Optional dose recorded.')
const patient = { id: 'patient', name: 'Synthetic', birthday: '1990-01-01', sex: 'Male', address: 'Synthetic' }
for (const engine of [server, client]) {
  assert.equal(engine.protocolOf(optional, base).days.some(([day]) => day === 'D14'), false)
  assert.equal(engine.caseInfo(optional, base).status, 'Complete')
  const with14 = [...base, { encounterId: 'test', day: 'D14', date: '2026-11-15', animalStatus: 'Dead' }]
  assert.equal(engine.protocolOf(optional, with14).days.some(([day]) => day === 'D14'), false)
  assert.equal(engine.caseInfo(optional, with14).status, 'Complete')
  const completed = [...base, { encounterId: 'test', day: 'D28', date: '2026-11-29', animalStatus: 'Alive' }]
  assert.equal(engine.caseInfo(optional, completed).status, 'Complete')
  assert.equal(engine.protocolOf({ ...e, day14Workflow: 'legacy', animalStatus: 'Dead' }, base).days.some(([day]) => day === 'D14'), false)
  assert.equal(engine.protocolOf({ ...e, regimen: 'IM' }, base).days.some(([day]) => day === 'D14'), true)
}
const reportCase = { ...optional, patientId: patient.id, registry: 'TEST-1', erig: {}, wound: [] }
assert.equal(client.registryRows([reportCase], base, [patient])[0].d14, '')
const reportedDose = { encounterId: 'test', day: 'D14', date: '2026-11-15', animalStatus: 'Dead' }
assert.equal(client.registryRows([reportCase], [...base, reportedDose], [patient])[0].d14, '2026-11-15')
async function checkStockPath() {
  const consumed = []
  const dose = load('lib/doses.ts', { '../src/doseSide.js': load('src/doseSide.js'), './auth.js': { servicingBranch: () => 'Guimba' }, './clinical.js': server, './ids.js': { nextId: async () => 'movement' }, './inventory.js': { doseUses: () => 2, applyConsume: async (_tx, item, branch, uses, batch) => { consumed.push({ item, branch, uses, batch }); return { line: { batch, shift: 'MS', date: server.clinicDate(new Date()) }, vials: 0 } } }, './staffSignatures.js': {}, './nurseDuty.js': {} })
  const stored = []
  let updates = 0
  const tx = { dose: { create: async x => { stored.push(x.data); return x.data } }, encounter: { update: async () => { updates++; return {} } }, movement: { create: async x => x.data } }
  await assert.rejects(() => dose.createDoseInTx(tx, { ...optional, branch: 'Guimba', brand: 'Bioshoot', vaccine: 'PVRV', registry: 'TEST' }, { day: 'D28', date: '2026-11-15', time: '09:00', dose: '0.1 mL � 2 sites ID', side: 'L/R', animalStatus: '', vaccinator: 'Synthetic', batch: 'batch' }, 'Synthetic', base), /Select the status/ )
  const result = await dose.createDoseInTx(tx, { ...optional, branch: 'Guimba', brand: 'Bioshoot', vaccine: 'PVRV', registry: 'TEST' }, { day: 'D28', date: '2026-11-15', time: '09:00', dose: '0.1 mL × 2 sites ID', side: 'L/R', animalStatus: 'Dead', vaccinator: 'Synthetic', batch: 'batch' }, 'Synthetic', base)
  assert.equal(result.created.day, 'D28')
  assert.equal(result.created.side, 'L/R')
  assert.deepEqual(consumed, [{ item: 'Bioshoot', branch: 'Guimba', uses: 2, batch: 'batch' }])
  assert.equal(result.movement.uses, 2)
  assert.equal(stored.length, 1)
  assert.equal(updates, 1, 'The selected status must be saved')
  await dose.createDoseInTx(tx, { ...optional, branch: 'Guimba', brand: 'Bioshoot', vaccine: 'PVRV', registry: 'TEST' }, { day: 'D28', date: '2026-11-15', time: '09:00', dose: '0.1 mL × 2 sites ID', side: 'L/R', animalStatus: 'Dead', vaccinator: 'Synthetic', batch: 'batch' }, 'Synthetic', base)
  assert.equal(stored[1].animalStatus, 'Dead')
  assert.equal(updates, 2, 'The selected animal status must be saved with the dose')
}
checkStockPath().then(() => console.log('Historical Day 14 and optional dose stock checks passed')).catch(error => { console.error(error); process.exitCode = 1 })
