// The default test preload stubs `feature()` → false for every flag, which
// would short-circuit the pivot path under test, and a local
// `mock.module('bun:bundle', …)` runs too late to override the preload.
// FileReadTool exposes a test-only env-var override so we can exercise the
// real gated branch end-to-end. Must be set before importing FileReadTool.
const priorForceAutoOutline = process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION
process.env.CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION = '1'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { resultDirs } from 'src/agent/tools/toolResultFiles.js'
import { getContextWindowForModel } from 'src/agent/context/context.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from 'src/shared/fs/fileStateCache.js'
import {
  AUTO_OUTLINE_PIVOT_FOOTER,
  FileReadTool,
} from 'src/tools/FileReadTool/FileReadTool.js'

// ---------------------------------------------------------------------------
// AUTO_OUTLINE_ON_ELISION coverage.
//
// When the model receives a literal Read body over ~10 KB it reliably starts
// narrating ("preciso do trecho do meio") and re-reads in smaller windows —
// the dominant narration pattern observed in bench samples. The pivot routes
// those vanilla Reads to the structural outline instead, removing the
// stimulus entirely.
//
// These tests cover the trigger matrix:
//   - vanilla Read on a >10 KB code file → outline + footer
//   - view='full'                        → full body, no footer
//   - offset/limit set                   → full body, no footer
//   - small file                         → full body, no footer
//   - footer text is stable              → exact-match assertion
//   - pivot header                       → "is large", never a cap claim
//   - genuinely over-cap file            → still claims the cap
//   - explicit view='outline'            → neutral header, no footer
// ---------------------------------------------------------------------------

// Process-global and read per call, so this suite has to put them back or it
// owns them for the rest of the run — bare mode leaking out of here makes
// every credential save in a later file short-circuit to {success:false}.
const priorSimple = process.env.CLAUDIN_SIMPLE
const priorDisableToolResultCache = process.env.CLAUDIN_DISABLE_TOOL_RESULT_CACHE
process.env.CLAUDIN_SIMPLE = '1'
process.env.CLAUDIN_DISABLE_TOOL_RESULT_CACHE = '1'

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fileread-autopivot-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  restoreEnv('CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION', priorForceAutoOutline)
  restoreEnv('CLAUDIN_SIMPLE', priorSimple)
  restoreEnv('CLAUDIN_DISABLE_TOOL_RESULT_CACHE', priorDisableToolResultCache)
})

function restoreEnv(name: string, prior: string | undefined): void {
  if (prior === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = prior
  }
}

function writeFixture(name: string, content: string): string {
  const p = join(dir, name)
  writeFileSync(p, content)
  return p
}

