// Found by the 12-20 review round, red before its fix (F6): Write's whole-file
// refusal names "Read with offset=<line after the run>". For a file whose last
// line is blank (it ends in "\n\n"), that line is the one the coverage count
// never credits (sliceLines drops a trailing "\n" as a terminator), so reading
// it added nothing and the refusal named the same offset again — a loop. When
// all that is left is blank, the refusal names view='full', which unblocks the
// write in one Read. Only a file past MAX_SERVED_FILE_BYTES (32 KB) gets no
// served copy to escape through.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { __resetForTests } from 'src/agent/tools/toolResultCache.js'
import { createFileStateCacheWithSizeLimit, READ_FILE_STATE_CACHE_SIZE } from 'src/shared/fs/fileStateCache.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from 'src/tools/FileWriteTool/FileWriteTool.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/tools/Tool.js'

let dir = ''
const saved: Record<string, string | undefined> = {}
const ENV: Record<string, string | undefined> = {
  CLAUDIN_DISABLE_TOOL_RESULT_CACHE: '1',
  CLAUDIN_DISABLE_READ_COVERAGE_GATE: undefined,
  CLAUDIN_SIMPLE: '1',
}

beforeAll(() => {
  setOriginalFsImplementation()
  dir = mkdtempSync(join(tmpdir(), 'f6-review-'))
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  __resetForTests()
})
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  __resetForTests()
  rmSync(dir, { recursive: true, force: true })
})

function makeContext(): ToolUseContext {
  const toolPermissionContext = getEmptyToolPermissionContext()
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
    // A high token cap: no read here asks the counting API.
    fileReadingLimits: { maxSizeBytes: 10_000_000, maxTokens: 10_000_000 },
    updateFileHistoryState: () => {},
    agentId: undefined,
    messages: [],
    getAppState: () => ({ toolPermissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

const read = (context: ToolUseContext, input: Record<string, unknown>) =>
  FileReadTool.call(input as never, context, undefined as never, undefined as never)

async function writeRefusal(context: ToolUseContext, path: string): Promise<string | null> {
  const verdict = await FileWriteTool.validateInput({ file_path: path, content: 'replaced\n' }, context)
  return verdict.result ? null : (verdict.message ?? '')
}

/** 399 lines of text and a blank 400th: ~40 KB, past the 32 KB a refusal serves. */
function fileEndingInBlankLine(): string {
  const path = join(dir, 'notes.txt')
  const line = (n: number) => `${String(n).padStart(4, '0')} ${'x'.repeat(94)}`
  writeFileSync(path, `${Array.from({ length: 399 }, (_, i) => line(i + 1)).join('\n')}\n\n`)
  return path
}

describe('the refusal names the next offset', () => {
  test('control: the old advice (view=full) unblocks the Write', async () => {
    const path = fileEndingInBlankLine()
    const context = makeContext()
    await read(context, { file_path: path, offset: 1, limit: 200 })
    expect(await writeRefusal(context, path)).not.toBeNull()
    await read(context, { file_path: path, view: 'full' })
    expect(await writeRefusal(context, path)).toBeNull()
  })

  test('following it never loops: once only blank lines are left, it names view=full', async () => {
    const path = fileEndingInBlankLine()
    const context = makeContext()
    await read(context, { file_path: path, offset: 1, limit: 200 })
    expect(await writeRefusal(context, path)).toContain('Read with offset=201.')
    await read(context, { file_path: path, offset: 201 })
    const second = await writeRefusal(context, path)
    // Line 400 is the blank one the count never credits: an offset there would loop.
    expect(second).not.toContain('offset=400')
    expect(second).toContain("view='full'")
    await read(context, { file_path: path, view: 'full' })
    expect(await writeRefusal(context, path)).toBeNull()
  })
})
