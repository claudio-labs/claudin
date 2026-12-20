// A `symbol=` Read is held to the Read token cap, and so is a range of a code
// file. readDispatch.ts returned makeUnfoldData(...) for a symbol before any
// validateContentTokens call, so a symbol over the cap came back whole — and
// Read's result is never persisted or clipped downstream, on the grounds that
// its output is bounded by the cap (FileReadTool.ts, maxResultSizeChars). The
// symbol-outline pivot only catches a symbol of >= 250 lines with >= 3 inner
// symbols; one long function of plain statements has none. A range of the
// same lines, on a code file, was answered with the outline of the whole file:
// the over-cap outline arm did not look at offset/limit.
//
// No token count leaves the process: past a quarter of the cap the count goes
// through the VCR layer (providers/vcr.ts), which on a missing cassette would
// call the API and write the cassette under the repo. Here the cassettes live
// in a temp dir, the two bodies a paged read counts are recorded up front as
// `{ tokenCount: null }` (what every cassette in the repo holds: the count is
// then the local estimate), and CI=1 makes any other lookup throw instead.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { roughTokenCountEstimationForFileType } from 'src/agent/context/tokenEstimation.js'
import { withTokenCountVCR } from 'src/providers/vcr.js'
import { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { DEFAULT_MAX_OUTPUT_TOKENS } from 'src/tools/FileReadTool/limits.js'
import {
  findSymbolEntry,
  READ_AUTO_OUTLINE_MIN_SYMBOLS,
  READ_AUTO_OUTLINE_THRESHOLD_LINES,
  scanFile,
  symbolsInside,
} from 'src/tools/FileReadTool/outlineView.js'
import { linesUnderCap } from 'src/tools/FileReadTool/overCapPage.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const CAP = DEFAULT_MAX_OUTPUT_TOKENS
const STATEMENTS = 3_000

let dir = ''

/** What each test runs under, and puts back. `undefined` clears the variable. */
function testEnv(): Record<string, string | undefined> {
  return {
    // Bare mode: no skill discovery around the read.
    CLAUDIN_SIMPLE: '1',
    // Every Read reaches call().
    CLAUDIN_DISABLE_TOOL_RESULT_CACHE: '1',
    // The outline gate as the bundle has it (every feature() reads false here).
    CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION: '1',
    // Token-count cassettes are read from, and written to, the temp dir.
    CLAUDIN_TEST_FIXTURES_ROOT: join(dir, 'cassettes'),
    // A cassette that is missing throws; it is never fetched.
    CI: '1',
    VCR_RECORD: undefined,
  }
}

let priorEnv: Record<string, string | undefined> = {}

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'read-symbol-cap-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  const next = testEnv()
  priorEnv = Object.fromEntries(Object.keys(next).map(name => [name, process.env[name]]))
  setEnv(next)
})

afterEach(() => {
  setEnv(priorEnv)
})

function makeContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
    fileReadingLimits: { maxSizeBytes: 10 * 1024 * 1024, maxTokens: CAP },
    getAppState: () => ({ toolPermissionContext: {} }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

type ReadInput = { symbol?: string; offset?: number; limit?: number; view?: 'outline' | 'full' }

async function readData(filePath: string, input: ReadInput, context: ToolUseContext) {
  const { data } = await FileReadTool.call({ file_path: filePath, ...input }, context, undefined as never, undefined as never)
  return data
}

async function read(filePath: string, input: ReadInput, context: ToolUseContext) {
  const data = await readData(filePath, input, context)
  if (data.type !== 'text') throw new Error(`expected a text result, got ${data.type}`)
  return data.file
}

/**
 * One function of STATEMENTS plain assignments — no declaration inside it, so
 * the symbol-outline pivot has nothing to show — between two small ones.
 */
function fixture(): { lines: string[]; start: number; end: number } {
  const lines = ['export function small(seed: number): number {', '  return seed + 1', '}', '']
  const start = lines.length + 1
  lines.push('export function big(total: number): number {')
  for (let i = 1; i <= STATEMENTS; i++) {
    lines.push(`  total = (total * 31 + ${i}) % 1000003 // step ${String(i).padStart(4, '0')}`)
  }
  lines.push('  return total', '}')
  const end = lines.length
  lines.push('', 'export function tail(seed: number): number {', '  return seed - 1', '}')
  return { lines, start, end }
}

const estimate = (text: string): number => roughTokenCountEstimationForFileType(text, 'ts')

/** Records the count of `body` as unavailable, so the cap check uses its estimate and asks nobody. */
async function recordNoApiCount(body: string): Promise<void> {
  // The key countTokensWithAPI gives a body (tokenEstimation.ts).
  setEnv({ CI: undefined, VCR_RECORD: '1' })
  try {
    await withTokenCountVCR([{ role: 'user', content: body }], [], async () => null)
  } finally {
    setEnv({ CI: '1', VCR_RECORD: undefined })
  }
}

describe('a symbol over the Read token cap', () => {
  const { lines, start, end } = fixture()
  const span = end - start + 1
  const body = lines.slice(start - 1, end).join('\n')

  /** Writes the file and records the two counts a paged read of `big` makes: the body, then its first page. */
  async function writeFixture(name: string): Promise<string> {
    const path = join(dir, name)
    writeFileSync(path, lines.join('\n') + '\n')
    const pageLines = linesUnderCap(body.split('\n'), estimate(body), CAP)
    await recordNoApiCount(body)
    await recordNoApiCount(body.split('\n').slice(0, pageLines).join('\n'))
    return path
  }

  test('the fixture is over the cap, long enough to pivot, with nothing inside to pivot to', async () => {
    const path = await writeFixture('fixture.ts')
    expect(estimate(body)).toBeGreaterThan(CAP)
    // The scan readDispatch makes, and the two conditions of its symbol pivot.
    const scanned = await scanFile(path, 'typescript', new AbortController().signal)
    if (scanned === null) throw new Error('the fixture did not scan')
    const big = findSymbolEntry(scanned.entries, 'big')
    if (!big) throw new Error('the scan did not find `big`')
    expect([big.startLine, big.endLine]).toEqual([start, end])
    expect(span).toBeGreaterThanOrEqual(READ_AUTO_OUTLINE_THRESHOLD_LINES)
    expect(symbolsInside(scanned.entries, big).length).toBeLessThan(READ_AUTO_OUTLINE_MIN_SYMBOLS)
  })

  test('Read(symbol) returns a first page under the cap and says where the next one starts', async () => {
    const path = await writeFixture('symbol.ts')
    const context = makeContext()
    const file = await read(path, { symbol: 'big' }, context)

    expect(file.startLine).toBe(start)
    expect(estimate(file.content)).toBeLessThanOrEqual(CAP)
    expect(file.numLines).toBeLessThan(span)
    expect(file.content).toBe(body.split('\n').slice(0, file.numLines).join('\n'))
    expect(file.note).toContain(`Symbol 'big' is ~${estimate(body).toLocaleString('en-US')} tokens, over the`)
    expect(file.note).toContain(`Read with offset=${start + file.numLines} limit=`)
    expect(file.note).toContain('for the next page')
    // The read gate records the lines that were delivered, not the symbol's span.
    expect(context.readFileState.get(path)).toMatchObject({ offset: start, limit: file.numLines })
  })

  /** What a paged read of `big` returns: its first lines, and the note that names the next page. */
  function expectFirstPage(file: Awaited<ReturnType<typeof read>>, asked: string): void {
    expect(file.startLine).toBe(start)
    expect(estimate(file.content)).toBeLessThanOrEqual(CAP)
    expect(file.numLines).toBeLessThan(span)
    expect(file.content).toBe(body.split('\n').slice(0, file.numLines).join('\n'))
    expect(file.note).toStartWith(
      `Lines ${start}-${start + file.numLines - 1} of ${lines.length} are shown. ${asked} is ~${estimate(body).toLocaleString('en-US')} tokens, over the ${CAP.toLocaleString('en-US')}-token cap.`,
    )
    const left = span - file.numLines
    expect(file.note).toEndWith(
      `Read with offset=${start + file.numLines} limit=${Math.min(file.numLines, left)} for the next page.`,
    )
  }

  test("the same lines asked with offset/limit and view='full' come back as a page with the over-cap note", async () => {
    const path = await writeFixture('range-full.ts')
    const context = makeContext()
    const file = await read(path, { offset: start, limit: span, view: 'full' }, context)

    expectFirstPage(file, 'The range asked for')
    expect(context.readFileState.get(path)).toMatchObject({ offset: start, limit: file.numLines })
  })

  test('the same lines of a plain-text twin, asked with offset/limit, come back as that page too', async () => {
    const path = await writeFixture('range.txt')
    const context = makeContext()
    const file = await read(path, { offset: start, limit: span }, context)

    expectFirstPage(file, 'The range asked for')
    expect(context.readFileState.get(path)).toMatchObject({ offset: start, limit: file.numLines })
  })

  test('a range over the cap of a code file comes back as its first page, not as the outline of the file', async () => {
    const path = await writeFixture('range.ts')
    const context = makeContext()
    const data = await readData(path, { offset: start, limit: span }, context)

    expect(data.type).toBe('text')
    if (data.type !== 'text') return
    expectFirstPage(data.file, 'The range asked for')
  })

  test('a symbol under the cap still comes back whole, with no note', async () => {
    const path = await writeFixture('small.ts')
    const context = makeContext()
    const file = await read(path, { symbol: 'small' }, context)

    expect(file.content).toBe(lines.slice(0, 3).join('\n'))
    expect(file.note).toBeUndefined()
    expect(context.readFileState.get(path)).toMatchObject({ offset: 1, limit: 3 })
  })
})