function makeContext(fileReadingLimits?: {
  maxSizeBytes: number
  maxTokens: number
}): ToolUseContext {
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    fileReadingLimits,
    getAppState: () => ({ toolPermissionContext: {} }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

type ReadInput = {
  offset?: number
  limit?: number
  view?: 'outline' | 'full'
  symbol?: string
}

async function read(
  filePath: string,
  input: ReadInput = {},
  context: ToolUseContext = makeContext(),
) {
  return FileReadTool.call(
    { file_path: filePath, ...input },
    context,
    undefined as never,
    undefined as never,
  )
}

// Builds a TS source whose serialized size comfortably crosses the 10 KB
// auto-pivot threshold while keeping a small, deterministic set of top-level
// symbols so the outline-stage scan returns predictable shapes.
function bigTsSource(): string {
  const padBody = 'const padding = "x".repeat(400)\n'.repeat(8) // ~250 B each
  const fn = (n: number) =>
    [
      `export function fn${n}(arg: number): number {`,
      `  // ${'pad-'.repeat(50)}`,
      padBody,
      `  return arg * ${n}`,
      `}`,
      '',
    ].join('\n')
  let body = ''
  for (let i = 0; i < 24; i++) body += fn(i)
  return body
}

// Quick precondition: our fixture really is big enough to elide.
const BIG_TS = bigTsSource()
if (BIG_TS.length < 10_000) {
  throw new Error(
    `bigTsSource() must exceed 10 KB; got ${BIG_TS.length} chars — adjust the generator.`,
  )
}

describe('FileReadTool — AUTO_OUTLINE_ON_ELISION', () => {
  test('large code file with no view/offset auto-pivots to outline + footer', async () => {
    const p = writeFixture('big.ts', BIG_TS)
    const result = await read(p)
    const { data } = result

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')

    // The outline must flag itself as an auto-pivot so the renderer appends
    // the footer (rather than silently looking like a model-asked outline).
    expect(data.file.autoPivot).toBe(true)

    // Renders correctly through the result formatter and carries the footer
    // verbatim — this is what the model actually sees in tool_result.
    const rendered = FileReadTool.mapToolResultToToolResultBlockParam(
      data,
      'tool_use_id_test',
    )
    expect(typeof rendered.content).toBe('string')
    if (typeof rendered.content !== 'string')
      throw new Error('expected string content')
    // The pivot withholds the body by POLICY — it must not claim a cap was
    // hit. BIG_TS is ~30 KB against a 10 MB byte cap, and the view='full'
    // case below returns that same body in full, so "exceeds the read cap"
    // was telling the model the content was unreachable when it never was.
    expect(rendered.content).not.toContain('exceeds the read cap')
    // Assert the LEAD on the pre-footer content: AUTO_OUTLINE_PIVOT_FOOTER
    // itself contains "File is large", so the same check against `rendered`
    // passes with the header's pivot branch deleted entirely.
    expect(data.file.content).toContain('is large')
    expect(data.file.content).not.toContain('exceeds the read cap')
    expect(rendered.content.endsWith(AUTO_OUTLINE_PIVOT_FOOTER)).toBe(true)
  })

  test('a genuinely over-cap file still says the cap was exceeded', async () => {
    // The discriminator the `reason` parameter exists for. Same fixture, read
    // under a 1 KB cap so readFileInRange really throws FileTooLargeError and
    // the catch-arm outline is the one that answers. Without this the change
    // above could be "fixed" by deleting the cap wording everywhere.
    const p = writeFixture('big-overcap.ts', BIG_TS)
    const { data } = await read(
      p,
      {},
      makeContext({ maxSizeBytes: 1024, maxTokens: 25_000 }),
    )

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.content).toContain('exceeds the read cap')
    // Not a pivot: the body genuinely does not fit, so no opt-in footer.
    expect(data.file.autoPivot).toBeUndefined()
  })

  test("the pivot footer offers view='full', and the header does not", async () => {
    // view='full' is the one-round-trip way back to the body, and measurement
    // said the model never found it: across eight headless A/B runs it was
    // used once in ~200 Reads, while the pivot arm rebuilt each file in ~19
    // repeat slice Reads. The footer named every option except that one.
    const p = writeFixture('big-full-hint.ts', BIG_TS)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBe(true)

    // Split header from footer, the same way the lead assertion above has to.
    // Checking `rendered` alone would still pass if the hint were moved into
    // renderOutline's shared header — where it is a lie for the over-cap arm.
    expect(data.file.content).not.toContain("view='full'")

    const rendered = FileReadTool.mapToolResultToToolResultBlockParam(
      data,
      'tool_use_id_test',
    )
    if (typeof rendered.content !== 'string')
      throw new Error('expected string content')
    expect(rendered.content).toContain("view='full'")
    // The suggestion this replaced was a no-op: the pivot and an explicit
    // view='outline' both render through renderBody() under the same token
    // cap, so "use view='outline' to map further" returned the same table.
    expect(rendered.content).not.toContain("view='outline'")
  })

  test("the over-cap outline never offers view='full', which would rethrow", async () => {
    // The over-cap outline comes from a catch arm that also requires
    // view === undefined, so view='full' does not reach a body there — it
    // rethrows FileTooLargeError. This is why the hint lives in the pivot's
    // own footer and not in the header the two arms share.
    const p = writeFixture('big-overcap-hint.ts', BIG_TS)
    const ctx = makeContext({ maxSizeBytes: 1024, maxTokens: 25_000 })
    const { data } = await read(p, {}, ctx)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBeUndefined()
    expect(data.file.content).not.toContain("view='full'")

    await expect(read(p, { view: 'full' }, ctx)).rejects.toThrow()
  })

  test("explicit view='outline' keeps the neutral header and no footer", async () => {
    // Guards the third makeOutlineData call site. Mutation testing found it
    // unguarded: flipping its reason to 'pivot' passed every other test, and
    // an outline the caller asked for would start claiming the file "is
    // large" and pick up the opt-back-in footer for a pivot that never
    // happened.
    const p = writeFixture('big-explicit.ts', BIG_TS)
    const { data } = await read(p, { view: 'outline' })

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.content).toContain('Structural outline')
    expect(data.file.content).not.toContain('is large')
    expect(data.file.content).not.toContain('exceeds the read cap')
    expect(data.file.autoPivot).toBeUndefined()

    const rendered = FileReadTool.mapToolResultToToolResultBlockParam(
      data,
      'tool_use_id_test',
    )
    if (typeof rendered.content !== 'string')
      throw new Error('expected string content')
    expect(rendered.content.endsWith(AUTO_OUTLINE_PIVOT_FOOTER)).toBe(false)
  })

  test("view='full' on a large code file returns full body, no footer", async () => {
    const p = writeFixture('big-full.ts', BIG_TS)
    const { data } = await read(p, { view: 'full' })

    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.content.length).toBeGreaterThanOrEqual(10_000)
    expect(data.file.startLine).toBe(1)
  })

  test('offset on a large code file returns the targeted slice, no pivot', async () => {
    const p = writeFixture('big-offset.ts', BIG_TS)
    const { data } = await read(p, { offset: 10, limit: 5 })

    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.startLine).toBe(10)
    expect(data.file.numLines).toBe(5)
  })

  test('small code file under the threshold returns full body, no pivot', async () => {
    const small = [
      'export function tiny(x: number): number {',
      '  return x + 1',
      '}',
    ].join('\n')
    const p = writeFixture('tiny.ts', small)
    const { data } = await read(p)

    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.content).toBe(small)
  })

  test('non-code large file gets the text preview, never a symbol outline', async () => {
    // .txt has no outlineLang → the code pivot guard skips. The plain-text
    // preview answers instead (see the dedicated describe below); what this
    // pins is that a TS body under a .txt name is never scanned for symbols.
    const p = writeFixture('big.txt', BIG_TS)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    expect(data.file.symbolCount).toBe(0)
    expect(data.file.autoPivot).toBeUndefined()
  })

  test('footer text is stable (exact-match)', () => {
    expect(AUTO_OUTLINE_PIVOT_FOOTER).toBe(
      "\n\n<system-reminder>File is large; returned outline instead of full body. Pass view='full' to load the whole body in one call, or offset/limit/symbol for a specific range.</system-reminder>",
    )
  })

  test('a large Ruby (.rb) file auto-pivots to an outline', async () => {
    // Same char trigger as TS, exercising a new (end-block) scanner language.
    let body = ''
    for (let i = 0; i < 40; i++) {
      body += [
        `def handler_${i}(arg)`,
        `  # ${'pad-'.repeat(70)}`,
        `  arg * ${i}`,
        'end',
        '',
      ].join('\n')
    }
    expect(body.length).toBeGreaterThan(10_000)
    const p = writeFixture('big.rb', body)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBe(true)
  })

  test('a large SQL (.sql) file auto-pivots to an outline', async () => {
    let body = ''
    for (let i = 0; i < 30; i++) {
      body += [
        `-- ${'pad-'.repeat(70)}`,
        `CREATE TABLE t${i} (`,
        '  id INT PRIMARY KEY,',
        '  name TEXT',
        ');',
        '',
      ].join('\n')
    }
    expect(body.length).toBeGreaterThan(10_000)
    const p = writeFixture('big.sql', body)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Line-count auto-pivot: a long code file with many short lines can stay under
// the 10 KB char trigger while still warranting an outline. Fires only when
// the scan also finds ≥ 3 symbols, so a long single-function file is spared.
// ---------------------------------------------------------------------------

describe('FileReadTool — line-count auto-pivot', () => {
  test('≥250 lines with ≥3 symbols pivots even under the char threshold', async () => {
    const parts: string[] = []
    for (let i = 0; i < 5; i++) {
      parts.push(`def fn${i}`, '  x = 1', '  x', 'end', '')
    }
    // Pad with short comment lines to cross 250 lines while staying < 10 KB.
    while (parts.length < 260) parts.push('# note')
    const body = parts.join('\n')
    expect(body.length).toBeLessThan(10_000)
    expect(body.split('\n').length).toBeGreaterThanOrEqual(250)

    const p = writeFixture('many-lines.rb', body)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBe(true)
  })

  test('a long single-symbol file stays a full read (symbol-count gate)', async () => {
    const parts = ['def only_one']
    while (parts.length < 260) parts.push('  x = 1')
    parts.push('  x', 'end')
    const body = parts.join('\n')
    expect(body.length).toBeLessThan(10_000)
    expect(body.split('\n').length).toBeGreaterThanOrEqual(250)

    const p = writeFixture('one-symbol.rb', body)
    const { data } = await read(p)

    // 1 symbol < 3 → the line trigger declines; the full body is returned.
    expect(data.type).toBe('text')
  })

  test('a short file below both thresholds is unaffected', async () => {
    const p = writeFixture('short.rb', 'def a\n  1\nend\n')
    const { data } = await read(p)
    expect(data.type).toBe('text')
  })

  test('a long file with too few symbols for its size stays a full read', async () => {
    // The density gate. Four symbols clears the flat floor of three, but over
    // 600 lines they index nothing — one landmark every 150 lines — and the
    // body is still under the char threshold, so it is the cheaper answer.
    const parts: string[] = []
    for (let i = 0; i < 4; i++) {
      parts.push(`def fn${i}`, '  x = 1', 'end', '')
    }
    while (parts.length < 610) parts.push('# n')
    const body = parts.join('\n')
    expect(body.length).toBeLessThan(10_000)

    const p = writeFixture('sparse.rb', body)
    const { data } = await read(p)

    expect(data.type).toBe('text')
  })
})

describe('FileReadTool — symbol= on an oversized symbol', () => {
  // A TS component whose body is long enough to trip the pivot on its own and
  // carries landmarks the nested outline can show.
  function bigComponent(): string {
    const filler = (n: number, indent: string) =>
      Array.from({ length: n }, (_, i) => `${indent}doThing(${i})`).join('\n')
    const handler = (n: number) =>
      [
        `  const handle${n} = useCallback(() => {`,
        filler(30, '    '),
        '  }, [])',
      ].join('\n')
    // Over READ_AUTO_OUTLINE_THRESHOLD_LINES (250) on its own, so the symbol
    // itself trips the same gate a whole file would.
    return [
      'export function Component() {',
      filler(90, '  '),
      handler(1),
      handler(2),
      handler(3),
      filler(90, '  '),
      '  return null',
      '}',
      '',
    ].join('\n')
  }

  test('returns the symbol’s own structure, not its body', async () => {
    const p = writeFixture('component.tsx', bigComponent())
    const { data } = await read(p, { symbol: 'Component' })

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.content).toContain("Symbol 'Component'")
    expect(data.file.content).toContain('handle1')
    expect(data.file.content).toContain('handle3')
    // The body itself must NOT be there — that is the whole point.
    expect(data.file.content).not.toContain('doThing(0)')
  })

  test("view='full' beside symbol= still returns the body", async () => {
    const p = writeFixture('component-full.tsx', bigComponent())
    const { data } = await read(p, { symbol: 'Component', view: 'full' })

    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.content).toContain('doThing(0)')
  })

  test('a small symbol still comes back as its body', async () => {
    const src = [
      'export function small() {',
      '  return 1',
      '}',
      '',
      'export function other() {',
      '  return 2',
      '}',
      '',
    ].join('\n')
    const p = writeFixture('small.ts', src)
    const { data } = await read(p, { symbol: 'small' })

    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.content).toContain('return 1')
  })
})

