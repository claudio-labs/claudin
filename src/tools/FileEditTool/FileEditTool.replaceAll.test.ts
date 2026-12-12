// F2 (opencode comparison, 2026-12-12): a replace_all DELETION removes every
// match: applyEditToFile removes `old+'\n'` and then the remaining `old`.
// Before 2026-12-12, seeing one match followed by a newline, it deleted only
// the `old+'\n'` occurrences, so a match in the middle of a line survived —
// while the tool reported "All occurrences were successfully replaced."
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import type { FileEditOutput } from 'src/tools/FileEditTool/types.js'
import { applyEditToFile } from 'src/tools/FileEditTool/utils.js'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('edit-replace-all-')

describe('F2 replace_all deletion', () => {
  test('F2 applyEditToFile: deleting every TODO with replace_all leaves none', () => {
    const out = applyEditToFile('TODO\nkeep TODO here\n', 'TODO', '', true)
    expect(out).not.toContain('TODO')
  })

  test('F2 Edit tool: replace_all deletion reports "All occurrences" and leaves none', async () => {
    const p = env.file('todo.txt', 'TODO\nkeep TODO here\n')
    const data = await env.edit({ file_path: p, old_string: 'TODO', new_string: '', replace_all: true })
    const said = FileEditTool.mapToolResultToToolResultBlockParam(data as FileEditOutput, 'id').content
    expect(said).toContain('All occurrences were successfully replaced.')
    expect(readFileSync(p, 'utf8')).not.toContain('TODO')
  })

  test('control: single deletion of a whole-line match takes its newline', () => {
    expect(applyEditToFile('a\nTODO\nb\n', 'TODO', '', false)).toBe('a\nb\n')
  })

  test('control: replace_all deletion where every match ends a line removes all', () => {
    expect(applyEditToFile('TODO\nx\nTODO\n', 'TODO', '', true)).toBe('x\n')
  })
})
