// Unit coverage for the pure lookup/diagnostic helpers behind ProviderManager.

import { describe, expect, test } from 'bun:test'
import type {
  AtomicChatReadiness,
  OllamaGenerationReadiness,
} from 'src/providers/presets/providerDiscovery.js'
import {
  describeAtomicChatSelectionIssue,
  describeOllamaSelectionIssue,
} from 'src/providers/ui/providerLookups.js'

describe('describeAtomicChatSelectionIssue', () => {
  const BASE_URL = 'http://127.0.0.1:1337/v1'

  test('an unreachable server names the endpoint and how to fix it', () => {
    const message = describeAtomicChatSelectionIssue(
      { state: 'unreachable' },
      BASE_URL,
    )
    expect(message).toBe(
      `Could not reach Atomic Chat at ${BASE_URL}. Start the Atomic Chat app first, or enter the endpoint manually.`,
    )
  })

  test('a reachable server with no models says so instead', () => {
    const message = describeAtomicChatSelectionIssue(
      { state: 'no_models' },
      BASE_URL,
    )
    expect(message).toContain('no models are loaded')
    expect(message).not.toContain('Could not reach')
  })

  test('a ready server has no issue to describe', () => {
    // The caller renders this string unconditionally, so a non-empty return
    // for the healthy case would print a phantom error.
    const readiness: AtomicChatReadiness = { state: 'ready', models: ['m'] }
    expect(describeAtomicChatSelectionIssue(readiness, BASE_URL)).toBe('')
  })

  test('a secret in the base URL is redacted before it reaches the screen', () => {
    const message = describeAtomicChatSelectionIssue(
      { state: 'unreachable' },
      'http://127.0.0.1:1337/v1?api_key=sekret',
    )
    expect(message).not.toContain('sekret')
    expect(message).toContain('redacted')
  })
})

describe('describeOllamaSelectionIssue', () => {
  const BASE_URL = 'http://localhost:11434/v1'
  const readiness = (
    overrides: Partial<OllamaGenerationReadiness>,
  ): OllamaGenerationReadiness => ({
    state: 'ready',
    models: [],
    ...overrides,
  })

  test('an unreachable daemon names the endpoint', () => {
    expect(
      describeOllamaSelectionIssue(readiness({ state: 'unreachable' }), BASE_URL),
    ).toBe(
      `Could not reach Ollama at ${BASE_URL}. Start Ollama first, or enter the endpoint manually.`,
    )
  })

  test('a running daemon with no models suggests pulling one', () => {
    const message = describeOllamaSelectionIssue(
      readiness({ state: 'no_models' }),
      BASE_URL,
    )
    expect(message).toContain('no installed models were found')
    expect(message).not.toContain('Could not reach')
  })

  test('a failed generation probe names the model it probed', () => {
    const message = describeOllamaSelectionIssue(
      readiness({ state: 'generation_failed', probeModel: 'qwen2.5-coder:7b' }),
      BASE_URL,
    )
    expect(message).toContain('a generation probe failed for qwen2.5-coder:7b')
    expect(message).toContain('ollama run qwen2.5-coder:7b')
  })

  test('a failed probe with no model named falls back to a generic phrase', () => {
    const message = describeOllamaSelectionIssue(
      readiness({ state: 'generation_failed' }),
      BASE_URL,
    )
    expect(message).toContain('probe failed for the selected model')
    expect(message).not.toContain('undefined')
  })

  test('the probe detail is appended when present, and nothing when absent', () => {
    expect(
      describeOllamaSelectionIssue(
        readiness({
          state: 'generation_failed',
          probeModel: 'm',
          detail: 'connection reset',
        }),
        BASE_URL,
      ),
    ).toContain('Details: connection reset.')
    expect(
      describeOllamaSelectionIssue(
        readiness({ state: 'generation_failed', probeModel: 'm' }),
        BASE_URL,
      ),
    ).not.toContain('Details:')
  })

  test('a ready daemon has no issue to describe', () => {
    expect(describeOllamaSelectionIssue(readiness({}), BASE_URL)).toBe('')
  })

  test('a secret in the base URL is redacted before it reaches the screen', () => {
    const message = describeOllamaSelectionIssue(
      readiness({ state: 'unreachable' }),
      'http://localhost:11434/v1?token=sekret',
    )
    expect(message).not.toContain('sekret')
    expect(message).toContain('redacted')
  })
})
