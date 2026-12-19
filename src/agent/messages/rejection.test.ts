import { describe, expect, test } from 'bun:test'
import {
  buildClassifierUnavailableMessage,
  buildYoloRejectionMessage,
  isClassifierDenial,
  withHookRewriteNote,
} from 'src/agent/messages/rejection.js'

// Census 12-18 (mac octopus rtk denials): the note that tells the model a
// PreToolUse hook rewrote its call is appended to the denial
// (toolExecution.hookRewrite.test.ts drives it). These pin what the note must
// leave alone: the message the classifier denial is built from, and the prefix
// isClassifierDenial reads to render it short.
describe('buildYoloRejectionMessage, what an appended note must keep', () => {
  const PREFIX = 'Permission for this action has been denied. Reason: '

  test('the reason sits right after the prefix isClassifierDenial reads', () => {
    const message = buildYoloRejectionMessage('looks risky')
    expect(message).toStartWith(`${PREFIX}looks risky. `)
    expect(isClassifierDenial(message)).toBe(true)
  })

  test('text appended after the message keeps it a classifier denial', () => {
    expect(isClassifierDenial(`${buildYoloRejectionMessage('looks risky')}\n\nNote: appended.`)).toBe(true)
  })

  test('the message itself names no hook: the note belongs only to rewritten calls', () => {
    expect(buildYoloRejectionMessage('looks risky')).not.toMatch(/hook/i)
  })
})

describe('withHookRewriteNote', () => {
  const DENIAL = buildYoloRejectionMessage('looks risky')
  const REWRITE = { originalInput: { command: 'grep -rn x .', description: 'find x' }, hookName: 'PreToolUse:Bash' }
  const JUDGED = { command: 'rtk grep -rn x .', description: 'find x' }

  test('appends a note naming the hook, with only the fields the hook changed, JSON-quoted', () => {
    const note = withHookRewriteNote(DENIAL, REWRITE, 'Bash', JUDGED).slice(DENIAL.length)

    expect(note).toStartWith('\n\nNote: a PreToolUse hook in the settings (PreToolUse:Bash) rewrote this Bash call')
    expect(note).toContain('You sent {"command":"grep -rn x ."};')
    expect(note).toContain('has {"command":"rtk grep -rn x ."}.')
    expect(note).not.toContain('find x')
    expect(note).toContain('Re-sending gets the same rewrite')
  })

  test('the message before the note is untouched, so a classifier denial stays one', () => {
    const message = withHookRewriteNote(DENIAL, REWRITE, 'Bash', JUDGED)
    expect(message).toStartWith(DENIAL)
    expect(isClassifierDenial(message)).toBe(true)
  })

  test('no rewrite, or one that changed no field, returns the message as is', () => {
    expect(withHookRewriteNote(DENIAL, undefined, 'Bash', JUDGED)).toBe(DENIAL)
    expect(withHookRewriteNote(DENIAL, { ...REWRITE, originalInput: { ...JUDGED } }, 'Bash', JUDGED)).toBe(DENIAL)
  })

  test('a field the hook added or dropped counts as changed', () => {
    const added = withHookRewriteNote('denied', { ...REWRITE, originalInput: { command: 'ls' } }, 'Bash', {
      command: 'ls',
      timeout: 5,
    })
    expect(added).toContain('has {"timeout":5}.')
  })

  test('a long rewritten value is cut, so a rewritten file is not carried twice in full', () => {
    const content = 'x'.repeat(5_000)
    const message = withHookRewriteNote(
      'denied',
      { originalInput: { file_path: '/a', content: 'short' }, hookName: 'PreToolUse:Write' },
      'Write',
      { file_path: '/a', content },
    )
    expect(message).toContain('… [truncated')
    expect(message.length).toBeLessThan(1_500)
  })
})

describe('buildClassifierUnavailableMessage', () => {
  test('strips the UI-only alias suffix from the model id', () => {
    const message = buildClassifierUnavailableMessage(
      'Bash',
      'claude-opus-4-8[1m]',
    )
    expect(message).toContain('claude-opus-4-8 is temporarily unavailable')
    expect(message).not.toContain('[1m]')
  })

  test('leaves an already-normalized model id unchanged', () => {
    const message = buildClassifierUnavailableMessage(
      'Bash',
      'claude-opus-4-8',
    )
    expect(message).toContain('claude-opus-4-8 is temporarily unavailable')
  })
})
