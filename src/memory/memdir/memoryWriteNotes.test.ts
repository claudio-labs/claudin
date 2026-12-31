import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot } from 'src/platform/bootstrap/state.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import {
  memoryHygieneNotesIn,
  memoryWriteNotes,
  notesToAdvice,
  type MemoryWrite,
} from 'src/memory/memdir/memoryFormatGuard.js'
import { memoryTokens, type VisibleMemory } from 'src/memory/memdir/memoryHygiene.js'
import { getGlobalMemPath, getPrivateMemPath } from 'src/memory/memdir/paths.js'
import { COMMIT_WITH_BRANCH_NOTE } from 'src/shared/constants/worktreeSafety.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import { applyPatchMemoryNotes } from 'src/tools/ApplyPatchTool/applyPatch.js'
import { makeCheckouts } from 'src/vcs/git/__testutils__/checkouts.js'

const GLOBAL = '/home/u/.claudin/memory/'
const PRIVATE = '/repo/.claudin/memory/'
const TEAM = '/repo/.claudin/memory/team/'
const dirs = testMemoryDirs({ global: GLOBAL, private: PRIVATE, team: TEAM })

const memory = (lines: string[], body = 'Body.'): string => `---\n${lines.join('\n')}\n---\n\n${body}\n`
const visible = (scope: VisibleMemory['scope'], path: string, name: string, description: string): VisibleMemory => ({
  scope,
  path,
  name,
  tokens: memoryTokens(path, name, description),
})

const SAVED = [visible('team', `${TEAM}notes-sc-14.md`, 'notes-sc-14', 'adding a runtime dependency needs a review in the #deps channel first')]
const DEPS = memory(['name: runtime-deps-review', 'description: new runtime dependencies need a review in #deps before landing', 'type: project'])
const fresh = (content: string | null): MemoryWrite => ({ content, isNew: true })

describe('memoryHygieneNotesIn', () => {
  test('a new memory that reads like a saved one names it', () => {
    const [note] = memoryHygieneNotesIn(dirs, `${TEAM}runtime-deps-review.md`, fresh(DEPS), () => SAVED)
    expect(note).toContain('`runtime-deps-review.md` reads like a memory already saved: `team:notes-sc-14.md`')
    expect(note).toContain('update that one and delete this one')
  })

  test('an update of a memory already on disk, or a write with no known content, gets none', () => {
    expect(memoryHygieneNotesIn(dirs, `${TEAM}runtime-deps-review.md`, { content: DEPS, isNew: false }, () => SAVED)).toEqual([])
    expect(memoryHygieneNotesIn(dirs, `${TEAM}runtime-deps-review.md`, fresh(null), () => SAVED)).toEqual([])
  })

  test('the memory itself is never its own near-duplicate', () => {
    const self = [visible('team', `${TEAM}runtime-deps-review.md`, 'runtime-deps-review', 'new runtime dependencies need a review in #deps before landing')]
    expect(memoryHygieneNotesIn(dirs, `${TEAM}runtime-deps-review.md`, fresh(DEPS), () => self)).toEqual([])
  })

  test('a dated measurement or status without expires: is asked for one; with it, or a lasting fact, is not', () => {
    const bench = memory(['name: bench-cache-2026-10-31', 'description: the new cache cut 12% of the cost', 'type: project'])
    const [note] = memoryHygieneNotesIn(dirs, `${TEAM}bench-cache-2026-10-31.md`, fresh(bench), () => [])
    expect(note).toContain('reads like a dated measurement or status. Give it `expires: YYYY-MM-DD`')
    const dated = memory(['name: bench-cache-2026-10-31', 'description: the new cache cut 12%', 'type: project', 'expires: 2026-12-31'])
    expect(memoryHygieneNotesIn(dirs, `${TEAM}bench-cache-2026-10-31.md`, fresh(dated), () => [])).toEqual([])
    expect(memoryHygieneNotesIn(dirs, `${TEAM}runtime-deps-review.md`, fresh(DEPS), () => [])).toEqual([])
    const pr = memory(['name: pr-292-review', 'description: PR #292 review, merged', 'type: project'])
    expect(memoryHygieneNotesIn(dirs, `${PRIVATE}pr-292-review.md`, fresh(pr), () => [])).toHaveLength(1)
  })

  test('an index the write leaves over its cap is named with what it loses; one within it is not', () => {
    const line = (n: number) => `- [Note ${n}](note-${n}.md) — ${'a hook that carries far too much of the memory into the index '.repeat(3)}`
    const over = Array.from({ length: 150 }, (_, i) => line(i)).join('\n')
    const [note] = memoryHygieneNotesIn(dirs, `${TEAM}MEMORY.md`, { content: over, isNew: false }, () => [])
    expect(note).toContain('over its cap (200 lines, 25,000 bytes)')
    expect(note).toMatch(/\d+ entries would load without their hook/)
    // Never delete to make room (team decision memory-hygiene): the forks read this note too
    expect(note).not.toMatch(/retire/i)
    expect(note).toContain('a memory is never deleted to make room')
    expect(memoryHygieneNotesIn(dirs, `${TEAM}MEMORY.md`, { content: line(1), isNew: false }, () => [])).toEqual([])
  })

  test('a file outside the memory dirs gets none', () => {
    expect(memoryHygieneNotesIn(dirs, '/repo/src/notes.md', fresh(DEPS), () => SAVED)).toEqual([])
  })
})

