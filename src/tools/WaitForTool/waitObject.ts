// Kept separate from WaitForTool.ts (like toolName.ts) so the collapsed group
// can name a wait without loading the tool.

const LEADING_WAIT_RE = /^wait(?:ing)?(?:\s+|$)/i
const PREPOSITION_RE = /^(?:for|until|on)\s/i

/**
 * What follows "Waiting" and "Waited": "for CI on PR 436", "until the server
 * answers". The model's own words, minus the "Wait" it may have led with.
 */
export function waitObject(description: unknown): string {
  const text = typeof description === 'string' ? description.trim().replace(LEADING_WAIT_RE, '') : ''
  if (text === '') return 'for output'
  return PREPOSITION_RE.test(text) ? text : `for ${text}`
}
