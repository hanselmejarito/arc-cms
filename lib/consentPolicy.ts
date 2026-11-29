export function missingRequiredConsent(existingSignature: unknown, submittedSignature: unknown, savingRer: boolean): boolean {
 if (!savingRer) return false
 return !(typeof existingSignature === 'string' && existingSignature.trim()) && !(typeof submittedSignature === 'string' && submittedSignature.trim())
}