// A ~20 KB plain-text body: 400 numbered lines, no outline language.
function bigTextSource(): string {
  const lines: string[] = []
  for (let i = 1; i <= 400; i++) {
    lines.push(`line ${String(i).padStart(4, '0')} ${'lorem ipsum '.repeat(4)}`)
  }
  return lines.join('\n') + '\n'
}

describe('FileReadTool — plain-text preview pivot', () => {
  const BIG_TXT = bigTextSource()
  if (BIG_TXT.length < 10_000) {
    throw new Error(`bigTextSource() must exceed 10 KB; got ${BIG_TXT.length}`)
  }

  test('a vanilla Read of a large .txt returns head + tail with the line count', async () => {
    const p = writeFixture('dump.txt', BIG_TXT)
    const { data } = await read(p)

    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    expect(data.file.totalLines).toBe(400)
    // No code pivot footer: this is not an outline of symbols, and the
    // reminder inside the body already names view='full' and offset/limit.
    expect(data.file.autoPivot).toBeUndefined()

    const body = data.file.content
    expect(body).toContain('is 400 lines')
    expect(body).toContain('lines 1-60 and 381-400')
    expect(body).toContain('line 0060')
    expect(body).toContain('line 0381')
    expect(body).toContain('… 320 lines omitted …')
    // The middle is genuinely withheld, and the tail keeps real line numbers.
    expect(body).not.toContain('line 0200')
    expect(body).toMatch(/\n\s*381→line 0381/)
    // It is a fraction of the body it replaced.
    expect(body.length).toBeLessThan(BIG_TXT.length / 3)
  })

  test('over the token cap, a .txt gets the preview instead of the dead-end error', async () => {
    // The census case: a 47k-char /tmp dump is ~14k tokens, and a bigger one
    // used to answer "exceeds maximum allowed tokens" with nothing else. A
    // 1 KB token cap forces that arm on the same fixture.
    // validateContentTokens calls countTokensWithAPI, recorded by the VCR
    // layer under src/providers/__fixtures__/vcr/token-count-*.json and
    // keyed by this exact body — do not change bigTextSource() without
    // re-recording via VCR_RECORD=1.
    const p = writeFixture('dump-overcap.txt', BIG_TXT)
    const { data } = await read(
      p,
      {},
      makeContext({ maxSizeBytes: 10 * 1024 * 1024, maxTokens: 1000 }),
    )
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    expect(data.file.content).toContain('is 400 lines')
    expect(data.file.content).toContain('line 0400')
  })

  test('over the token cap, view=full answers with the first page and where the rest starts', async () => {
    // 9 refusals in 2026-10..11, one sub-agent re-sending the same Read four
    // times: "exceeds maximum allowed tokens" asked for offset and limit and
    // gave no line to start from. Same recorded body as the test above.
    const p = writeFixture('dump-overcap-full.txt', BIG_TXT)
    const { data } = await read(
      p,
      { view: 'full' },
      makeContext({ maxSizeBytes: 10 * 1024 * 1024, maxTokens: 1000 }),
    )
    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.startLine).toBe(1)
    expect(data.file.numLines).toBeGreaterThan(10)
    expect(data.file.numLines).toBeLessThan(400)
    const content = String(FileReadTool.mapToolResultToToolResultBlockParam(data, 'toolu_page').content)
    expect(content).toContain('line 0001')
    expect(content).not.toContain('line 0400')
    const next = data.file.numLines + 1
    expect(content).toContain(`Lines 1-${data.file.numLines} of 400`)
    expect(content).toContain(`offset=${next}`)
  })

  test('over the byte cap, the preview is cut from a capped re-read and says so', async () => {
    const p = writeFixture('dump-bytecap.txt', BIG_TXT)
    const { data } = await read(
      p,
      {},
      makeContext({ maxSizeBytes: 8 * 1024, maxTokens: 25_000 }),
    )
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.preview).toBe(true)
    // The re-read runs under the 10 MB scan cap, so this 20 KB fixture is
    // read whole and the count is the real one — the cap that tripped was
    // the Read's own 8 KB, not the scan's.
    expect(data.file.content).toContain('is 400 lines')
    expect(data.file.content).not.toContain('stopped at the byte cap')
  })

  test("view='full', a range, or a small file still return the body", async () => {
    const p = writeFixture('dump-full.txt', BIG_TXT)
    const full = await read(p, { view: 'full' })
    expect(full.data.type).toBe('text')

    const ranged = await read(p, { offset: 100, limit: 5 })
    expect(ranged.data.type).toBe('text')
    if (ranged.data.type !== 'text') throw new Error('expected text')
    expect(ranged.data.file.content).toContain('line 0100')

    const small = writeFixture('small.txt', 'just a few\nlines\n')
    const { data } = await read(small)
    expect(data.type).toBe('text')
  })

  // A relief clip's stub names the copy of the result it replaced ("the full
  // result is saved at …"). Census 11-22..26: the Read of that copy came back
  // as a preview and took a second Read for the middle the model had already
  // been shown once.
  test('a saved tool result comes back whole, as the clip stub promised', async () => {
    // The fallback directory: the session's own one lives under the config dir.
    const saved = resultDirs()[1]!
    // Removed after, when this test made it: one per run piled up in tmpdir.
    const madeDir = !existsSync(saved)
    mkdirSync(saved, { recursive: true })
    const p = join(saved, 'toolu_census1126-0123456789ab.txt')
    writeFileSync(p, BIG_TXT)
    // A paged result was shown one page: past the line a tool ships a result
    // whole under (50k), it keeps the preview like any other .txt.
    const paged = join(saved, 'toolu_paged1126-0123456789ab.txt')
    writeFileSync(paged, Array.from({ length: 900 }, (_, i) => `paged line ${String(i).padStart(4, '0')} ${'p'.repeat(55)}`).join('\n'))
    try {
      const { data } = await read(p)
      expect(data.type).toBe('text')
      if (data.type !== 'text') throw new Error('expected text')
      expect(data.file.content).toContain('line 0200')
      expect(data.file.numLines).toBe(400)
      // Past Read's own cap the preview still answers, as it does for any .txt.
      const capped = await read(p, {}, makeContext({ maxSizeBytes: 8 * 1024, maxTokens: 25_000 }))
      expect(capped.data.type).toBe('outline')
      // A raised token cap keeps the token count local (no API call).
      const big = await read(paged, {}, makeContext({ maxSizeBytes: 10 * 1024 * 1024, maxTokens: 1_000_000 }))
      expect(big.data.type).toBe('outline')
    } finally {
      rmSync(p, { force: true })
      rmSync(paged, { force: true })
      if (madeDir) rmSync(saved, { recursive: true, force: true })
    }
    // A .txt that is no saved result keeps the preview — a sibling directory
    // whose name starts like the results one included.
    const elsewhere = await read(writeFixture('toolu_lookalike-0123456789ab.txt', BIG_TXT))
    expect(elsewhere.data.type).toBe('outline')
    const sibling = `${saved}-x`
    mkdirSync(sibling, { recursive: true })
    try {
      const q = join(sibling, 'toolu_sibling-0123456789ab.txt')
      writeFileSync(q, BIG_TXT)
      expect((await read(q)).data.type).toBe('outline')
    } finally {
      rmSync(sibling, { recursive: true, force: true })
    }
  })

  test('a large diff pivots to its files, and symbol=<path> unfolds one of them', async () => {
    const hunk = (n: number) =>
      [
        `@@ -${n},3 +${n},4 @@`,
        ' context line',
        `-removed line ${n}`,
        `+added line ${n}`,
        `+another added line ${n} ${'x'.repeat(60)}`,
      ].join('\n')
    const file = (path: string, hunks: number) =>
      [
        `diff --git a/${path} b/${path}`,
        'index 1111111..2222222 100644',
        `--- a/${path}`,
        `+++ b/${path}`,
        ...Array.from({ length: hunks }, (_, i) => hunk(i * 10 + 1)),
      ].join('\n')
    const diff =
      [file('src/one.ts', 30), file('src/two.ts', 30), file('docs/three.md', 5)].join('\n') +
      '\n'
    expect(diff.length).toBeGreaterThan(10_000)
    const p = writeFixture('change.diff', diff)

    const { data } = await read(p)
    expect(data.type).toBe('outline')
    if (data.type !== 'outline') throw new Error('expected outline')
    expect(data.file.autoPivot).toBe(true)
    expect(data.file.content).toContain('src/one.ts  +60/-30 (30 hunks)')
    expect(data.file.content).toContain('docs/three.md  +10/-5 (5 hunks)')
    expect(data.file.content).not.toContain('another added line')

    // The small file section comes back whole under symbol=.
    const one = await read(p, { symbol: 'docs/three.md' })
    expect(one.data.type).toBe('text')
    if (one.data.type !== 'text') throw new Error('expected text')
    expect(one.data.file.content).toContain('+++ b/docs/three.md')
    expect(one.data.file.content).not.toContain('src/two.ts')
  })
})

