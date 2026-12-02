// The rename follow runs for every vanished whole-file read, a plain `rm`
// included. A call that deletes many read files from one large directory
// (`git rm`, a checkout, `rm gen/*`) looked in that directory once per
// read: 300 reads beside 690 siblings came to 207,000 stats, ~2 s after the
// call returned, for no rename.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { refreshOwnWrites } from 'src/agent/attachments/ownWrites.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import { getFsImplementation, setFsImplementation, setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ownwrites-many-vanished-'))
})
afterEach(() => setOriginalFsImplementation())
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('rename follow after many deletions', () => {
  test('one call that deletes 300 read files in a 990-entry directory looks in it once', async () => {
    const cache = createFileStateCacheWithSizeLimit(1000)
    for (let i = 0; i < 990; i++) {
      const p = join(dir, `f${i}.ts`)
      writeFileSync(p, `x${i}`)
      if (i < 300) {
        cache.set(p, { content: `x${i}`, timestamp: Math.floor(statSync(p).mtimeMs), offset: undefined, limit: undefined })
      }
    }
    const startedAt = Date.now()
    for (let i = 0; i < 300; i++) rmSync(join(dir, `f${i}.ts`))

    const real = getFsImplementation()
    let stats = 0
    setFsImplementation({
      ...real,
      async stat(p: string) {
        stats++
        return real.stat(p)
      },
    })
    const own = await refreshOwnWrites(cache, startedAt, dir)
    expect(own.changed).toEqual([])
    // One stat per read and one per sibling is 990; a look per read was 207,000.
    expect(stats).toBeLessThanOrEqual(2_000)
  })
})
