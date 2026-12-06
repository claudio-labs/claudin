import { afterEach, describe, expect, test } from 'bun:test'
import type { AuditedFile } from 'src/memory/memdir/memoryAudit.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import {
  contradictsOf,
  findHygieneFindings,
  INDEX_PRESSURE,
  indexPressure,
  visibleMemories,
  isMemoryHygieneEnabled,
  memoryTokens,
  NEAR_DUPLICATE_MIN,
  nearDuplicateScore,
  OVERSIZE_BYTES,
  parseContradicts,
  similarMemories,
} from 'src/memory/memdir/memoryHygiene.js'

const GLOBAL = '/home/u/.claudin/memory/'
const PRIVATE = '/repo/.claudin/memory/'
const TEAM = '/repo/.claudin/memory/team/'
const dirs = testMemoryDirs({ global: GLOBAL, private: PRIVATE, team: TEAM })

const memory = (lines: string[], body = 'Body.'): string => `---\n${lines.join('\n')}\n---\n\n${body}\n`

function file(scope: AuditedFile['scope'], path: string, content: string): AuditedFile {
  return { scope, path, content }
}

describe('memoryTokens and nearDuplicateScore', () => {
  test('names, descriptions and file stems compare without accents, plurals or stopwords', () => {
    const tokens = memoryTokens('/x/runtime-deps-review.md', 'runtimeDepsReview', 'New runtime dependencies need a review in #deps')
    expect([...tokens].sort()).toEqual(['dependency', 'deps', 'need', 'new', 'review', 'runtime'])
    expect([...memoryTokens('/x/a.md', null, 'Respostas em português')]).toEqual(['resposta', 'portugue'])
  })

  test('one fact restated scores past the threshold; two facts on one subject do not', () => {
    const a = memoryTokens('/t/notes-sc-14.md', 'notes-sc-14', 'adding a runtime dependency needs a review in the #deps channel first')
    const b = memoryTokens('/t/runtime-deps-review.md', 'runtime-deps-review', 'new runtime dependencies need a review in #deps before landing')
    expect(nearDuplicateScore(a, b)).toBeGreaterThanOrEqual(NEAR_DUPLICATE_MIN)
    const c = memoryTokens('/t/deps-lockfile.md', 'deps-lockfile', 'the lockfile is committed and bun install --frozen-lockfile runs in CI')
    expect(nearDuplicateScore(a, c)).toBeLessThan(NEAR_DUPLICATE_MIN)
  })

  test('an empty side scores 0, and a terse memory inside a fuller one still scores', () => {
    expect(nearDuplicateScore(new Set(), new Set(['a']))).toBe(0)
    const terse = new Set(['answer', 'portuguese'])
    const full = new Set(['user', 'brazilian', 'answer', 'portuguese', 'every', 'project', 'language'])
    expect(nearDuplicateScore(terse, full)).toBe(0.8)
  })

  test('similarMemories ranks the hits, best first, and drops the rest', () => {
    const hits = similarMemories(new Set(['a', 'b', 'c']), [
      { id: 'half', tokens: new Set(['a', 'x', 'y', 'z']) },
      { id: 'same', tokens: new Set(['a', 'b', 'c']) },
      { id: 'most', tokens: new Set(['a', 'b', 'q']) },
    ])
    expect(hits.map(h => h.memory.id)).toEqual(['same', 'most'])
  })
})

