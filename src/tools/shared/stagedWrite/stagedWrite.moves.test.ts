import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { getTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { getFsImplementation, setFsImplementation, setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  isUnexpectedlyModified,
  lspRenamesOf,
  readFileForStaging,
  rollbackChange,
  stageAdd,
  stageAsIs,
  stageMove,
  writeChange,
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

// A directory move carries its gitignored files, a .git, links and empty
// directories through stageAsIs, never read. One landing in tracked team
// memory skipped the guards stageMove runs: a gitignored notes file with a
// token in it went into the team directory as it was.
describe('stageAsIs', () => {
  test('a file holding a secret is refused in team memory, as stageMove refuses it', () => {
    const from = join(dir, 'notes.md')
    writeFileSync(from, `token: ${GITHUB_PAT}\n`)
    expect(() => stageAsIs(from, join(getTeamMemPath(), 'leaked-notes.md'))).toThrow('cannot be written to team memory')
  })

  test('a directory with a secret inside is refused in team memory', () => {
    mkdirSync(join(dir, 'notes'))
    writeFileSync(join(dir, 'notes/a.md'), `token: ${GITHUB_PAT}\n`)
    expect(() => stageAsIs(join(dir, 'notes'), join(getTeamMemPath(), 'notes'))).toThrow('cannot be written to team memory')
  })

  test('a link cannot be judged, so it does not land in team memory', () => {
    writeFileSync(join(dir, 'target.md'), 'fine\n')
    symlinkSync(join(dir, 'target.md'), join(dir, 'link.md'))
    expect(() => stageAsIs(join(dir, 'link.md'), join(getTeamMemPath(), 'link.md'))).toThrow('team memory')
  })

  test('an empty directory, or anything landing outside team memory, is staged as it is', () => {
    mkdirSync(join(dir, 'empty'))
    expect(stageAsIs(join(dir, 'empty'), join(getTeamMemPath(), 'empty'))).toMatchObject({ asIs: true })
    writeFileSync(join(dir, 'notes.md'), `token: ${GITHUB_PAT}\n`)
    expect(stageAsIs(join(dir, 'notes.md'), join(dir, 'elsewhere.md'))).toMatchObject({ asIs: true })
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

// A case-only rename on a case-insensitive disk (APFS, NTFS): `Foo.ts` and
// `foo.ts` are one file. Writing the new name and unlinking the old one, as
// an edited move commits, would delete it; so would a rollback that writes
// the old name and unlinks the new. Simulated here: every call the commit
// makes is recorded, and the two names stat as one inode.
describe('a move between two names of one file', () => {
  test('commits and rolls back by renaming, never by unlinking', () => {
    const from = writeAndPath('Foo.ts')
    const to = join(dir, 'foo.ts')
    const real = getFsImplementation()
    const calls: string[] = []
    // Either name answers for whichever of the two is on disk.
    const oneFile = (path: string): string =>
      path === from || path === to ? (real.existsSync(from) ? from : to) : path
    setFsImplementation({
      ...real,
      existsSync: (path: string) => real.existsSync(oneFile(path)),
      statSync: (path: string) => real.statSync(oneFile(path)),
      renameSync(a: string, b: string) {
        calls.push(`rename ${a.slice(dir.length + 1)} ${b.slice(dir.length + 1)}`)
        real.renameSync(a, b)
      },
      unlinkSync(path: string) {
        calls.push(`unlink ${path.slice(dir.length + 1)}`)
        real.unlinkSync(path)
      },
    })
    try {
      const change = stageMove(from, to, { base: readFileForStaging(from), newContent: 'export const a = 2\n' })
      expect(isUnexpectedlyModified(change)).toBe(false)
      writeChange(change)
      rollbackChange(change)
    } finally {
      setOriginalFsImplementation()
    }
    expect(calls.filter(call => call.startsWith('unlink'))).toEqual([])
    // The text writes rename a temporary file into place; what matters is the
    // file itself going to the new name and back.
    expect(calls.filter(call => !call.includes('.tmp.'))).toEqual(['rename Foo.ts foo.ts', 'rename foo.ts Foo.ts'])
  })
})

function writeAndPath(name: string): string {
  const path = join(dir, name)
  writeFileSync(path, 'x\n')
  return path
}
