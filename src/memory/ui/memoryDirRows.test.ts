import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { MemoryHeader } from 'src/memory/memdir/memoryScan.js'
import { MEMORY_SCOPE_SPECS, MEMORY_SCOPES } from 'src/memory/memdir/memoryScopes.js'
import {
  buildMemoryDirRows,
  countGlobalOnlyMemories,
  countMemoryFiles,
  encodeBrowseValue,
  memoryDirRowLabel,
  parseBrowseValue,
  removeIndexPointer,
  TIDY_VALUE,
} from 'src/memory/ui/memoryDirRows.js'

const PRIVATE_DIR = '/repo/.claudin/memory'
const INDEX_PATH = join(PRIVATE_DIR, 'MEMORY.md')

// 2026-09-09T12:00:00Z, so ages render deterministically relative to `now`.
const NOW = 1_757_419_200_000
const DAY = 86_400_000

function header(overrides: Partial<MemoryHeader> = {}): MemoryHeader {
  const filename = overrides.filename ?? 'a-memory.md'
  return {
    filename,
    filePath: join(PRIVATE_DIR, filename),
    mtimeMs: NOW - DAY,
    description: 'a description',
    type: 'project',
    expires: null,
    ...overrides,
  }
}

describe('buildMemoryDirRows', () => {
  test('pins the index first and keeps the scan order after it', () => {
    const rows = buildMemoryDirRows(
      [
        header({ filename: 'newest.md', mtimeMs: NOW - DAY }),
        header({ filename: 'older.md', mtimeMs: NOW - 12 * DAY }),
      ],
      { indexPath: INDEX_PATH, indexExists: true },
    )

    expect(rows.map(r => r.value)).toEqual([
      INDEX_PATH,
      join(PRIVATE_DIR, 'newest.md'),
      join(PRIVATE_DIR, 'older.md'),
    ])
    expect(rows[0]!.isIndex).toBe(true)
    expect(rows[1]!.isIndex).toBe(false)
  })

  test('drops entries from subdirectories — the team dir is nested in the private one', () => {
    const rows = buildMemoryDirRows(
      [
        header({
          filename: join('team', 'shared.md'),
          filePath: join(PRIVATE_DIR, 'team', 'shared.md'),
        }),
        header({ filename: 'mine.md' }),
      ],
      { indexPath: INDEX_PATH, indexExists: true },
    )

    expect(rows.map(r => r.value)).toEqual([
      INDEX_PATH,
      join(PRIVATE_DIR, 'mine.md'),
    ])
  })

  test('a memory past its expires: date says so after its age; one through it, or without one, does not', () => {
    const rows = buildMemoryDirRows(
      [
        header({ filename: 'oncall.md', expires: '2026-09-30' }),
        header({ filename: 'freeze.md', expires: '2026-10-16' }),
        header({ filename: 'plain.md' }),
      ],
      { indexPath: INDEX_PATH, indexExists: false, today: '2026-10-16' },
    )
    expect(rows[0]!.label).toEndWith('  expired 2026-09-30')
    expect(rows[1]!.label).not.toContain('expired')
    expect(rows[2]!.label).not.toContain('expired')
  })

  test('includeNested keeps them when the caller wants a flat view', () => {
    const rows = buildMemoryDirRows(
      [
        header({
          filename: join('team', 'shared.md'),
          filePath: join(PRIVATE_DIR, 'team', 'shared.md'),
        }),
      ],
      { indexPath: INDEX_PATH, indexExists: false, includeNested: true },
    )

    expect(rows).toHaveLength(1)
    expect(rows[0]!.value).toBe(join(PRIVATE_DIR, 'team', 'shared.md'))
  })

  test('an empty dir with an index yields the index row alone', () => {
    const rows = buildMemoryDirRows([], {
      indexPath: INDEX_PATH,
      indexExists: true,
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]!.isIndex).toBe(true)
  })

  test('an empty dir with no index yields no rows', () => {
    expect(
      buildMemoryDirRows([], { indexPath: INDEX_PATH, indexExists: false }),
    ).toEqual([])
  })

  test('type tags pad to a common width so the name column aligns', () => {
    const rows = buildMemoryDirRows(
      [
        header({ filename: 'a.md', type: 'user' }),
        header({ filename: 'b.md', type: 'reference' }),
        header({ filename: 'c.md', type: undefined }),
      ],
      { indexPath: INDEX_PATH, indexExists: true },
    )

    // Every name starts at the same column: the index row and the type-less
    // memory pad with blanks, and the longest tag still leaves a gap.
    const TAG_WIDTH = 13
    for (const row of rows) {
      expect(row.label.slice(0, TAG_WIDTH)).toHaveLength(TAG_WIDTH)
      expect(row.label.charAt(TAG_WIDTH)).not.toBe(' ')
    }
    expect(rows[1]!.label.startsWith('[user]')).toBe(true)
    expect(rows[2]!.label.startsWith('[reference]  ')).toBe(true)
    expect(rows[3]!.label.trimStart()).toBe(rows[3]!.label.slice(TAG_WIDTH))
  })

  test('the row carries the frontmatter description, and a missing one is absent', () => {
    const rows = buildMemoryDirRows(
      [
        header({ filename: 'a.md', description: 'why it matters' }),
        header({ filename: 'b.md', description: null }),
      ],
      { indexPath: INDEX_PATH, indexExists: false },
    )

    expect(rows[0]!.description).toBe('why it matters')
    expect(rows[1]!.description).toBeUndefined()
  })

  test('a long description is clipped to one line so the row stays one row', () => {
    const long =
      'Token/cost census of 2026-09-04..09-08 sessions (1,044 calls, ~$170), ' +
      'what was fixed from it, and the probe results that decided each promotion'
    const rows = buildMemoryDirRows(
      [header({ filename: 'a.md', description: long })],
      { indexPath: INDEX_PATH, indexExists: false },
    )

    expect(rows[0]!.description!.length).toBeLessThanOrEqual(60)
    expect(rows[0]!.description!.endsWith('…')).toBe(true)
    expect(rows[0]!.description!.startsWith('Token/cost census')).toBe(true)
  })

  test('a multi-line description is flattened before clipping', () => {
    const rows = buildMemoryDirRows(
      [header({ filename: 'a.md', description: 'first\n  second   third' })],
      { indexPath: INDEX_PATH, indexExists: false },
    )

    expect(rows[0]!.description).toBe('first second third')
  })

  test('the label drops the .md extension and carries an age', () => {
    const rows = buildMemoryDirRows(
      [header({ filename: 'cache-ttl.md', mtimeMs: Date.now() - 4 * DAY })],
      { indexPath: INDEX_PATH, indexExists: false },
    )

    expect(rows[0]!.label).toContain('cache-ttl')
    expect(rows[0]!.label).not.toContain('.md')
    expect(rows[0]!.label).toContain('4d ago')
  })
})

