// QueryEngine.submitMessage takes a whole SDK session to drive, so the wiring
// is pinned on the source. What the render assembles is
// src/agent/promptInputs.test.ts; the loop side — rendering the prompt again
// after a compaction in the middle of a turn, so the next turn does not
// re-write the prefix — is src/agent/cache/midTurnPrefix.invariant.test.ts.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(import.meta.dir, 'QueryEngine.ts'), 'utf8')

describe('QueryEngine — the loop can render the turn\'s prompt again', () => {
  test('the turn renders its prompt with the SDK assembly, from its own tools, model, clients and prompts', () => {
    const from = source.indexOf('const renderPromptInputs = () =>')
    const to = source.indexOf('await renderPromptInputs()', from)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(to).toBeGreaterThan(from)
    const render = source.slice(from, to)
    for (const piece of [
      'renderSdkPromptInputs({',
      'mainLoopModel: initialMainLoopModel,',
      'mcpClients,',
      'customSystemPrompt: customPrompt,',
      'appendSystemPrompt,',
    ]) {
      expect(render).toContain(piece)
    }
  })

  test('and hands that function to query()', () => {
    const call = source.slice(source.indexOf('for await (const message of query({'))
    expect(call.slice(0, call.indexOf('})) {'))).toContain('renderPromptInputs,')
  })
})
