import { describe, expect, test } from 'bun:test'
import {
  buildClassifierUnavailableMessage,
  buildYoloRejectionMessage,
  isClassifierDenial,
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