describe('browse row values', () => {
  test('round trips the title and the team scope', () => {
    const target = {
      dir: '/repo/.claudin/memory/team/',
      title: 'Team memory',
      scope: 'team' as const,
    }

    expect(parseBrowseValue(encodeBrowseValue(target))).toEqual(target)
  })

  test('every scope round trips as itself', () => {
    for (const scope of MEMORY_SCOPES) {
      const target = { dir: `/x/${scope}/`, title: MEMORY_SCOPE_SPECS[scope].title, scope }
      expect(parseBrowseValue(encodeBrowseValue(target))).toEqual(target)
    }
  })

  test('a dir with no scope (an agent memory) round trips without one', () => {
    const target = { dir: PRIVATE_DIR, title: 'code-reviewer agent memory' }

    const parsed = parseBrowseValue(encodeBrowseValue(target))
    expect(parsed).toEqual(target)
    expect(parsed && 'scope' in parsed).toBe(false)
  })

  test('a path holding the field separator keeps its tail', () => {
    const dir = `/repo/od\u001fd/memory`
    const parsed = parseBrowseValue(
      encodeBrowseValue({ dir, title: 'Odd', scope: 'private' }),
    )

    expect(parsed?.dir).toBe(dir)
    expect(parsed?.title).toBe('Odd')
  })

  test('every non-browse value parses as null', () => {
    expect(parseBrowseValue(TIDY_VALUE)).toBeNull()
    expect(parseBrowseValue('/repo/.claudin/memory/a-memory.md')).toBeNull()
    // A truncated sentinel is not a target either.
    expect(parseBrowseValue('__browse_dir__1')).toBeNull()
    expect(parseBrowseValue('__browse_dir__1\u001fTeam memory')).toBeNull()
  })
})

