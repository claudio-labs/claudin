// F2 of the 2026-12-02..09 census: view='outline' on a file with no outline
// language (.json, .txt, extensionless) skipped both text previews, which were
// gated on `view === undefined`. Over the cap it ended in the dead-end
// "exceeds maximum allowed tokens" (ferrous-dns catalog.json, 154k tokens);
// under it the whole body came back with nothing saying why. Each
// `census 12-09 F2` test is red on main; the controls pin what must not move.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'

import { resultDirs } from 'src/agent/tools/toolResultFiles.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import {
  makeContext,
  restoreEnv,
  useFileReadEnv,
  writeFixture,
} from 'src/tools/FileReadTool/__testutils__/fileReadHarness.js'

useFileReadEnv()

// The preview is behind AUTO_OUTLINE_ON_ELISION, which the test preload folds
// to false; the force switch is read per call.
const priorForce = process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION
const priorDisable = process.env.CLAUDIN_DISABLE_AUTO_OUTLINE_ON_ELISION
beforeAll(() => {
  process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION = '1'
})
afterAll(() => {
  restoreEnv('CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION', priorForce)
  restoreEnv('CLAUDIN_DISABLE_AUTO_OUTLINE_ON_ELISION', priorDisable)
})

// The body autoOutlineOnElision.test.ts records its token count for (VCR,
// keyed by body): 400 numbered lines, ~20 KB.
function bigTextSource(): string {
  const lines: string[] = []
  for (let i = 1; i <= 400; i++) {
    lines.push(`line ${String(i).padStart(4, '0')} ${'lorem ipsum '.repeat(4)}`)
  }
  return lines.join('\n') + '\n'
}
const BIG = bigTextSource()

function bigTsSource(prefix: string): string {
  return Array.from({ length: 30 }, (_, i) => `export function ${prefix}${i}() {\n${'  const x = 1\n'.repeat(20)}}\n`).join('\n')
}

const OVER_TOKENS = { fileReadingLimits: { maxSizeBytes: 10 * 1024 * 1024, maxTokens: 1000 } }
const OVER_BYTES = { fileReadingLimits: { maxSizeBytes: 8 * 1024, maxTokens: 25_000 } }

async function read(input: Record<string, unknown>, context = makeContext()) {
  return FileReadTool.call(input as never, context, undefined as never, undefined as never)
}

