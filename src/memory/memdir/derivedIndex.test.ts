import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  clipDescription,
  declaredSubjects,
  INDEX_DESCRIPTION_CHARS,
  indexClip,
  indexedMemoriesOnDisk,
  prefaceLinks,
  renderIndex,
  teamSubjects,
} from 'src/memory/memdir/derivedIndex.js'
import { fitEntrypointContent } from 'src/memory/memdir/entrypointFit.js'
import { isInTeamCategory, TEAM_CATEGORIES, teamSubjectOf } from 'src/memory/memdir/memoryTypes.js'

const root = mkdtempSync(join(tmpdir(), 'derived-index-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const memory = (name: string, description: string | null) =>
  `---\nname: ${name}\n${description === null ? '' : `description: ${description}\n`}type: project\n---\n\nBody of ${name}.\n`

describe('clipDescription', () => {
  test('a description within the cut is kept, on one line', () => {
    expect(clipDescription('  two\n  lines  ', 150)).toBe('two lines')
    expect(clipDescription('x'.repeat(150), 150)).toBe('x'.repeat(150))
  })

  test('a longer one is cut at a word boundary, an ellipsis marking the cut, within the limit', () => {
    const text = 'the gist comes first and the detail after it '.repeat(5)
    const clipped = clipDescription(text, 60)
    expect(clipped.length).toBeLessThanOrEqual(60)
    expect(clipped).toEndWith('…')
    expect(text).toStartWith(clipped.slice(0, -1))
    expect(clipped.slice(0, -1)).not.toEndWith(' ')
  })

  test('a word longer than most of the cut is cut through', () => {
    expect(clipDescription('y'.repeat(200), 50)).toBe(`${'y'.repeat(49)}…`)
  })
})

describe('prefaceLinks', () => {
  test('the targets of its links, without `./` or an anchor', () => {
    const links = prefaceLinks('- [A](a.md) — x\n- [B](./b.md#why) · [C](decisions/c.md)\n- prose')
    expect([...links].sort()).toEqual(['a.md', 'b.md', 'decisions/c.md'])
  })
})

describe('renderIndex', () => {
  const memories = [
    { rel: 'zeta.md', description: 'the last one' },
    { rel: 'alpha.md', description: 'the first one' },
    { rel: 'decisions/drop-cache.md', description: 'the disk cache is gone' },
    { rel: 'bugs/flaky-ci.md', description: null },
  ]

  test('no preface and one flat group: just the lines, sorted, the description cut', () => {
    const text = renderIndex('', [
      { rel: 'b.md', description: 'second' },
      { rel: 'a.md', description: 'x'.repeat(200) },
    ], 50)
    expect(text.split('\n')).toEqual([`- a.md — ${'x'.repeat(49)}…`, '- b.md — second'])
  })

  test('the categories get headings in their fixed order, the rest last', () => {
    expect(renderIndex('', memories, 150)).toBe(
      [
        '## Decisions',
        '- decisions/drop-cache.md — the disk cache is gone',
        '',
        '## Bugs',
        '- bugs/flaky-ci.md',
        '',
        '## Memories',
        '- alpha.md — the first one',
        '- zeta.md — the last one',
      ].join('\n'),
    )
  })

  test('a memory the preface links keeps its curated line and gets no derived one', () => {
    const preface = '# Team\n\n- [Drop the cache](decisions/drop-cache.md) — the NFS story\n- Grouped: [A](alpha.md) · [Z](zeta.md)'
    const text = renderIndex(preface, memories, 150)
    expect(text).toStartWith(`${preface}\n\n`)
    expect(text).not.toContain('- decisions/drop-cache.md')
    expect(text).not.toContain('- alpha.md')
    expect(text).toContain('## Bugs\n- bugs/flaky-ci.md')
  })

  test('with a preface even one group is titled, and a preface listing everything adds nothing', () => {
    expect(renderIndex('# Mine', [{ rel: 'a.md', description: 'one' }], 150)).toBe('# Mine\n\n## Memories\n- a.md — one')
    expect(renderIndex('- [A](a.md) — one\n', [{ rel: 'a.md', description: 'one' }], 150)).toBe('- [A](a.md) — one')
    expect(renderIndex('', [], 150)).toBe('')
  })

  test('a derived line loses its description first when the index is over its cap', () => {
    const long = Array.from({ length: 260 }, (_, i) => ({ rel: `note-${String(i).padStart(3, '0')}.md`, description: 'd'.repeat(120) }))
    const fit = fitEntrypointContent(renderIndex('', long, 150))
    expect(fit.shortenedEntryCount).toBeGreaterThan(0)
    expect(fit.content).toContain('- note-000.md — ')
    expect(fit.content).toContain('entries are shown without their hook')
  })
})

describe('indexClip (CLAUDIN_MEMORY_INDEX_CLIP)', () => {
  const saved = process.env.CLAUDIN_MEMORY_INDEX_CLIP
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDIN_MEMORY_INDEX_CLIP
    else process.env.CLAUDIN_MEMORY_INDEX_CLIP = saved
  })

  test('100 by default and on a value that is not a positive integer; the value otherwise', () => {
    delete process.env.CLAUDIN_MEMORY_INDEX_CLIP
    expect(indexClip()).toBe(INDEX_DESCRIPTION_CHARS)
    for (const bad of ['0', '-3', 'abc', '1.5']) {
      process.env.CLAUDIN_MEMORY_INDEX_CLIP = bad
      expect(indexClip()).toBe(INDEX_DESCRIPTION_CHARS)
    }
    // A value other than the default, so the env var is seen to be read
    process.env.CLAUDIN_MEMORY_INDEX_CLIP = '60'
    expect(indexClip()).toBe(60)
  })
})

