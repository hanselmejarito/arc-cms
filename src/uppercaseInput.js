export function uppercaseTypedText(event) {
  const target = event.target
  if (!target || event.nativeEvent?.isComposing) return
  const tag = target.tagName?.toLowerCase()
  if (tag !== 'textarea' && (tag !== 'input' || !['text','search','email','password','tel','url'].includes(target.type))) return
  const original = target.value
  const upper = original.toUpperCase()
  if (upper === original) return
  const start = target.selectionStart, end = target.selectionEnd
  target.value = upper
  if (start != null && end != null) {
    try { target.setSelectionRange(original.slice(0,start).toUpperCase().length, original.slice(0,end).toUpperCase().length) } catch {}
  }
}
