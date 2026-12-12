// N1 (found by the opencode-comparison repro, 2026-12-12): Edit's settings
// check validates the file a simulated edit leaves, and that simulation must
// be what call() writes. On main it simulates with String.replace, where `$&`
// in new_string expands to the matched text, while call() (applyEditToFile)
// writes `$&` literally. So the validator judges a file nobody writes: it
// passes an edit that leaves invalid JSON, and refuses one that leaves a
// valid file. The fix simulates with applyEditToFile.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { useFileBytesEnv } from 'src/tools/shared/__testutils__/fileBytesHarness.js'

const env = useFileBytesEnv('edit-settings-sim-')

function settingsFile(tag: string, content: string): string {
  const dir = join(env.dir(), tag, '.claudin')
  mkdirSync(dir, { recursive: true })
  const p = join(dir, 'settings.json')
  writeFileSync(p, content)
  env.markRead(p)
  return p
}

describe('N1 settings simulation', () => {
  test('N1 an edit whose literal `$&` leaves invalid JSON is refused', async () => {
    const p = settingsFile('invalid', '{"model": "abc"}\n')
    // call() writes `{"model": $&}` — not JSON. String.replace would have
    // simulated `{"model": "abc"}`, which is.
    const verdict = await FileEditTool.validateInput({ file_path: p, old_string: '"abc"', new_string: '$&' }, env.ctx())
    expect(verdict.result).toBe(false)
  })

  test('N1 an edit whose literal `$&` leaves valid JSON is accepted and written literally', async () => {
    const p = settingsFile('valid', '{"model": "abc"}\n')
    // call() writes `{"model": "$&"}` — valid. String.replace would have
    // simulated `{"model": ""abc""}`, which is not.
    const error = await env.editError({ file_path: p, old_string: '"abc"', new_string: '"$&"' })
    expect(error).toBeNull()
    expect(readFileSync(p, 'utf8')).toBe('{"model": "$&"}\n')
  })

  test('control: a settings edit with no `$` is validated and written', async () => {
    const p = settingsFile('plain', '{"model": "abc"}\n')
    await env.edit({ file_path: p, old_string: '"abc"', new_string: '"xyz"' })
    expect(readFileSync(p, 'utf8')).toBe('{"model": "xyz"}\n')
  })

  test('control: a settings edit that leaves invalid JSON is refused', async () => {
    const p = settingsFile('broken', '{"model": "abc"}\n')
    const verdict = await FileEditTool.validateInput({ file_path: p, old_string: '"abc"', new_string: '"abc",,' }, env.ctx())
    expect(verdict.result).toBe(false)
    expect(verdict.result === false && verdict.message).toContain('settings.json validation failed')
  })
})
