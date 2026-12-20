import { complaintRegionsOf } from './complaintRegions'
const points={Head:{L:[138,31],R:[114,31]},'Upper extremity':{L:[174,120],R:[78,120]},Hand:{L:[183,186],R:[64,186]},Torso:{L:[138,110],R:[112,110]},'Lower extremity':{L:[144,246],R:[108,246]},Foot:{L:[147,318],R:[100,318]}}
// Approximate landmarks in the front image, mirrored around the body midline.
const landmarks = {
  'Hair / scalp':[131,20], Face:[131,35], Eye:[131,32], Ear:[141,34],
  Nose:[128,36], Mouth:[128,40], 'Beard area':[130,44], Neck:[132,52],
  Shoulder:[159,66], Armpit:[151,84], 'Upper arm':[168,95], Elbow:[174,122],
  Forearm:[179,148], Wrist:[184,170], Thumb:[178,183], 'Index finger':[181,194],
  'Middle finger':[185,196], 'Ring finger':[188,194], 'Little finger':[191,191],
  Chest:[140,83], Nipple:[143,90], Abdomen:[135,124], Navel:[128,126],
  Back:[140,97], 'Lower back':[138,136], Waist:[148,130], Hip:[151,151],
  Groin:[130,164], Buttocks:[141,161], Thigh:[145,198], Leg:[145,251],
  Knee:[144,232], Shin:[145,260], Calf:[145,262], Ankle:[145,301],
  Instep:[146,315], Heel:[143,311], 'Arch of foot':[142,316],
  'Ball of foot':[146,321], Toes:[148,325], 'Big toe':[141,325], Toenail:[146,326],
}
for (const [name,[x,y]] of Object.entries(landmarks)) {
  points[name] = { L:[x,y], R:[252-x,y] }
}
// The back diagram reverses horizontal orientation from the front diagram.
export function bodySitePoint(site,side,view){const point=side==='Center'&&points[site]? [126,points[site].L[1]] : points[site]?.[side];if(!point||!['Front','Back'].includes(view))return null;return view==='Back'?[472-point[0],point[1]]:point}

export function complaintPoints(record) {
  return complaintRegionsOf(record).flatMap(({ region, side, view }) => {
    const sides = side === 'Both' ? ['L', 'R'] : [side]
    const views = view === 'Both' ? ['Front', 'Back'] : [view]
    return views.flatMap(location => sides.map(value => bodySitePoint(region, value, location)).filter(Boolean))
  })
}
