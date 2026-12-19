/**
 * A recorded clip, replayed through the production pipeline: the records of
 * a real transcript rendered the way one process renders them around a clip,
 * so a fix to the rendering can be checked against the session that broke.
 *
 *   A5_REPLAY=<71b4a902….jsonl> bun test scripts/bench/ab/prefix-replay.test.ts
 *
 * Mac session 71b4a902 (12-16) re-wrote 437k tokens on the second turn after
 * an idle-gap clip: an MCP tool_result whose content was an array, with two
 * task_status reminders behind it, was settled as a string stub after the clip
 * turn, so the next turn folded the reminders into it and the recorded stub
 * replaced them (queryMessages.ts). The defaults are that session's lines: the
 * tool_use through the next response, and the clip-state that took the id.
 * Override with A5_FROM, A5_TO, A5_CLIP_LINE. Without A5_REPLAY nothing runs:
 * the transcript is a user's, never committed.
 *
 * The mid-turn compaction of the same census (33edafa9, a stale date and cwd)
 * is a loop fix the transcript cannot show — the system prompt is not
 * recorded — and is checked by src/agent/cache/midTurnPrefix.invariant.test.ts.
 *
 * Prints block types and sizes only, never content.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { _resetCacheProfileForTesting, getCacheProfile } from 'src/agent/cache/cacheProfile.js'
import { wireMessages } from 'src/agent/cache/__testutils__/prefixInvariant.js'
import { _resetAllClippedIdsForTesting, addClippedIds } from 'src/agent/compact/stableStubState.js'
import { createUserMessage } from 'src/agent/messages/messages.js'
import { settleTurnMessages } from 'src/agent/repl/queryMessages.js'
import type { Message } from 'src/shared/types/message.js'

const FILE = process.env.A5_REPLAY
const FROM = Number(process.env.A5_FROM ?? 2196)
const TO = Number(process.env.A5_TO ?? 2200)
const CLIP_LINE = Number(process.env.A5_CLIP_LINE ?? 2314)

const savedProfile = process.env.CLAUDIN_CACHE_PROFILE
beforeAll(() => {
  // The session ran first-party Anthropic: the retain profile.
  process.env.CLAUDIN_CACHE_PROFILE = 'retain'
  _resetCacheProfileForTesting()
  _resetAllClippedIdsForTesting()
})
afterAll(() => {
  if (savedProfile === undefined) delete process.env.CLAUDIN_CACHE_PROFILE
  else process.env.CLAUDIN_CACHE_PROFILE = savedProfile
  _resetCacheProfileForTesting()
  _resetAllClippedIdsForTesting()
})

type WireBlock = { type: string; tool_use_id?: string; text?: string; content?: unknown }

/** The block shape of the message carrying `id`'s result: types and sizes, no text. */
function shapeOf(wire: readonly string[], id: string): string {
  const message = wire
    .map(w => JSON.parse(w) as { content: WireBlock[] })
    .find(m => m.content.some(b => b.type === 'tool_result' && b.tool_use_id === id))
  if (!message) return '(missing)'
  return message.content
    .map(b => (b.type === 'tool_result' ? `tool_result(${JSON.stringify(b.content).length})` : `${b.type}(${String(b.text ?? '').length})`))
    .join(' | ')
}

test.skipIf(!FILE)('a clipped array result keeps its reminders beside the stub on the next turn', async () => {
  const picked: Message[] = []
  let clipIds: string[] = []
  let resultId = ''
  let n = 0
  for await (const raw of createInterface({ input: createReadStream(FILE!), crlfDelay: Infinity })) {
    n++
    if (n > Math.max(CLIP_LINE, TO)) break
    if (n === CLIP_LINE) clipIds = (JSON.parse(raw) as { resultIds?: string[] }).resultIds ?? []
    if (n < FROM || n > TO) continue
    const record = JSON.parse(raw) as Message & { type: string; message?: { content?: WireBlock[] } }
    const result = Array.isArray(record.message?.content)
      ? record.message.content.find(b => b.type === 'tool_result')
      : undefined
    if (result?.tool_use_id && !resultId) resultId = result.tool_use_id
    if (record.type === 'user' || record.type === 'assistant' || record.type === 'attachment') picked.push(record)
  }
  expect(resultId).not.toBe('')
  expect(clipIds).toContain(resultId)

  const profile = getCacheProfile()
  let repl = settleTurnMessages([createUserMessage({ content: 'p0' }), ...picked], profile)
  addClippedIds([resultId])
  repl = [...repl, createUserMessage({ content: 'p1' })]
  const clipTurn = wireMessages(repl, [])
  repl = settleTurnMessages(repl, profile)
  repl = [...repl, createUserMessage({ content: 'p2' })]
  const nextTurn = wireMessages(repl, [])

  console.log(`clip turn: ${shapeOf(clipTurn, resultId)}`)
  console.log(`next turn: ${shapeOf(nextTurn, resultId)}`)
  expect(shapeOf(nextTurn, resultId)).toBe(shapeOf(clipTurn, resultId))
  expect(nextTurn.slice(0, clipTurn.length - 1)).toEqual(clipTurn.slice(0, clipTurn.length - 1))
})
