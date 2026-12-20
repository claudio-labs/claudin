// A Read served from the tool-result cache re-seeds the read state with what
// the result delivered — never with "the whole file" for a result that was
// part of it.
//
// A cache HIT skips call(), so FileReadTool.onCacheHit re-seeds readFileState
// when the context has no entry for the file. It took `offset = 1` and `limit`
// from the INPUT. A symbol Read carries neither, while its call() records the
// symbol's own range (makeUnfoldData: offset = first line, limit = span); a
// Read with view='full' over the token cap carries neither, while its call()
// records the page it returned. The replay recorded both as "lines 1 to the
// end of the file":
//   - Write's whole-file gate then accepted replacing a 300-line file of
//     which the model was shown 20 lines;
//   - a plain Read of the file matched the seeded range and was answered with
//     the `file_unchanged` stub — the model never got the body it asked for.
//
// The two contexts are those of readGateCacheHit.test.ts: a forked sub-agent
// runs on a clone of readFileState but shares the process-global tool-result
// cache, so its Read makes the main thread's identical Read a hit.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { roughTokenCountEstimationForFileType } from 'src/agent/context/tokenEstimation.js'
import { __resetForTests, getStats } from 'src/agent/tools/toolResultCache.js'
import { withTokenCountVCR } from 'src/providers/vcr.js'
import { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { linesUnderCap } from 'src/tools/FileReadTool/overCapPage.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { isWholeFileView, needsWholeFileRead, satisfiesReadGate } from 'src/tools/shared/readBeforeEditMessages.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

let dir = ''

function testEnv(): Record<string, string | undefined> {
  return {
    // The cache is the subject: the killswitch other Read suites set is cleared.
    CLAUDIN_DISABLE_TOOL_RESULT_CACHE: undefined,
    // The whole-file gate is the observer: its killswitch is cleared too.
    CLAUDIN_DISABLE_READ_COVERAGE_GATE: undefined,
    // Bare mode: no skill discovery around the read.
    CLAUDIN_SIMPLE: '1',
    // The outline gate as the bundle has it.
    CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION: '1',
    // Token-count cassettes are read from, and written to, the temp dir, and
    // one that is missing throws; it is never fetched. Only the last test is
    // large enough to ask for a count, and records its own.
    CLAUDIN_TEST_FIXTURES_ROOT: join(dir, 'cassettes'),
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
  setOriginalFsImplementation()
  dir = mkdtempSync(join(tmpdir(), 'read-cache-hit-delivered-'))
})

afterAll(() => {
  __resetForTests()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  const next = testEnv()
  priorEnv = Object.fromEntries(Object.keys(next).map(name => [name, process.env[name]]))
  setEnv(next)
  __resetForTests()
})

afterEach(() => {
  setEnv(priorEnv)
})

function makeContext(fileReadingLimits?: { maxSizeBytes: number; maxTokens: number }): ToolUseContext {
  const toolPermissionContext = getEmptyToolPermissionContext()
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
    fileReadingLimits,
    updateFileHistoryState: () => {},
    agentId: undefined,
    messages: [],
    getAppState: () => ({ toolPermissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

type ReadInput = { file_path: string; symbol?: string; offset?: number; limit?: number; view?: 'outline' | 'full' }

function read(context: ToolUseContext, input: ReadInput) {
  return FileReadTool.call(input, context, undefined as never, undefined as never)
}

/** Records the count of `body` as unavailable (what every cassette in the repo holds), so the cap check uses its estimate and asks nobody. */
async function recordNoApiCount(body: string): Promise<void> {
  // The key countTokensWithAPI gives a body (tokenEstimation.ts).
  setEnv({ CI: undefined, VCR_RECORD: '1' })
  try {
    await withTokenCountVCR([{ role: 'user', content: body }], [], async () => null)
  } finally {
    setEnv({ CI: '1', VCR_RECORD: undefined })
  }
}

/** Whether Write would replace the file in this context (its validateInput). */
async function writeIsAccepted(context: ToolUseContext, path: string): Promise<boolean> {
  const verdict = await FileWriteTool.validateInput({ file_path: path, content: 'export const replaced = true\n' }, context)
  return verdict.result
}

const BEFORE = 140
const BODY = 18
const AFTER = 140
/** `target` spans lines 141-160 of the 300-line file. */
const START = BEFORE + 1
const SPAN = BODY + 2
const TOTAL = BEFORE + SPAN + AFTER

/** A 300-line module whose only function, `target`, is 20 lines in the middle. */
function fixtureLines(): string[] {
  const lines: string[] = []
  for (let i = 1; i <= BEFORE; i++) lines.push(`export const before${i} = ${i}`)
  lines.push('export function target(seed: number): number {')
  for (let i = 1; i < BODY; i++) lines.push(`  seed = seed * 31 + ${i}`)
  lines.push('  return seed', '}')
  for (let i = 1; i <= AFTER; i++) lines.push(`export const after${i} = ${i}`)
  return lines
}

function writeFixture(name: string): string {
  const path = join(dir, name)
  writeFileSync(path, fixtureLines().join('\n') + '\n')
  return path
}

describe('a symbol Read served from the tool-result cache', () => {
  // The premise: a symbol Read is a `text` result with no noResultCache, so it
  // is stored, and the identical Read of a context with no entry for the file
  // (bypassResultCache: "first read of this path") hits.
  test('is a text result the cache stores, served to the identical Read of another context', async () => {
    const path = writeFixture('premise.ts')
    expect(fixtureLines()).toHaveLength(TOTAL)
    const fork = makeContext()
    const main = makeContext()

    const first = await read(fork, { file_path: path, symbol: 'target' })
    expect(first.noResultCache).toBeUndefined()
    if (first.data.type !== 'text') throw new Error(`expected a text result, got ${first.data.type}`)
    expect(first.data.file).toMatchObject({ startLine: START, numLines: SPAN, totalLines: TOTAL })
    expect(first.data.file.content).toBe(fixtureLines().slice(START - 1, START - 1 + SPAN).join('\n'))
    expect(getStats()).toMatchObject({ hits: 0, misses: 1 })

    const replayed = await read(main, { file_path: path, symbol: 'target' })
    expect(getStats()).toMatchObject({ hits: 1, misses: 1 })
    expect(replayed.data).toBe(first.data)
  })

  test('where call() ran, leaves the range of the symbol: Write is refused and a plain Read returns the file', async () => {
    const path = writeFixture('called.ts')
    const fork = makeContext()
    await read(fork, { file_path: path, symbol: 'target' })

    const entry = fork.readFileState.get(path)
    expect(entry).toMatchObject({ offset: START, limit: SPAN })
    expect(satisfiesReadGate(entry) && needsWholeFileRead(entry)).toBe(true)
    expect(await writeIsAccepted(fork, path)).toBe(false)
    const plain = await read(fork, { file_path: path })
    expect(plain.data.type).not.toBe('file_unchanged')
  })

  test('seeds the range of the symbol on a hit, never a whole-file entry', async () => {
    const path = writeFixture('seed.ts')
    const { data } = await read(makeContext(), { file_path: path, symbol: 'target' })
    if (data.type !== 'text') throw new Error(`expected a text result, got ${data.type}`)

    const fresh = makeContext()
    FileReadTool.onCacheHit?.({ file_path: path, symbol: 'target' }, fresh, data)

    const seeded = fresh.readFileState.get(path)
    if (!seeded) throw new Error('the hit seeded nothing')
    expect(isWholeFileView(seeded)).toBe(false)
    expect({ offset: seeded.offset, limit: seeded.limit }).toEqual({ offset: START, limit: SPAN })
    expect(seeded.content).toBe(data.file.content)
  })

  test('leaves Write refusing to replace the 300-line file the model saw 20 lines of', async () => {
    const path = writeFixture('write.ts')
    const fork = makeContext()
    const main = makeContext()
    await read(fork, { file_path: path, symbol: 'target' })
    await read(main, { file_path: path, symbol: 'target' })
    expect(getStats().hits).toBe(1)

    expect(await writeIsAccepted(main, path)).toBe(false)
  })

  test('leaves a plain Read of the file returning the file, not the unchanged stub', async () => {
    const path = writeFixture('plain.ts')
    const fork = makeContext()
    const main = makeContext()
    await read(fork, { file_path: path, symbol: 'target' })
    await read(main, { file_path: path, symbol: 'target' })
    expect(getStats().hits).toBe(1)

    const plain = await read(main, { file_path: path })
    expect(plain.data.type).not.toBe('file_unchanged')
  })
})

describe('a ranged Read served from the tool-result cache', () => {
  // Already pinned by readGateCacheHit.test.ts ("the seeded entry describes
  // the range that was read"); here with the same lines and the same gate.
  test('seeds that range, and Write is refused', async () => {
    const path = writeFixture('range.ts')
    const fork = makeContext()
    const main = makeContext()
    await read(fork, { file_path: path, offset: START, limit: SPAN })
    await read(main, { file_path: path, offset: START, limit: SPAN })
    expect(getStats().hits).toBe(1)

    const seeded = main.readFileState.get(path)
    expect(seeded).toMatchObject({ offset: START, limit: SPAN })
    expect(seeded?.content).toBe(fork.readFileState.get(path)?.content)
    expect(await writeIsAccepted(main, path)).toBe(false)
    const plain = await read(main, { file_path: path })
    expect(plain.data.type).not.toBe('file_unchanged')
  })

  // A Read past the token cap asked with view='full' returns its first page
  // (overCapPage.ts): a text result, cached, whose input names no limit.
  test("that returned the first page of a view='full' Read seeds that page, and Write is still refused", async () => {
    const cap = 1_000
    const lines = Array.from({ length: 400 }, (_, i) => `line ${String(i + 1).padStart(4, '0')} ${'lorem ipsum '.repeat(4)}`)
    const body = lines.join('\n')
    const path = join(dir, 'paged.txt')
    writeFileSync(path, body + '\n')
    // The two counts the paged read makes: the body, then its first page.
    await recordNoApiCount(body)
    await recordNoApiCount(lines.slice(0, linesUnderCap(lines, roughTokenCountEstimationForFileType(body, 'txt'), cap)).join('\n'))

    const limits = { maxSizeBytes: 10 * 1024 * 1024, maxTokens: cap }
    const fork = makeContext(limits)
    const main = makeContext(limits)
    const first = await read(fork, { file_path: path, view: 'full' })
    if (first.data.type !== 'text') throw new Error(`expected a text result, got ${first.data.type}`)
    const page = first.data.file.numLines
    expect(page).toBeLessThan(lines.length)
    // Where call() ran: the page is the range on record, and Write is refused.
    expect(fork.readFileState.get(path)).toMatchObject({ offset: 1, limit: page })
    expect(await writeIsAccepted(fork, path)).toBe(false)

    await read(main, { file_path: path, view: 'full' })
    expect(getStats().hits).toBe(1)
    expect(main.readFileState.get(path)).toMatchObject({ offset: 1, limit: page })
    expect(await writeIsAccepted(main, path)).toBe(false)
  })
})