describe('removeIndexPointer', () => {
  const INDEX = [
    '# Team Memory',
    '',
    '> Durable gotchas live in `.claudin/rules/`.',
    '',
    '## Conventions',
    '- [Doomed idea](doomed-idea.md) — why it was rejected',
    '- [Adding a preset](../../skills/add-provider-preset/SKILL.md) — the recipe',
    '',
    '## Repo health',
    '- [Typecheck backlog](typecheck-backlog-shape.md) — the ratchet',
  ].join('\n')

  test('removes only the pointer whose link target matches', () => {
    const result = removeIndexPointer(INDEX, 'doomed-idea.md')

    expect(result).not.toContain('doomed-idea.md')
    expect(result).toContain('## Conventions')
    expect(result).toContain('../../skills/add-provider-preset/SKILL.md')
    expect(result).toContain('typecheck-backlog-shape.md')
    expect(result).toContain('# Team Memory')
    expect(result).toContain('> Durable gotchas live in `.claudin/rules/`.')
  })

  test('leaves a section heading behind rather than guessing it is dead', () => {
    const result = removeIndexPointer(INDEX, 'typecheck-backlog-shape.md')

    expect(result).toContain('## Repo health')
    expect(result).not.toContain('typecheck-backlog-shape.md')
  })

  test('a relative-path link is not matched by its basename', () => {
    // Deleting a memory named SKILL.md must not take out a pointer aimed at a
    // different directory's SKILL.md.
    expect(removeIndexPointer(INDEX, 'SKILL.md')).toBe(INDEX)
  })

  test('returns the input unchanged when nothing points at the file', () => {
    expect(removeIndexPointer(INDEX, 'never-indexed.md')).toBe(INDEX)
  })

  test('removes every pointer when the file is listed twice', () => {
    const doubled = [
      '- [Once](dup.md) — first',
      '- [Twice](dup.md) — second',
      '- [Other](other.md) — kept',
    ].join('\n')

    expect(removeIndexPointer(doubled, 'dup.md')).toBe(
      '- [Other](other.md) — kept',
    )
  })
})

describe('countMemoryFiles', () => {
  const root = mkdtempSync(join(tmpdir(), 'count-memory-files-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(join(root, 'MEMORY.md'), '- index\n')
  writeFileSync(join(root, 'a.md'), 'a\n')
  writeFileSync(join(root, 'notes.txt'), 'not a memory\n')
  mkdirSync(join(root, 'team', 'bugs'), { recursive: true })
  writeFileSync(join(root, 'team', 'MEMORY.md'), '- team index\n')
  writeFileSync(join(root, 'team', 'b.md'), 'b\n')
  writeFileSync(join(root, 'team', 'bugs', 'c.md'), 'c\n')
  mkdirSync(join(root, 'team', 'providers', 'decisions'), { recursive: true })
  writeFileSync(join(root, 'team', 'providers', 'd.md'), 'd\n')
  writeFileSync(join(root, 'team', 'providers', 'decisions', 'e.md'), 'e\n')

  test('counts top-level .md files only by default, minus the index', async () => {
    // The private dir's count must exclude team/ — that is the whole reason
    // the default is non-recursive.
    expect(await countMemoryFiles(root)).toBe(1)
  })

  test('recursive counts the category subdirectories and the subjects, still minus indexes', async () => {
    expect(await countMemoryFiles(join(root, 'team'), { recursive: true })).toBe(4)
  })

  test('a missing directory counts as empty', async () => {
    expect(await countMemoryFiles(join(root, 'nope'), { recursive: true })).toBe(0)
  })
})

describe('the upgrade pointer on the private row', () => {
  test('counts the top-level memories only the global dir should hold', () => {
    expect(
      countGlobalOnlyMemories([
        header({ filename: 'profile.md', type: 'user' }),
        header({ filename: 'role.md', type: 'user' }),
        header({ filename: 'tests.md', type: 'feedback' }),
        header({ filename: 'roadmap.md', type: 'project' }),
        header({ filename: 'legacy.md', type: undefined }),
      ]),
    ).toBe(2)
  })

  test('skips the team dir the private scan walks into', () => {
    expect(
      countGlobalOnlyMemories([header({ filename: join('team', 'someone.md'), type: 'user' })]),
    ).toBe(0)
  })

  test('the row says how many are about you and which command moves them', () => {
    expect(memoryDirRowLabel('Private memory', 12, 3)).toBe(
      'Private memory · 12 · 3 about you — /memory sort moves them to global',
    )
    expect(memoryDirRowLabel('Private memory', 1, 1)).toBe(
      'Private memory · 1 · 1 about you — /memory sort moves it to global',
    )
  })

  test('without any, the row is the title and its count, as before', () => {
    expect(memoryDirRowLabel('Private memory', 12, 0)).toBe('Private memory · 12')
    expect(memoryDirRowLabel('Team memory', 4)).toBe('Team memory · 4')
    expect(memoryDirRowLabel('Global memory', undefined)).toBe('Global memory')
  })
})