describe('indexedMemoriesOnDisk', () => {
  test('a flat dir lists its own memory files, never the index or a subdirectory', () => {
    const dir = join(root, 'private')
    mkdirSync(join(dir, 'team', 'decisions'), { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), '')
    writeFileSync(join(dir, 'terse.md'), memory('terse', 'answer in two sentences'))
    writeFileSync(join(dir, 'notes.txt'), 'not a memory')
    writeFileSync(join(dir, 'team', 'decisions', 'x.md'), memory('x', 'a team decision'))
    expect(indexedMemoriesOnDisk(dir, 'private', '')).toEqual([{ rel: 'terse.md', description: 'answer in two sentences' }])
  })

  test('the team dir adds its category subdirectories, and only an unlinked memory is read', () => {
    const dir = join(root, 'team')
    mkdirSync(join(dir, 'decisions'), { recursive: true })
    mkdirSync(join(dir, 'providers'), { recursive: true })
    writeFileSync(join(dir, 'convention.md'), memory('convention', 'tests colocated'))
    writeFileSync(join(dir, 'decisions', 'drop.md'), memory('drop', 'the cache is gone'))
    writeFileSync(join(dir, 'providers', 'kimi.md'), memory('kimi', 'device flow'))
    writeFileSync(join(dir, 'no-description.md'), memory('no-description', null))
    const listed = indexedMemoriesOnDisk(dir, 'team', '- [Convention](convention.md) — curated')
    expect(listed.sort((a, b) => a.rel.localeCompare(b.rel))).toEqual([
      { rel: 'convention.md', description: null },
      { rel: 'decisions/drop.md', description: 'the cache is gone' },
      { rel: 'no-description.md', description: null },
      // A subject is listed by one line, never by its memories
      { rel: 'providers/MEMORY.md', description: '1 memory' },
    ])
  })

  test('a directory that does not exist lists nothing', () => {
    expect(indexedMemoriesOnDisk(join(root, 'missing'), 'global', '')).toEqual([])
  })
})