function rendered(data: unknown): string {
  return String(FileReadTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_f2').content)
}

describe('F2 view=outline on a file with no outline language', () => {
  test('census 12-09 F2: over the token cap, the head+tail preview instead of the refusal', async () => {
    const { data } = await read({ file_path: writeFixture('catalog.json', BIG), view: 'outline' }, makeContext(OVER_TOKENS))
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    expect(data.file.totalLines).toBe(400)
    expect(data.file.content).toContain('lines 1-60 and 381-400')
    expect(data.file.content).toContain('line 0400')
    expect(data.file.content).not.toContain('line 0200')
    expect(data.file.content).toContain("so view='outline' returned a preview")
  })

  test('census 12-09 F2: over the byte cap, the preview from the capped re-read', async () => {
    const { data } = await read({ file_path: writeFixture('bytes.json', BIG), view: 'outline' }, makeContext(OVER_BYTES))
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    // The re-read runs under the scan's 10 MB cap, so the 20 KB body is read
    // whole: the cap that tripped was the Read's own 8 KB.
    expect(data.file.content).toContain('is 400 lines')
    expect(data.file.content).toContain('line 0400')
  })

  test('census 12-09 F2: under the caps but past the preview size, the preview instead of the whole body', async () => {
    const { data } = await read({ file_path: writeFixture('mid.json', BIG), view: 'outline' })
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    expect(data.file.content).not.toContain('line 0200')
  })

  test('census 12-09 F2: a .txt and an extensionless file get the same preview', async () => {
    for (const name of ['dump.txt', 'NOTES']) {
      const { data } = await read({ file_path: writeFixture(name, BIG), view: 'outline' }, makeContext(OVER_TOKENS))
      expect(data.type).toBe('outline')
      if (data.type !== 'outline') throw new Error('expected outline')
      expect(data.file.preview).toBe(true)
    }
  })

  test("census 12-09 F2: the reminder names view='outline', not a vanilla Read", async () => {
    const { data } = await read({ file_path: writeFixture('named.json', BIG), view: 'outline' })
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.content).toContain("so view='outline' returned a preview")
    expect(data.file.content).not.toContain('this vanilla Read')
  })

  test('census 12-09 F2: a small file comes back whole, with a note that its type has no outline', async () => {
    const { data } = await read({ file_path: writeFixture('small.json', '{"a": 1}\n'), view: 'outline' })
    expect(data.type).toBe('text')
    const content = rendered(data)
    expect(content).toContain('"a": 1')
    expect(content).toContain(".json files have no outline language, so view='outline' returned the whole file.")
  })

  test('census 12-09 F2: an extensionless small file names the file in its note', async () => {
    const { data } = await read({ file_path: writeFixture('LICENSE-SMALL', 'MIT\n'), view: 'outline' })
    expect(data.type).toBe('text')
    expect(rendered(data)).toContain("LICENSE-SMALL has no outline language, so view='outline' returned the whole file.")
  })

  // The 12-09 review round: a range read carried the note too, which then
  // claimed a whole file it had not returned.
  test('review 12-09: a range asked with view=outline carries no whole-file note', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `{"row": ${i + 1}}`).join('\n') + '\n'
    for (const range of [{ offset: 3, limit: 2 }, { limit: 2 }, { offset: 4 }]) {
      const { data } = await read({ file_path: writeFixture('ranged.json', ten), view: 'outline', ...range })
      expect(data.type).toBe('text')
      expect([range, rendered(data)]).not.toContainEqual(expect.stringContaining('returned the whole file'))
    }
  })

  test('review 12-09: a range asked with view=outline is the range, never the preview', async () => {
    for (const range of [{ offset: 1, limit: 50 }, { offset: 100 }]) {
      const { data } = await read({ file_path: writeFixture('range-mid.json', BIG), view: 'outline', ...range })
      expect([range, data.type]).toEqual([range, 'text'])
    }
  })

  test('review 12-09: view=outline beside a symbol reads as the symbol alone', async () => {
    const p = writeFixture('symbol.json', BIG)
    const alone = await read({ file_path: p, symbol: 'x' })
    const both = await read({ file_path: p, symbol: 'x', view: 'outline' })
    expect(both.data.type).toBe(alone.data.type)
    expect(both.data.type).not.toBe('outline')
  })

  test('review 12-09: a saved tool result asked with view=outline comes back whole, as its clip stub promised', async () => {
    const saved = resultDirs()[1]!
    const madeDir = !existsSync(saved)
    mkdirSync(saved, { recursive: true })
    const p = join(saved, 'toolu_census1209-0123456789ab.txt')
    writeFileSync(p, BIG)
    try {
      const { data } = await read({ file_path: p, view: 'outline' })
      expect(data.type).toBe('text')
      expect(rendered(data)).toContain('line 0200')
    } finally {
      rmSync(p, { force: true })
      if (madeDir) rmSync(saved, { recursive: true, force: true })
    }
  })

  test('census 12-09 F2: a batch gives the .ts its outline and the .json its preview', async () => {
    // Default limits, not the 1k cap above: under that cap the batch leaves the .json out
    // whole ("Not shown — over the 1k tokens one Read returns").
    const ts = writeFixture('code.ts', bigTsSource('f'))
    const json = writeFixture('batch.json', BIG)
    const { data } = await read({ file_paths: [ts, json], view: 'outline' })
    const text = JSON.stringify(data)
    expect(text).toContain('f29')
    expect(text).toContain('line 0400')
    expect(text).not.toContain('line 0200')
  })

  test('census 12-09 F2: the preview marks the read partial, as the vanilla preview does', async () => {
    const context = makeContext()
    const p = writeFixture('state.json', BIG)
    await read({ file_path: p, view: 'outline' }, context)
    expect(context.readFileState.get(p)?.isPartialView).toBe(true)
  })

  test('F2 control: a vanilla Read of an over-cap .json keeps its preview and its wording', async () => {
    const { data } = await read({ file_path: writeFixture('vanilla.json', BIG) }, makeContext(OVER_TOKENS))
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.content).toContain('so this vanilla Read returned a preview')
  })

  test('F2 control: a vanilla Read of a small .json has no note', async () => {
    const { data } = await read({ file_path: writeFixture('plain.json', '{"b": 2}\n') })
    expect(rendered(data)).not.toContain('no outline language')
  })

  test('F2 control: view=full over the token cap still pages', async () => {
    const { data } = await read({ file_path: writeFixture('full.json', BIG), view: 'full' }, makeContext(OVER_TOKENS))
    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.numLines).toBeLessThan(400)
  })

  test('F2 control: a range over the token cap still pages', async () => {
    const { data } = await read({ file_path: writeFixture('range.json', BIG), offset: 1, limit: 400 }, makeContext(OVER_TOKENS))
    expect(data.type).toBe('text')
  })

  test('F2 control: view=outline on a .ts still answers with its symbols', async () => {
    const { data } = await read({ file_path: writeFixture('only.ts', bigTsSource('g')), view: 'outline' })
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBeUndefined()
    expect(data.file.content).toContain('g29')
  })

  test('F2 control: with the preview switched off, view=outline over the cap refuses as before', async () => {
    process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION = '0'
    process.env.CLAUDIN_DISABLE_AUTO_OUTLINE_ON_ELISION = '1'
    try {
      await expect(
        read({ file_path: writeFixture('off.json', BIG), view: 'outline' }, makeContext(OVER_TOKENS)),
      ).rejects.toThrow('exceeds maximum allowed tokens')
    } finally {
      process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION = '1'
      restoreEnv('CLAUDIN_DISABLE_AUTO_OUTLINE_ON_ELISION', priorDisable)
    }
  })
})
