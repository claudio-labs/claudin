// F1 for the approved-sed shortcut (opencode comparison, 2026-12-12). The
// permission dialog previews a `sed -i` by decoding the file as UTF-8, and
// applySedEdit writes that preview back. On a file that is not UTF-8 the
// preview already holds U+FFFD for every foreign byte, so applySedEdit writes
// nothing on such a file and returns a sed-shaped error (exit 1), sending the
// model to Read with `encoding` and Edit. Before 2026-12-12 the write turned a
// Latin-1 file into `ef bf bd` soup.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from 'src/shared/fs/fileStateCache.js'
import { applySedEdit } from 'src/tools/BashTool/applySedEdit.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

type SedContext = Pick<ToolUseContext, 'readFileState' | 'updateFileHistoryState'>

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sed-encoding-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const makeContext = (): SedContext =>
  ({
    readFileState: createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE),
    updateFileHistoryState: () => {},
  }) as unknown as SedContext

// Latin-1 `name = "ação"\nmarker = 1\n`
const LATIN1 = Buffer.concat([
  Buffer.from('name = "a'),
  Buffer.from([0xe7, 0xe3]),
  Buffer.from('o"\nmarker = 1\n'),
])

describe('applySedEdit on a non-UTF-8 file', () => {
  test('F1 writes nothing and returns a sed-shaped error', async () => {
    const p = join(dir, 'latin1.txt')
    writeFileSync(p, LATIN1)
    // What the dialog previewed: the file decoded as UTF-8, with the sed applied.
    const preview = LATIN1.toString('utf8').replace('marker = 1', 'marker = 2')

    const result = await applySedEdit({ filePath: p, newContent: preview }, makeContext())

    expect(readFileSync(p).toString('hex')).toBe(LATIN1.toString('hex'))
    expect(result.data.stderr).toContain('Exit code 1')
  })

  test('control: a UTF-8 file gets the previewed content, sed-style success', async () => {
    const p = join(dir, 'utf8.txt')
    writeFileSync(p, 'name = "ação"\nmarker = 1\n')

    const result = await applySedEdit({ filePath: p, newContent: 'name = "ação"\nmarker = 2\n' }, makeContext())

    expect(readFileSync(p, 'utf8')).toBe('name = "ação"\nmarker = 2\n')
    expect(result.data).toEqual({ stdout: '', stderr: '', interrupted: false })
  })
})