// ---------------------------------------------------------------------------
// CLAUDIN_OUTLINE_PROSE_BY_LINES: short markdown and diffs come back whole.
//
// The 10-25..30 census saw 40 of 44 outlines followed by a Read of the same
// file, and several were markdown notes or scratchpad diffs under 250 lines
// that crossed the 10k-char trigger only by having long lines. For prose the
// headings rarely answer what the model opened the file for.
// ---------------------------------------------------------------------------

/** A markdown file of `lines` lines, ~`width` chars each, a heading every ten. */
function markdown(lines: number, width: number): string {
  const out: string[] = []
  for (let i = 0; i < lines; i++) {
    out.push(i % 10 === 0 ? `## Section ${i / 10}` : `Line ${i} ${'w'.repeat(Math.max(width - 10, 1))}`)
  }
  return `${out.join('\n')}\n`
}

/** A unified diff of `files` files, `per` added lines each, ~70 chars a line. */
function unifiedDiff(files: number, per: number): string {
  const out: string[] = []
  for (let f = 0; f < files; f++) {
    out.push(`diff --git a/src/f${f}.ts b/src/f${f}.ts`, `--- a/src/f${f}.ts`, `+++ b/src/f${f}.ts`, `@@ -1,1 +1,${per + 1} @@`, ' keep')
    for (let i = 0; i < per; i++) out.push(`+const added${i} = '${'y'.repeat(50)}'`)
  }
  return `${out.join('\n')}\n`
}

