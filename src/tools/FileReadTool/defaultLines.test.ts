// What a Read with no offset and no limit returns, and what the description
// says it returns. Both descriptions promised "up to 2000 lines" by default,
// from a constant (MAX_LINES_TO_READ) that Read's own path never passed on:
// call() hands `limit` through as it came (undefined), and readFileInRange
// reads to the end of the file without one. What bounds a Read is the token
// cap, and past it the outline or the head-and-tail preview, which the
// descriptions already name.
//
// The fixture stays under every limit that could answer instead: 2,500 lines
// of 2 characters is 7,499 chars — under the 10,000 of the text preview and of
// the auto-outline, and (at ~1,900 estimated tokens) under the quarter of the
// 25,000-token cap past which a token count is asked for. No count is made;
// the cassette root and CI=1 below only make sure a change to that could not
// reach the network or write under the repo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { READ_AUTO_OUTLINE_THRESHOLD_CHARS } from 'src/tools/FileReadTool/outlineView.js'
import {
  LINE_FORMAT_INSTRUCTION,
  renderCompactPromptTemplate,
  renderPromptTemplate,
} from 'src/tools/FileReadTool/prompt.js'
import { isWholeFileView } from 'src/tools/shared/readBeforeEditMessages.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const TOTAL_LINES = 2_500

let dir = ''

function testEnv(): Record<string, string | undefined> {
  return {
    // Bare mode: no skill discovery around the read.
    CLAUDIN_SIMPLE: '1',
    // Every Read reaches call().
    CLAUDIN_DISABLE_TOOL_RESULT_CACHE: '1',
    // The outline and preview gates as the bundle has them.
    CLAUDIN_FORCE_AUTO_OUTLINE_ON_ELISION: '1',
    // Belt and braces, see the header: nothing here asks for a token count.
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
  dir = mkdtempSync(join(tmpdir(), 'read-default-lines-'))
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
    getAppState: () => ({ toolPermissionContext: {} }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

async function read(filePath: string, input: { offset?: number; limit?: number }, context: ToolUseContext) {
  const { data } = await FileReadTool.call({ file_path: filePath, ...input }, context, undefined as never, undefined as never)
  if (data.type !== 'text') throw new Error(`expected a text result, got ${data.type}`)
  return data.file
}

/** 2,500 lines of two characters — `00`, `01`, … `99`, `00`, … — 7,499 chars. */
function shortLines(): string[] {
  return Array.from({ length: TOTAL_LINES }, (_, i) => String(i % 100).padStart(2, '0'))
}

function writeFixture(name: string): string {
  const path = join(dir, name)
  writeFileSync(path, shortLines().join('\n') + '\n')
  return path
}

describe('the lines a Read returns by default', () => {
  test('both descriptions say a Read with no offset or limit runs to the end of the file', () => {
    const full = renderPromptTemplate(LINE_FORMAT_INSTRUCTION)
    const compact = renderCompactPromptTemplate(LINE_FORMAT_INSTRUCTION)
    expect(full).toContain('- By default, it reads from the beginning of the file to the end')
    expect(compact).toContain('- With no offset or limit it reads to the end of the file.')
    for (const description of [full, compact]) expect(description).not.toContain('2000')
  })

  test('the fixture is under every limit that could answer instead of the body', () => {
    const body = shortLines().join('\n')
    expect(body.split('\n')).toHaveLength(TOTAL_LINES)
    expect(body.length).toBeLessThan(READ_AUTO_OUTLINE_THRESHOLD_CHARS)
  })

  test('a Read with no offset and no limit returns every line, recorded as the whole file', async () => {
    const path = writeFixture('plain.txt')
    const context = makeContext()
    const file = await read(path, {}, context)

    expect(file.totalLines).toBe(TOTAL_LINES)
    expect(file.numLines).toBe(TOTAL_LINES)
    expect(file.content).toBe(shortLines().join('\n'))
    const entry = context.readFileState.get(path)
    if (!entry) throw new Error('the Read recorded nothing')
    expect(isWholeFileView(entry)).toBe(true)
  })

  test('a Read with a limit returns that many lines, recorded as that range', async () => {
    const path = writeFixture('limited.txt')
    const context = makeContext()
    const file = await read(path, { limit: 2000 }, context)

    expect(file.totalLines).toBe(TOTAL_LINES)
    expect(file.numLines).toBe(2000)
    expect(file.content).toBe(shortLines().slice(0, 2000).join('\n'))
    expect(context.readFileState.get(path)).toMatchObject({ offset: 1, limit: 2000 })
  })
})
