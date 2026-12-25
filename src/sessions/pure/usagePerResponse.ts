import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

export type ResponseUsage = { model: string | undefined; usage: Usage }

/**
 * The usage of each API response in `entries`, once, in the order they came.
 *
 * One API response is written as one transcript entry PER CONTENT BLOCK,
 * each carrying the message_start usage and the last one the final output
 * count (content_block_stop / message_delta in
 * src/providers/shims/claude/streaming.ts). So a `message.id` counts once, at
 * the max of each field over its entries — the rule `collectRows` applies in
 * scripts/bench/ab/session-cache-ab.ts. Summing them read a 25-response
 * session back at 2.1× its cache reads. An entry without an id stands alone,
 * and a missing field is 0 (compaction zeroes stale entries; older
 * transcripts predate the cache fields).
 *
 * A fork's file opens with its parent's entries. A caller that reads several
 * files hands them all one `counted`, parents first: a response already in it
 * is left out, and the ones counted here are added.
 */
export function usagePerResponse(
  entries: Iterable<unknown>,
  counted: Set<string> = new Set(),
): ResponseUsage[] {
  const responses: ResponseUsage[] = []
  const byId = new Map<string, ResponseUsage>()
  for (const raw of entries) {
    const entry = raw as {
      type?: string
      message?: { id?: unknown; model?: string; usage?: Partial<Usage> }
    } | null
    if (entry?.type !== 'assistant' || !entry.message?.usage) continue
    const { id, model, usage } = entry.message
    const normalized: Usage = {
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      // Preserve TTL breakdown so `calculateUSDCost` can bill the 1h ephemeral
      // bucket at the correct 2× rate instead of the 1.25× 5m fallback.
      cache_creation: usage.cache_creation,
    } as Usage
    const response = { model, usage: normalized }
    if (typeof id === 'string') {
      if (counted.has(id)) continue
      const seen = byId.get(id)
      if (seen) {
        seen.usage = maxUsage(seen.usage, normalized)
        continue
      }
      byId.set(id, response)
    }
    responses.push(response)
  }
  for (const id of byId.keys()) counted.add(id)
  return responses
}

/** Field-wise max of two sightings of one response's usage. */
function maxUsage(a: Usage, b: Usage): Usage {
  const ttl =
    a.cache_creation || b.cache_creation
      ? {
          ephemeral_5m_input_tokens: Math.max(
            a.cache_creation?.ephemeral_5m_input_tokens ?? 0,
            b.cache_creation?.ephemeral_5m_input_tokens ?? 0,
          ),
          ephemeral_1h_input_tokens: Math.max(
            a.cache_creation?.ephemeral_1h_input_tokens ?? 0,
            b.cache_creation?.ephemeral_1h_input_tokens ?? 0,
          ),
        }
      : a.cache_creation
  return {
    input_tokens: Math.max(a.input_tokens, b.input_tokens),
    output_tokens: Math.max(a.output_tokens, b.output_tokens),
    cache_creation_input_tokens: Math.max(
      a.cache_creation_input_tokens ?? 0,
      b.cache_creation_input_tokens ?? 0,
    ),
    cache_read_input_tokens: Math.max(
      a.cache_read_input_tokens ?? 0,
      b.cache_read_input_tokens ?? 0,
    ),
    cache_creation: ttl,
  } as Usage
}