describe('CLAUDIN_OUTLINE_PROSE_BY_LINES', () => {
  async function withFlag<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
    const prior = process.env.CLAUDIN_OUTLINE_PROSE_BY_LINES
    restoreEnv('CLAUDIN_OUTLINE_PROSE_BY_LINES', value)
    try {
      return await fn()
    } finally {
      restoreEnv('CLAUDIN_OUTLINE_PROSE_BY_LINES', prior)
    }
  }

  const NOTE = markdown(200, 70)
  test('fixtures sit where the rule draws its lines', () => {
    expect(NOTE.length).toBeGreaterThan(10_000)
    expect(NOTE.split('\n').length - 1).toBe(200)
  })

  test('off: a 200-line markdown note past 10k chars pivots to its outline, as today', async () => {
    const p = writeFixture('note-off.md', NOTE)
    const { data } = await withFlag(undefined, () => read(p))
    expect(data.type).toBe('outline')
  })

  test('on: the same note comes back whole', async () => {
    const p = writeFixture('note-on.md', NOTE)
    const { data } = await withFlag('1', () => read(p))
    expect(data.type).toBe('text')
    if (data.type !== 'text') throw new Error('expected text')
    expect(data.file.numLines).toBe(200)
  })

  test('on: a short diff past 10k chars comes back whole', async () => {
    const diff = unifiedDiff(3, 60)
    expect(diff.length).toBeGreaterThan(10_000)
    expect(diff.split('\n').length - 1).toBeLessThan(250)
    const p = writeFixture('short.diff', diff)
    const { data } = await withFlag('1', () => read(p))
    expect(data.type).toBe('text')
  })

  test('on: a note of 250 lines or more still pivots', async () => {
    const p = writeFixture('long-note.md', markdown(300, 50))
    const { data } = await withFlag('1', () => read(p))
    expect(data.type).toBe('outline')
  })

  test('on: a short note past the 25k-char ceiling still pivots', async () => {
    const wide = markdown(200, 150)
    expect(wide.length).toBeGreaterThan(25_000)
    const p = writeFixture('wide-note.md', wide)
    const { data } = await withFlag('1', () => read(p))
    expect(data.type).toBe('outline')
  })

  test('on: code is untouched — a short wide source file still pivots', async () => {
    const fn = (n: number) =>
      [`export function wide${n}(): string {`, `  return '${'z'.repeat(600)}'`, '}', ''].join('\n')
    const source = Array.from({ length: 24 }, (_, i) => fn(i)).join('\n')
    expect(source.length).toBeGreaterThan(10_000)
    expect(source.split('\n').length).toBeLessThan(250)
    const p = writeFixture('wide.ts', source)
    const { data } = await withFlag('1', () => read(p))
    expect(data.type).toBe('outline')
  })
})