describe('findHygieneFindings', () => {
  test('a near-duplicate pair is reported once, across scopes, with its score', () => {
    const found = findHygieneFindings(
      [
        file('global', `${GLOBAL}user-language.md`, memory(['name: user-language', 'description: the user wants every answer in Portuguese', 'type: user'])),
        file('private', `${PRIVATE}answers-in-portuguese.md`, memory(['name: answers-in-portuguese', 'description: every answer in Portuguese', 'type: feedback'])),
        file('team', `${TEAM}deps-lockfile.md`, memory(['name: deps-lockfile', 'description: the lockfile is committed', 'type: project'])),
      ],
      dirs,
    )
    const pairs = found.filter(f => f.kind === 'near-duplicate')
    expect(pairs).toHaveLength(1)
    expect(pairs[0]).toMatchObject({
      scope: 'global',
      path: `${GLOBAL}user-language.md`,
      other: { scope: 'private', path: `${PRIVATE}answers-in-portuguese.md` },
    })
  })

  test('a user memory outside the global dir is misplaced while the global dir is on, not when it is off', () => {
    const files = [file('private', `${PRIVATE}user-role.md`, memory(['name: user-role', 'description: the user is a data scientist', 'type: user']))]
    expect(findHygieneFindings(files, dirs)).toEqual([{ kind: 'misplaced', scope: 'private', path: `${PRIVATE}user-role.md`, reason: 'user-type' }])
    expect(findHygieneFindings(files, testMemoryDirs({ private: PRIVATE, team: TEAM }))).toEqual([])
  })

  test('a private feedback citing nothing of this project may hold in any repository; each tie keeps it here', () => {
    const code = { repoRoot: '/repo', topDirs: new Set(['src']), exists: () => true }
    const feedback = (name: string, body = 'Cover a file with tests before changing it.', extra: string[] = []) =>
      file('private', `${PRIVATE}${name}.md`, memory([`name: ${name}`, `description: ${name}`, 'type: feedback', ...extra], body))
    const files = [
      feedback('free'),
      feedback('links-global', 'See [[user-language]].'),
      feedback('cites-code', 'Never edit `src/memory/memdir/memdir.ts` by hand.'),
      feedback('scoped', 'x', ['paths:', '  - "src/**"']),
      feedback('links-private', 'See [[free]].'),
      feedback('team-linked'),
      feedback('retired', 'x', ['obsolete: superseded']),
      file('private', `${PRIVATE}project-x.md`, memory(['name: project-x', 'description: d', 'type: project'], 'x')),
      file('team', `${TEAM}census.md`, memory(['name: census', 'description: d', 'type: project'], 'Gate on [[team-linked]].')),
      file('global', `${GLOBAL}user-language.md`, memory(['name: user-language', 'description: d', 'type: user'], 'x')),
    ]
    const crossProject = (found: ReturnType<typeof findHygieneFindings>) =>
      found.filter(f => f.kind === 'misplaced' && f.reason === 'cross-project').map(f => f.path)
    expect(crossProject(findHygieneFindings(files, dirs, code))).toEqual([`${PRIVATE}free.md`, `${PRIVATE}links-global.md`])
    // No repository to look in, or no global dir: nothing is judged
    expect(crossProject(findHygieneFindings(files, dirs))).toEqual([])
    expect(crossProject(findHygieneFindings(files, testMemoryDirs({ private: PRIVATE, team: TEAM }), code))).toEqual([])
  })

  test('contradicts: is an open contradiction naming its targets, as a list or one name', () => {
    const found = findHygieneFindings(
      [
        file('team', `${TEAM}timeout-b.md`, memory(['name: timeout-b', 'description: b', 'type: project', 'contradicts:', '  - timeout-a', '  - timeout-c'])),
        file('team', `${TEAM}timeout-c.md`, memory(['name: timeout-c', 'description: c', 'type: project', 'contradicts: timeout-a'])),
      ],
      dirs,
    )
    expect(found.filter(f => f.kind === 'open-contradiction').map(f => ('targets' in f ? f.targets : []))).toEqual([['timeout-a', 'timeout-c'], ['timeout-a']])
  })

  test('an index over its cap is reported with what loads without its hook; one within it is not', () => {
    const line = (n: number) => `- [Note ${n}](note-${n}.md) — ${'a hook that carries far too much of the memory into the index '.repeat(3)}`
    const over = Array.from({ length: 150 }, (_, i) => line(i)).join('\n')
    const found = findHygieneFindings([file('team', `${TEAM}MEMORY.md`, over), file('private', `${PRIVATE}MEMORY.md`, line(1))], dirs)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ kind: 'index-over-cap', path: `${TEAM}MEMORY.md`, lines: 150 })
    expect((found[0] as { shortened: number }).shortened).toBeGreaterThan(0)
  })

  test('an index is measured as it loads: a small preface with many unlinked memories is over its cap', () => {
    const many = Array.from({ length: 210 }, (_, i) =>
      file('private', `${PRIVATE}note-${String(i).padStart(3, '0')}.md`, memory([`name: note-${i}`, `description: note ${i} ${'detail '.repeat(15)}`, 'type: project'])),
    )
    const found = findHygieneFindings([file('private', `${PRIVATE}MEMORY.md`, '# Private'), ...many], dirs).filter(f => f.kind === 'index-over-cap')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ scope: 'private', path: `${PRIVATE}MEMORY.md` })
    expect((found[0] as { lines: number }).lines).toBeGreaterThan(200)
    // A directory with no MEMORY.md still has an index to measure
    const bare = findHygieneFindings(many, dirs).filter(f => f.kind === 'index-over-cap')
    expect(bare.map(f => f.path)).toEqual([`${PRIVATE}MEMORY.md`])
  })

  test('an index at INDEX_PRESSURE of a cap is reported near it, before anything is cut', () => {
    const line = (n: number) => `- [Note ${n}](note-${n}.md) — hook`
    expect(indexPressure(Array.from({ length: 179 }, (_, i) => line(i)).join('\n'))).toBeNull()
    expect(indexPressure(Array.from({ length: 200 * INDEX_PRESSURE }, (_, i) => line(i)).join('\n'))).toMatchObject({ near: true, lines: 180, shortened: 0 })
    expect(indexPressure(`- x — ${'y'.repeat(22_600)}`)).toMatchObject({ near: true, lines: 1 })
    expect(indexPressure(Array.from({ length: 201 }, (_, i) => line(i)).join('\n'))).toMatchObject({ near: false, lines: 201 })
    const found = findHygieneFindings([file('team', `${TEAM}MEMORY.md`, Array.from({ length: 185 }, (_, i) => line(i)).join('\n'))], dirs)
    expect(found).toEqual([{ kind: 'index-over-cap', scope: 'team', path: `${TEAM}MEMORY.md`, bytes: expect.any(Number), lines: 185, shortened: 0, near: true }])
  })

  test('a team or private memory citing code the repository no longer has is code drift; a global one is never checked', () => {
    const code = { repoRoot: '/repo', topDirs: new Set(['src']), exists: (abs: string) => abs === '/repo/src/kept.ts' }
    const cites = (name: string) => memory([`name: ${name}`, `description: ${name}`, 'type: project'], 'Lives in `src/gone.ts:3`, beside `src/kept.ts` and `application/json`.')
    const found = findHygieneFindings(
      [
        file('team', `${TEAM}a.md`, cites('a')),
        file('private', `${PRIVATE}b.md`, cites('b')),
        file('global', `${GLOBAL}c.md`, cites('c')),
        file('team', `${TEAM}MEMORY.md`, '- [A](a.md) — `src/gone.ts`'),
      ],
      dirs,
      code,
    ).filter(f => f.kind === 'code-drift')
    expect(found).toEqual([
      { kind: 'code-drift', scope: 'team', path: `${TEAM}a.md`, missing: ['src/gone.ts'] },
      { kind: 'code-drift', scope: 'private', path: `${PRIVATE}b.md`, missing: ['src/gone.ts'] },
    ])
    // Without a repository to look in, nothing is judged
    expect(findHygieneFindings([file('team', `${TEAM}a.md`, cites('a'))], dirs).some(f => f.kind === 'code-drift')).toBe(false)
  })

  test('a memory marked obsolete is a finding in every scope, with its reason', () => {
    const marked = (name: string) => memory([`name: ${name}`, `description: ${name}`, 'type: project', 'obsolete: superseded'])
    const found = findHygieneFindings([file('global', `${GLOBAL}g.md`, marked('g')), file('team', `${TEAM}t.md`, marked('t'))], dirs).filter(
      f => f.kind === 'obsolete',
    )
    expect(found).toEqual([
      { kind: 'obsolete', scope: 'global', path: `${GLOBAL}g.md`, reason: 'superseded' },
      { kind: 'obsolete', scope: 'team', path: `${TEAM}t.md`, reason: 'superseded' },
    ])
  })

  test('a memory past OVERSIZE_BYTES is oversize; an index is never one', () => {
    const big = memory(['name: big', 'description: a profile', 'type: feedback'], 'x'.repeat(OVERSIZE_BYTES))
    const found = findHygieneFindings([file('private', `${PRIVATE}big.md`, big)], dirs)
    expect(found.map(f => f.kind)).toEqual(['oversize'])
  })
})

