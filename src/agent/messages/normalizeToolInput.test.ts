// normalizeToolInput rebuilds the input of some tools field by field before
// the call runs (queryHelpers.ts), so a field a tool gains has to be carried
// here too, or it reaches the tool's call() as if the model never sent it.
// Write's `then` did not: the e2e of 2026-12-20 sent one, and the result came
// back with no command run and no note saying why (response-chain-e2e.ts 21).
import { describe, expect, test } from 'bun:test'
import { normalizeToolInput } from 'src/agent/messages/normalizeToolInput.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'

describe('normalizeToolInput keeps `then` and `until`', () => {
  test('on Write, with its content still normalized', () => {
    const out = normalizeToolInput(FileWriteTool, { file_path: '/w/c.ts', content: 'x  \n', then: ['bun test'] })
    expect(out).toEqual({ file_path: '/w/c.ts', content: 'x\n', then: ['bun test'] })
  })

  test('on Edit', () => {
    const out = normalizeToolInput(FileEditTool, {
      file_path: '/w/c.ts',
      old_string: 'a',
      new_string: 'b',
      until: 'c',
      then: ['bun test'],
    })
    expect(out).toMatchObject({ old_string: 'a', new_string: 'b', until: 'c', then: ['bun test'] })
  })

  test('and adds none where the model sent none', () => {
    expect(normalizeToolInput(FileWriteTool, { file_path: '/w/c.ts', content: 'x\n' })).toEqual({ file_path: '/w/c.ts', content: 'x\n' })
    expect(normalizeToolInput(FileWriteTool, { file_path: '/w/c.ts', content: 'x\n', then: null })).toEqual({
      file_path: '/w/c.ts',
      content: 'x\n',
    })
  })
})
