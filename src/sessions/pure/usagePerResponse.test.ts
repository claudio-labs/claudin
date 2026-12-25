/**
 * The count of one per API response that the cost replay, /usage and /stats
 * share. The replay's own cases are in src/agent/cost-tracker.recompute.test.ts.
 */
import { describe, expect, test } from 'bun:test'
import { usagePerResponse } from 'src/sessions/pure/usagePerResponse.js'

const MODEL = 'claude-sonnet-5-6'

function entry(id: string | undefined, usage: Record<string, unknown>): Record<string, unknown> {
  return { type: 'assistant', message: { id, model: MODEL, usage } }
}

describe('usagePerResponse', () => {
  test('a response written as several entries counts once, at the max of each field', () => {
    const start = {
      input_tokens: 3,
      output_tokens: 1,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 40,
    }

    const responses = usagePerResponse([
      entry('msg_1', start),
      entry('msg_1', { ...start, output_tokens: 250 }),
      entry('msg_1', start),
      entry('msg_2', { input_tokens: 5, output_tokens: 7 }),
    ])

    expect(responses).toHaveLength(2)
    expect(responses[0]).toMatchObject({ model: MODEL, usage: { ...start, output_tokens: 250 } })
    // Older transcripts predate the cache fields.
    expect(responses[1]!.usage).toMatchObject({
      input_tokens: 5,
      output_tokens: 7,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    })
  })

  test('the TTL split survives an entry that lacks it', () => {
    const split = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40 }

    const [response] = usagePerResponse([
      entry('msg_1', { input_tokens: 1, output_tokens: 1, cache_creation: split }),
      entry('msg_1', { input_tokens: 1, output_tokens: 9 }),
    ])

    expect(response!.usage.cache_creation).toEqual(split)
  })

  test('entries without an id stand alone', () => {
    const usage = { input_tokens: 2, output_tokens: 2 }

    expect(usagePerResponse([entry(undefined, usage), entry(undefined, usage)])).toHaveLength(2)
  })

  test('only assistant entries that carry usage count', () => {
    const usage = { input_tokens: 2, output_tokens: 2 }

    expect(
      usagePerResponse([
        null,
        { type: 'assistant' },
        { type: 'assistant', message: { id: 'msg_1', model: MODEL } },
        { type: 'user', message: { id: 'msg_2', usage } },
      ]),
    ).toEqual([])
  })

  test('a response an earlier file counted is left out of the next', () => {
    const parent = [
      entry('msg_1', { input_tokens: 1, output_tokens: 10 }),
      entry('msg_2', { input_tokens: 1, output_tokens: 20 }),
    ]
    const counted = new Set<string>()

    expect(usagePerResponse(parent, counted)).toHaveLength(2)
    // A fork's file opens with its parent's entries.
    const fork = usagePerResponse([...parent, entry('msg_3', { input_tokens: 1, output_tokens: 30 })], counted)

    expect(fork.map(({ usage }) => usage.output_tokens)).toEqual([30])
  })
})
