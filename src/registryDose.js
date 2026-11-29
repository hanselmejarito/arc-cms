export function registryDoseLabel(date, branch, registryBranch, external = false) {
  if (!date) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date)
  if (!match) return ''
  return `${match[2]}/${match[3]}/${match[1].slice(2)}${branch && (external || (registryBranch && branch !== registryBranch)) ? ' - '+branch : ''}`
}
