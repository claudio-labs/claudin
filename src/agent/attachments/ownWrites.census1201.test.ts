// B1 of the 2026-11-29..12-01 census: a file the model had read whole, renamed
// in the same directory by its own Bash call (`mv a b`, `git mv`), lost its
// read — the vanished key was dropped and the new name had none, so the next
// Write of the new name was refused "File has not been read yet". 5 of the
// window's 74 read-gate refusals. rename(2) keeps the mtime, which is what lets
// the read follow the file without granting a read the model never made.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { refreshOwnWrites } from 'src/agent/attachments/ownWrites.js'
import { getFileModificationTime } from 'src/shared/fs/file.js'
import { createFileStateCacheWithSizeLimit, type FileState } from 'src/shared/fs/fileStateCache.js'
import { readFileInRange } from 'src/shared/fs/readFileInRange.js'

const FLAG = 'CLAUDIN_OWN_WRITES'
let dir = ''
let priorFlag: string | undefined

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'census1201-own-writes-')))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  priorFlag = process.env[FLAG]
  // Unset on purpose: on by default.
  delete process.env[FLAG]
})
afterEach(() => {
  if (priorFlag === undefined) delete process.env[FLAG]
  else process.env[FLAG] = priorFlag
})

/** Writes `content` with an mtime `seconds` from now: past or future, never ambiguous. */
function writeAt(path: string, content: string, seconds: number): void {
  writeFileSync(path, content)
  const when = new Date(Date.now() + seconds * 1000)
  utimesSync(path, when, when)
}

/** What a whole-file Read leaves behind: its content is readFileInRange's, without the final newline. */
async function readEntry(path: string): Promise<FileState> {
  const { content } = await readFileInRange(path, 0)
  return { content, timestamp: getFileModificationTime(path), offset: 1, limit: undefined }
}

const BODY = 'export const relogin = () => true\n'
const READ_BODY = 'export const relogin = () => true'

describe('B1 a read file renamed by the call keeps its read', () => {
  // agent 2026-11-30: `cd src && mv x.review-repro.test.ts x.relogin.test.ts`,
  // then Write x.relogin.test.ts → "File has not been read yet".
  test('census 12-01 B1: after a same-directory `mv a b`, the read follows the file to b', async () => {
    const from = join(dir, 'x.review-repro.test.ts')
    const to = join(dir, 'x.relogin.test.ts')
    writeAt(from, BODY, -60)
    const cache = createFileStateCacheWithSizeLimit(10)
    cache.set(from, await readEntry(from))
    const startedAt = Date.now()
    renameSync(from, to)

    const own = await refreshOwnWrites(cache, startedAt, dir)

    expect(cache.get(to)?.content).toBe(READ_BODY)
    expect(cache.get(from)).toBeUndefined()
    expect(own.changed).toEqual([to])
    expect(own.note).toContain('x.relogin.test.ts')
  })

  test('B1 control: a file with the same mtime but other bytes is not adopted', async () => {
    const from = join(dir, 'gone.ts')
    const other = join(dir, 'other.ts')
    writeAt(from, BODY, -120)
    const cache = createFileStateCacheWithSizeLimit(10)
    const entry = await readEntry(from)
    cache.set(from, entry)
    const startedAt = Date.now()
    // Not a rename: the read file is deleted and an unrelated file carries its
    // mtime. The model never saw these bytes.
    unlinkSync(from)
    writeFileSync(other, 'export const unrelated = 1\n')
    const when = new Date(entry.timestamp)
    utimesSync(other, when, when)

    const own = await refreshOwnWrites(cache, startedAt, dir)

    expect(cache.get(other)).toBeUndefined()
    expect(own.changed).toEqual([])
  })

  test('B1 control: a file rewritten in place is brought up to date', async () => {
    const path = join(dir, 'inplace.ts')
    writeAt(path, 'export const a = 1\n', -60)
    const cache = createFileStateCacheWithSizeLimit(10)
    cache.set(path, await readEntry(path))
    const startedAt = Date.now()
    writeAt(path, 'export const a = 2\n', 5)

    const own = await refreshOwnWrites(cache, startedAt, dir)

    expect(own.changed).toEqual([path])
    expect(cache.get(path)?.content).toBe('export const a = 2')
  })
})
