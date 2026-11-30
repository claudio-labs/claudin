/**
 * gemini-cli's retry nudge (packages/core/src/core/geminiChat.ts,
 * applyRetryNudge): a reply that came back empty, or that only thought, is
 * asked for again with a line at the end of the request saying what went
 * wrong. Here the retry is streaming.ts asking again with the same messages —
 * one streaming re-request, then the non-streaming fallback under withRetry —
 * so what is pending is keyed by the request: its system instruction, tools
 * and contents. The converter (stream.ts) records each reply that is no
 * answer, backend.ts appends the line to the next request with the same key,
 * and a complete reply clears it.
 *
 * Only the retried request carries the line, after everything else. The turn
 * after it does not, so the prefix Gemini caches stays the same.
 *
 * One request gets gemini-cli's four attempts (MID_STREAM_RETRY_OPTIONS): the
 * fourth reply that is no answer is taken as the reply, the way the turn ended
 * before any of this, rather than ten more withRetry attempts and an error.
 *
 * CLAUDIN_GEMINI_RETRY_NUDGE=0 retries without the line.
 */
import { createHash } from 'node:crypto'
import type { GeminiContent } from 'src/providers/shims/gemini/request.js'
import { stableStringify } from 'src/shared/data/stableStringify.js'
import { isEnvDefinedFalsy } from 'src/shared/envUtils.js'

export type EmptyReplyKind = 'empty' | 'thinking-only'

// gemini-cli's wording (geminiChat.ts THINKING_ONLY_NUDGE_MESSAGE,
// NO_RESPONSE_TEXT_NUDGE_MESSAGE).
const NUDGES: Readonly<Record<EmptyReplyKind, string>> = {
  empty:
    '[System: You previously returned an empty response with no text or thoughts. Please ensure you provide your final answer or call a tool now.]',
  'thinking-only':
    '[System: You previously generated thoughts but failed to provide a final user-facing response. Please ensure you provide your final answer or call a tool now.]',
}

const MAX_ATTEMPTS = 4
// A retry follows its failure at once; the cap only bounds what a run of
// abandoned ones (an Esc between the two) leaves behind.
const MAX_PENDING = 32
const pending = new Map<string, { kind: EmptyReplyKind; attempts: number }>()

/** The request's identity for a retry: everything but its generation config, which the fallback may change. */
export function geminiRequestKey(body: Record<string, unknown>): string {
  const { systemInstruction, tools, toolConfig, contents } = body
  return createHash('sha256').update(stableStringify({ systemInstruction, tools, toolConfig, contents })).digest('hex')
}

/**
 * Records a reply that was no answer and says whether to ask again: false on
 * the request's last attempt, which is then taken as it came.
 */
export function retryEmptyReply(key: string, kind: EmptyReplyKind): boolean {
  const attempts = (pending.get(key)?.attempts ?? 0) + 1
  pending.delete(key)
  if (attempts >= MAX_ATTEMPTS) return false
  pending.set(key, { kind, attempts })
  if (pending.size > MAX_PENDING) {
    const oldest = pending.keys().next().value
    if (oldest !== undefined) pending.delete(oldest)
  }
  return true
}

export function clearEmptyReply(key: string): void {
  pending.delete(key)
}

export function _resetRetryNudgesForTesting(): void {
  pending.clear()
}

/**
 * The contents with the pending nudge at the end of the last user turn — after
 * its function responses, which Gemini takes in the same turn as text — or
 * the contents as they were.
 */
export function withRetryNudge(contents: GeminiContent[], key: string): GeminiContent[] {
  const kind = pending.get(key)?.kind
  if (!kind || isEnvDefinedFalsy(process.env.CLAUDIN_GEMINI_RETRY_NUDGE)) return contents
  const last = contents.at(-1)
  if (last?.role !== 'user') return [...contents, { role: 'user', parts: [{ text: NUDGES[kind] }] }]
  return [...contents.slice(0, -1), { ...last, parts: [...last.parts, { text: `\n${NUDGES[kind]}` }] }]
}