describe('visibleMemories', () => {
  test('every memory but the indexes, with the words its note compares', () => {
    const files = [
      file('private', `${PRIVATE}MEMORY.md`, '- [Lang](lang.md) — PT-BR'),
      file('private', `${PRIVATE}lang.md`, memory(['name: lang', 'description: answers in Portuguese', 'type: user'])),
    ]
    const [only, ...rest] = visibleMemories(files)
    expect(rest).toEqual([])
    expect(only).toMatchObject({ scope: 'private', path: `${PRIVATE}lang.md`, name: 'lang' })
    expect(only!.tokens.has('portuguese')).toBe(true)
  })
})

describe('isMemoryHygieneEnabled', () => {
  test('parseContradicts reads one name or a list, and refuses what names nothing', () => {
    expect(parseContradicts(undefined)).toEqual([])
    expect(parseContradicts(' timeout-a ')).toEqual(['timeout-a'])
    expect(parseContradicts(['a', ' b'])).toEqual(['a', 'b'])
    expect(parseContradicts('')).toBeNull()
    expect(parseContradicts([])).toBeNull()
    expect(parseContradicts(['a', 3])).toBeNull()
    expect(parseContradicts({ a: 1 })).toBeNull()
    expect(contradictsOf(memory(['name: b', 'description: b', 'type: project', 'contradicts:', '  - a']))).toEqual(['a'])
    expect(contradictsOf(memory(['name: b', 'description: b', 'type: project', 'contradicts: []']))).toEqual([])
  })

  const saved = process.env.CLAUDIN_MEMORY_HYGIENE
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDIN_MEMORY_HYGIENE
    else process.env.CLAUDIN_MEMORY_HYGIENE = saved
  })

  test('is on by default, off under CLAUDIN_MEMORY_HYGIENE=0', () => {
    delete process.env.CLAUDIN_MEMORY_HYGIENE
    expect(isMemoryHygieneEnabled()).toBe(true)
    process.env.CLAUDIN_MEMORY_HYGIENE = '0'
    expect(isMemoryHygieneEnabled()).toBe(false)
  })
})