// The char trigger scales with the free window (autoOutlineThresholdChars):
// a body the 10k floor would pivot goes whole while most of a 1M window is
// free, and pivots again once the window fills.
describe('FileReadTool — the auto-outline trigger follows the free window', () => {
  const MODEL = 'claude-opus-5-5[1m]'
  /** ~14k chars over well under 250 lines: only the char trigger can fire. */
  function midTsSource(): string {
    const fn = (n: number) => `export function mid${n}(arg: number): number {\n  return arg * ${n} // ${'pad-'.repeat(560)}\n}\n`
    return Array.from({ length: 6 }, (_, i) => fn(i)).join('\n')
  }
  const MID_TS = midTsSource()

  /** A context whose last response read `used` tokens of the window. */
  function contextUsing(used: number): ToolUseContext {
    const response = {
      type: 'assistant',
      uuid: 'a1',
      message: {
        id: 'msg_used',
        role: 'assistant',
        model: MODEL,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: used, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
    return { ...makeContext(), messages: [response], options: { mainLoopModel: MODEL } } as unknown as ToolUseContext
  }

  // The knobs that move the trigger, pinned so a shell that exports one
  // cannot decide these tests (review of 2026-12-19).
  const KNOBS = ['CLAUDIN_AUTO_OUTLINE_DYNAMIC', 'CLAUDIN_AUTO_COMPACT_WINDOW'] as const
  const saved: Partial<Record<(typeof KNOBS)[number], string>> = {}
  beforeEach(() => {
    for (const knob of KNOBS) {
      saved[knob] = process.env[knob]
      delete process.env[knob]
    }
  })
  afterEach(() => {
    for (const knob of KNOBS) {
      if (saved[knob] === undefined) delete process.env[knob]
      else process.env[knob] = saved[knob]
    }
  })

  test('the fixture sits between the floor and the cap', () => {
    expect(MID_TS.length).toBeGreaterThan(12_000)
    expect(MID_TS.length).toBeLessThan(16_000)
  })

  test('the line trigger moves with it: 400 short lines go whole while the window is free, and pivot once it fills', async () => {
    // Under 10k chars, so only the line trigger can fire: 250 lines at the
    // floor, 500 at the cap.
    // Eight functions of ~50 lines: an index worth pivoting to (≤100 lines a symbol).
    const fn = (n: number) =>
      `export function lines${n}(): number[] {\n${Array.from({ length: 48 }, (_, i) => `  const v${i} = ${i}`).join('\n')}\n}\n`
    const LINES_TS = Array.from({ length: 8 }, (_, i) => fn(i)).join('\n')
    expect(LINES_TS.length).toBeLessThan(10_000)
    expect(LINES_TS.split('\n').length).toBeGreaterThan(400)
    const p = writeFixture('many-lines.ts', LINES_TS)
    expect((await read(p, {}, contextUsing(50_000))).data.type).toBe('text')
    const q = writeFixture('many-lines-full.ts', LINES_TS)
    expect((await read(q, {}, contextUsing(getContextWindowForModel(MODEL) - 50_000))).data.type).toBe('outline')
  })

  test('the window is the one autocompact works in: a 1M model compacting at 200k keeps the floor', async () => {
    // 200k less the summary reserve and the 50k read leaves ~130k free: 3.9k
    // chars at 1%, so the 10k floor — not the ~37k of the 1M window.
    process.env.CLAUDIN_AUTO_COMPACT_WINDOW = '200000'
    const p = writeFixture('mid-capped.ts', MID_TS)
    const { data } = await read(p, {}, contextUsing(50_000))
    expect(data.type).toBe('outline')
  })

  test('most of the window free: the body comes back whole', async () => {
    const p = writeFixture('mid-free.ts', MID_TS)
    const { data } = await read(p, {}, contextUsing(50_000))
    expect(data.type).toBe('text')
  })

  test('the window nearly full: it pivots at the floor, as before', async () => {
    const p = writeFixture('mid-full.ts', MID_TS)
    const { data } = await read(p, {}, contextUsing(getContextWindowForModel(MODEL) - 50_000))
    expect(data.type).toBe('outline')
  })

  test('no count to read (a context without messages): the floor', async () => {
    const p = writeFixture('mid-none.ts', MID_TS)
    const { data } = await read(p)
    expect(data.type).toBe('outline')
  })

  // 1% of the free window, past the 20k the 12-19 rule stopped at: ~37k chars
  // on a 1M window with 50k read.
  test('a body over the old 20k ceiling comes back whole while the window is free', async () => {
    // Under a quarter of the token cap by estimate (25k chars), so the cap
    // check counts it locally and never asks the count API.
    const big = `${MID_TS}\n${MID_TS.slice(0, 22_000 - MID_TS.length)}`
    expect(big.length).toBeGreaterThan(21_000)
    expect(big.length).toBeLessThan(24_000)
    const p = writeFixture('big-free.ts', big)
    expect((await read(p, {}, contextUsing(50_000))).data.type).toBe('text')
  })

  // The other three places that ask "does the body fit?" read the same rule.
  test('the symbol pivot: a 300-line symbol with an index comes back whole while the window is free', async () => {
    const method = (n: number) => `  m${n}(): number {\n${Array.from({ length: 46 }, (_, i) => `    const v${i} = ${i}`).join('\n')}\n    return ${n}\n  }\n`
    const source = `export class Big {\n${Array.from({ length: 6 }, (_, i) => method(i)).join('\n')}}\n`
    expect(source.split('\n').length).toBeGreaterThan(250)
    const p = writeFixture('big-symbol.ts', source)
    expect((await read(p, { symbol: 'Big' }, contextUsing(50_000))).data.type).toBe('text')
    const full = await read(p, { symbol: 'Big' }, contextUsing(getContextWindowForModel(MODEL) - 50_000))
    expect(full.data.type).toBe('outline')
  })

  test('the plain-text preview: a 14k log comes back whole while the window is free, as its head and tail once it fills', async () => {
    const log = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(4, '0')} ${'event '.repeat(11)}`).join('\n')
    expect(log.length).toBeGreaterThan(12_000)
    const p = writeFixture('mid.log', log)
    expect((await read(p, {}, contextUsing(50_000))).data.type).toBe('text')
    const full = await read(p, {}, contextUsing(getContextWindowForModel(MODEL) - 50_000))
    expect(full.data.type).toBe('outline')
  })

  test('a structure request a file cannot answer: degraded to the body while it fits, refused once the window fills', async () => {
    // Top-level calls only: no symbol table to build.
    const calls = Array.from({ length: 60 }, (_, i) => `describe('case ${i}', () => { run(${i}, '${'x'.repeat(180)}') })`).join('\n')
    expect(calls.length).toBeGreaterThan(12_000)
    const p = writeFixture('calls-only.ts', calls)
    expect((await read(p, { view: 'outline' }, contextUsing(50_000))).data.type).toBe('text')
    expect(read(p, { view: 'outline' }, contextUsing(getContextWindowForModel(MODEL) - 50_000))).rejects.toThrow(
      'No symbol table could be built',
    )
  })
})
