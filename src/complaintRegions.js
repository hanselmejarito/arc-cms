export const complaintRegionGroups = {
  'Head and neck': ['Head', 'Hair / scalp', 'Face', 'Eye', 'Ear', 'Nose', 'Mouth', 'Beard area', 'Neck'],
  Torso: ['Torso', 'Chest', 'Nipple', 'Abdomen', 'Navel', 'Back', 'Lower back', 'Waist', 'Hip', 'Groin', 'Buttocks'],
  'Arm and hand': ['Upper extremity', 'Shoulder', 'Armpit', 'Upper arm', 'Elbow', 'Forearm', 'Wrist', 'Hand', 'Thumb', 'Index finger', 'Middle finger', 'Ring finger', 'Little finger'],
  'Leg and foot': ['Lower extremity', 'Leg', 'Thigh', 'Knee', 'Shin', 'Calf', 'Ankle', 'Foot', 'Instep', 'Heel', 'Arch of foot', 'Ball of foot', 'Toes', 'Big toe', 'Toenail'],
}
export const complaintRegionNames = Object.values(complaintRegionGroups).flat()
export const complaintSides = [['L', 'Left'], ['R', 'Right'], ['Both', 'Both']]
export const complaintViews = ['Front', 'Back', 'Both']
const frontOnly = new Set(['Face', 'Eye', 'Nose', 'Mouth', 'Beard area', 'Chest', 'Nipple', 'Abdomen', 'Navel', 'Groin', 'Shin'])
const backOnly = new Set(['Back', 'Lower back', 'Buttocks', 'Calf'])
const midline = new Set(['Head', 'Hair / scalp', 'Face', 'Nose', 'Mouth', 'Beard area', 'Neck', 'Torso', 'Chest', 'Abdomen', 'Back', 'Lower back', 'Waist', 'Groin'])
const center = ['Center', 'Center']

export function siteOptions(region) {
  const views = frontOnly.has(region) ? ['Front'] : backOnly.has(region) ? ['Back'] : complaintViews
  const sides = region === 'Navel' ? [center] : midline.has(region) ? [...complaintSides, center] : complaintSides
  return { sides, views }
}

export function newSite(region) {
  const { sides, views } = siteOptions(region)
  return { region, side: sides.length === 1 ? sides[0][0] : '', view: views.length === 1 ? views[0] : '' }
}

export function validSite(entry) {
  if (!entry?.region) return false
  const { sides, views } = siteOptions(entry.region)
  return sides.some(([key]) => key === entry.side) && views.includes(entry.view)
}

export const complaintRegionsOf = record => record?.complaintRegions?.length
  ? record.complaintRegions
  : record?.site ? [{ region: record.site, side: record.side || '', view: record.bodyView || '' }] : []
export const complaintRegionText = record => complaintRegionsOf(record).filter(site => site.region).map(({region, side, view}) => {
  const sideLabel = side === 'Both' ? 'Both sides' : siteOptions(region).sides.find(([key]) => key === side)?.[1] || ''
  const viewLabel = view === 'Both' ? 'Front and Back' : view
  return [sideLabel, region].filter(Boolean).join(' ') + (viewLabel ? ' (' + viewLabel + ')' : '')
}).join('; ')
