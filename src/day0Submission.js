export function day0Submission(selection, details) {
  if (selection !== 'local') return { given: false }
  return { ...details, given: true }
}