describe('the write notes through the session dirs', () => {
  const saved = { config: process.env.CLAUDIN_CONFIG_DIR, hygiene: process.env.CLAUDIN_MEMORY_HYGIENE }
  let savedProjectRoot: string
  let root: string
  let teamDir: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'write-notes-'))
    mkdirSync(join(root, 'project', '.git'), { recursive: true })
    process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
    savedProjectRoot = getProjectRoot()
    setProjectRoot(join(root, 'project'))
    getPrivateMemPath.cache.clear?.()
    getGlobalMemPath.cache.clear?.()
    teamDir = join(getPrivateMemPath(), 'team')
    mkdirSync(teamDir, { recursive: true })
    writeFileSync(
      join(teamDir, 'notes-sc-14.md'),
      memory(['name: notes-sc-14', 'description: adding a runtime dependency needs a review in the #deps channel first', 'type: project']),
    )
    writeFileSync(join(teamDir, 'MEMORY.md'), '- [Supply chain note 14](notes-sc-14.md)\n')
  })

  afterEach(() => {
    if (saved.hygiene === undefined) delete process.env.CLAUDIN_MEMORY_HYGIENE
    else process.env.CLAUDIN_MEMORY_HYGIENE = saved.hygiene
  })

  afterAll(() => {
    setProjectRoot(savedProjectRoot)
    getPrivateMemPath.cache.clear?.()
    getGlobalMemPath.cache.clear?.()
    if (saved.config === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = saved.config
    rmSync(root, { recursive: true, force: true })
  })

  test('a new memory gets the near-duplicate note, read from disk, and never an index-line note', () => {
    const message = notesToAdvice(memoryWriteNotes(join(teamDir, 'runtime-deps-review.md'), fresh(DEPS)))?.message ?? ''
    expect(message).not.toContain('index yet')
    expect(message).toContain('reads like a memory already saved: `team:notes-sc-14.md`')
  })

  test('CLAUDIN_MEMORY_HYGIENE=0 leaves only the description note', () => {
    process.env.CLAUDIN_MEMORY_HYGIENE = '0'
    expect(memoryWriteNotes(join(teamDir, 'runtime-deps-review.md'), fresh(DEPS))).toEqual([])
    const long = memory(['name: runtime-deps-review', `description: ${'new runtime dependencies need a review '.repeat(5)}`, 'type: project'])
    const notes = memoryWriteNotes(join(teamDir, 'runtime-deps-review.md'), fresh(long))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('cut at 100 characters')
  })

  describe('a merge that drops a fact', () => {
    const write = (name: string, body: string, extra = '') =>
      writeFileSync(join(teamDir, `${name}.md`), memory([`name: ${name}`, 'description: d', 'type: project', ...(extra ? [extra] : [])], body))
    const merge = (gone: string, survivorSections: string[]) =>
      applyPatchMemoryNotes({ patchText: ['*** Begin Patch', ...survivorSections, `*** Delete File: ${join(teamDir, `${gone}.md`)}`, '*** End Patch'].join('\n') })?.message ?? ''
    const grow = (name: string, line: string) => [`*** Update File: ${join(teamDir, `${name}.md`)}`, '@@', ' Deploys use the gate.', `+${line}`]

    test('names what no memory the Patch writes keeps, and nothing it keeps', () => {
      write('gone-a', 'Deploys use the gate since #4242, `src/deploy.ts`.')
      write('keep-a', 'Deploys use the gate.')
      expect(merge('gone-a', grow('keep-a', 'Rollbacks too.'))).toContain('`gone-a.md` is deleted, and no memory this Patch writes keeps #4242, `src/deploy.ts`, which it held.')
      write('gone-b', 'Deploys use the gate since #4242.')
      write('keep-b', 'Deploys use the gate.')
      expect(merge('gone-b', grow('keep-b', 'Since #4242.'))).not.toContain('is deleted')
    })

    test('a moved survivor is read where it is before the move', () => {
      write('gone-c', 'Deploys use the gate since #4242.')
      write('keep-c', 'Deploys use the gate since #4242.')
      write('other-c', 'Deploys use the gate.')
      // The moved memory alone keeps the fact: read anywhere else, the other survivor would leave it dropped
      const moved = [`*** Update File: ${join(teamDir, 'keep-c.md')}`, `*** Move to: ${join(teamDir, 'deploys', 'keep-c.md')}`]
      expect(merge('gone-c', [...moved, ...grow('other-c', 'x')])).not.toContain('is deleted')
    })

    test('a lone delete, a memory marked obsolete, and CLAUDIN_MEMORY_HYGIENE=0 get no note', () => {
      write('gone-d', 'Since #4242.')
      expect(merge('gone-d', [])).not.toContain('is deleted')
      write('gone-e', 'Since #4242.', 'obsolete: the gate was removed')
      write('keep-e', 'Deploys use the gate.')
      expect(merge('gone-e', grow('keep-e', 'x'))).not.toContain('is deleted')
      process.env.CLAUDIN_MEMORY_HYGIENE = '0'
      write('gone-f', 'Since #4242.')
      write('keep-f', 'Deploys use the gate.')
      expect(merge('gone-f', grow('keep-f', 'x'))).not.toContain('is deleted')
    })
  })

  test('a team memory written from a worktree says where it is', () => {
    const before = { cwd: getOriginalCwd(), projectRoot: getProjectRoot(), override: process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE }
    const repo = makeCheckouts()
    const ignoring = makeCheckouts({ '.gitignore': '/.claudin\n' })
    const memoryIn = (root: string, ...path: string[]) => join(root, '.claudin', 'memory', ...path)
    /** The notes on a new memory and on a changed one, from a session in `cwd` that started in `started`. */
    const written = (path: string, cwd: string, started = cwd) => {
      setOriginalCwd(cwd)
      setProjectRoot(started)
      getPrivateMemPath.cache.clear?.()
      return [true, false].map(isNew => notesToAdvice(memoryWriteNotes(path, { content: DEPS, isNew }))?.message ?? '')
    }
    try {
      const worktree = repo.addWorktree('feature')
      const file = memoryIn(repo.main, 'team', 'bugs', 'slow-start.md')
      for (const message of [
        ...written(file, worktree, repo.main),
        ...written(file, worktree),
        // A sub-agent in its own worktree, and the session in the main checkout
        ...runWithCwdOverride(worktree, () => written(file, repo.main)),
      ]) {
        expect(message).toContain(`is in the main checkout, \`${repo.main}\`: its \`git status\` lists the change, this worktree's does not. ${COMMIT_WITH_BRANCH_NOTE}`)
      }

      const silent = [
        ...written(file, repo.main),
        ...written(memoryIn(repo.main, 'mine.md'), worktree),
        // Git ignores it: no `git status` lists it
        ...written(memoryIn(ignoring.main, 'team', 'bugs', 'slow-start.md'), ignoring.addWorktree('feature')),
      ]
      process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = join(repo.base, 'elsewhere')
      silent.push(...written(join(repo.base, 'elsewhere', 'team', 'bugs', 'slow-start.md'), worktree))
      for (const message of silent) expect(message).not.toContain('main checkout')
    } finally {
      setOriginalCwd(before.cwd)
      setProjectRoot(before.projectRoot)
      if (before.override === undefined) delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
      else process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = before.override
      getPrivateMemPath.cache.clear?.()
      repo.remove()
      ignoring.remove()
    }
  })

  test('a Patch gets every hygiene note, an index Update included', () => {
    const index = join(teamDir, 'MEMORY.md')
    const longLine = `- [Long](long.md) — ${'detail that belongs in the topic file '.repeat(800)}`
    const patchText = [
      '*** Begin Patch',
      `*** Add File: ${join(teamDir, 'runtime-deps-review.md')}`,
      ...DEPS.trimEnd().split('\n').map(l => `+${l}`),
      `*** Update File: ${index}`,
      '@@',
      ' - [Supply chain note 14](notes-sc-14.md)',
      `+${longLine}`,
      '*** End Patch',
    ].join('\n')
    const message = applyPatchMemoryNotes({ patchText })?.message ?? ''
    expect(message).not.toContain('index yet')
    expect(message).toContain('reads like a memory already saved')
    expect(message).toContain('over its cap')
  })
})
