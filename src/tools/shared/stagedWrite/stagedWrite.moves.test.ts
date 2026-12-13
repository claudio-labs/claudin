import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  lspRenamesOf,
  readFileForStaging,
  stageAdd,
  stageMove,
} from 'src/tools/shared/stagedWrite/stagedWrite.js'

// The staging helpers Refactor builds its batches from, and the rename pairs
// a committed batch hands the language server.

beforeAll(() => {
  setOriginalFsImplementation()
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'staged-moves-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('stageAdd', () => {
  test('stages a new file with its whole content as added lines', () => {
    const change = stageAdd(join(dir, 'new.ts'), 'a\nb\n')
    expect(change).toMatchObject({ type: 'add', oldContent: null, newContent: 'a\nb\n', additions: 2, deletions: 0 })
  })
})

// Fixture credential, assembled at runtime so no scanner meets a token-shaped
// literal in source (teamMemSecretGuard.test.ts does the same).
const GITHUB_PAT = ['ghp', 'x'.repeat(36)].join('_')

describe('stageMove', () => {
  // A move with no edit of its own skipped both guards: a Refactor move of a
  // file holding a secret into the git-tracked team dir was staged as is,
  // where Write, Edit, Patch's Move to and an edited move all refuse it.
  test('a move into team memory is refused when the file holds a secret, edited or not', () => {
    const from = join(dir, 'notes.md')
    writeFileSync(from, `token: ${GITHUB_PAT}\n`)
    const into = join(getTeamMemPath(), 'leaked-notes.md')
    expect(() => stageMove(from, into)).toThrow('cannot be written to team memory')
    const base = readFileForStaging(from, undefined)
    expect(() => stageMove(from, into, { base, newContent: base.content })).toThrow('cannot be written to team memory')
  })

  test('with no new content, the bytes move as they are', () => {
    const from = join(dir, 'a.bin')
    writeFileSync(from, Buffer.from([0, 159, 146, 150]))
    const change = stageMove(from, join(dir, 'b.bin'))
    expect(change).toMatchObject({ type: 'move', rename: true, movePath: join(dir, 'b.bin'), additions: 0 })
    expect(change.structuredPatch).toEqual([])
  })

  test('with new content, the move carries its diff against the base read', () => {
    const from = join(dir, 'a.ts')
    writeFileSync(from, "import x from './x.js'\n")
    const base = readFileForStaging(from)
    const change = stageMove(from, join(dir, 'sub/a.ts'), { base, newContent: "import x from '../x.js'\n" })
    expect(change).toMatchObject({ type: 'move', additions: 1, deletions: 1, oldContent: base.content })
    expect('rename' in change).toBe(false)
  })

  test('a source that is gone is refused', () => {
    expect(() => stageMove(join(dir, 'gone.ts'), join(dir, 'b.ts'))).toThrow('no longer exists')
  })
})

describe('lspRenamesOf', () => {
  test('names each committed move, and nothing else', () => {
    const move = stageMove(writeAndPath('a.ts'), join(dir, 'b.ts'))
    const add = stageAdd(join(dir, 'c.ts'), 'c\n')
    expect(lspRenamesOf([add, move])).toEqual([{ oldPath: join(dir, 'a.ts'), newPath: join(dir, 'b.ts') }])
    expect(lspRenamesOf([add])).toEqual([])
  })
})

function writeAndPath(name: string): string {
  const path = join(dir, name)
  writeFileSync(path, 'x\n')
  return path
}