describe('team subjects', () => {
  const team = join(root, 'subjects', 'team')
  mkdirSync(join(team, 'providers', 'decisions'), { recursive: true })
  mkdirSync(join(team, 'empty-subject'), { recursive: true })
  mkdirSync(join(team, 'decisions'), { recursive: true })
  writeFileSync(join(team, 'providers', 'decisions', 'native-wire.md'), memory('native-wire', 'gemini speaks its own wire'))
  writeFileSync(join(team, 'providers', 'kimi.md'), memory('kimi', 'device flow'))
  writeFileSync(join(team, 'decisions', 'cross.md'), memory('cross', 'spans every provider'))

  test('the team index lists a subject it does not link, with how many memories it holds', () => {
    const listed = indexedMemoriesOnDisk(team, 'team', '')
    expect(listed).toContainEqual({ rel: 'providers/MEMORY.md', description: '2 memories' })
    // A subject holding nothing has no line, and a subject's memories are not the root's
    expect(listed.some(m => m.rel.startsWith('empty-subject'))).toBe(false)
    expect(listed.some(m => m.rel === 'providers/kimi.md')).toBe(false)
    expect(renderIndex('', listed, 150)).toStartWith('## Subjects\n- providers/MEMORY.md — 2 memories\n\n## Decisions\n- decisions/cross.md')
    // Linked from the preface, it keeps its curated line
    expect(renderIndex('## Subjects\n- [Providers](providers/MEMORY.md) — wires', listed, 150)).not.toContain('2 memories')
  })

  test('teamSubjects and declaredSubjects', () => {
    expect(teamSubjects(team)).toEqual([{ name: 'providers', count: 2 }])
    expect(declaredSubjects('- [P](providers/MEMORY.md) — x\n- [D](decisions/MEMORY.md)\n- [N](notes.md)\n- [Deep](a/b/MEMORY.md)')).toEqual(['providers'])
  })
})

describe('the state an index shows', () => {
  test('a contradiction always, a passed expires: only in an index read on demand', () => {
    const dir = join(root, 'marks')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'old.md'), '---\nname: old\ndescription: a snapshot\ntype: project\nexpires: 2020-01-01\ncontradicts: new-one, other\n---\nbody\n')
    expect(indexedMemoriesOnDisk(dir, 'private', '')).toEqual([{ rel: 'old.md', description: 'a snapshot', marks: ['contradicts new-one, other'] }])
    const onDemand = indexedMemoriesOnDisk(dir, 'private', '', true)
    expect(onDemand[0]!.marks).toEqual(['expired 2020-01-01', 'contradicts new-one, other'])
    expect(renderIndex('', onDemand, 150)).toBe('- old.md — a snapshot [expired 2020-01-01; contradicts new-one, other]')
  })
})

describe('an obsolete memory in an index', () => {
  test('is marked first, in every index, so no one follows it unwarned', () => {
    const dir = join(root, 'obsolete')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'old.md'), '---\nname: old\ndescription: the retry policy\ntype: project\ncontradicts: new\nobsolete: replaced by backoff\n---\nbody\n')
    expect(renderIndex('', indexedMemoriesOnDisk(dir, 'private', ''), 150)).toBe('- old.md — the retry policy [obsolete: replaced by backoff; contradicts new]')
  })
})

describe('teamSubjectOf and isInTeamCategory', () => {
  const TEAM = '/r/m/team/'
  const decisions = TEAM_CATEGORIES.find(c => c.dir === 'decisions')!

  test('a subject is the first directory under the team dir that is not a category', () => {
    expect(teamSubjectOf(TEAM, '/r/m/team/providers/kimi.md')).toBe('providers')
    expect(teamSubjectOf(TEAM, '/r/m/team/providers/decisions/x.md')).toBe('providers')
    expect(teamSubjectOf(TEAM, '/r/m/team/decisions/x.md')).toBeNull()
    expect(teamSubjectOf(TEAM, '/r/m/team/root-note.md')).toBeNull()
    expect(teamSubjectOf(TEAM, '/r/m/other/x.md')).toBeNull()
  })

  test("a category sits directly in the team dir's category directory, or a subject's", () => {
    expect(isInTeamCategory(TEAM, '/r/m/team/decisions/x.md', decisions)).toBe(true)
    expect(isInTeamCategory(TEAM, '/r/m/team/providers/decisions/x.md', decisions)).toBe(true)
    expect(isInTeamCategory(TEAM, '/r/m/team/providers/deep/decisions/x.md', decisions)).toBe(false)
    expect(isInTeamCategory(TEAM, '/r/m/team/providers/x.md', decisions)).toBe(false)
  })
})
