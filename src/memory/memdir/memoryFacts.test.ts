import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { codePaths, droppedFacts, memoryFacts, missingCodePaths, topLevelDirs } from 'src/memory/memdir/memoryFacts.js'

const repo = mkdtempSync(join(tmpdir(), 'memory-facts-'))
afterAll(() => rmSync(repo, { recursive: true, force: true }))
mkdirSync(join(repo, 'src', 'memory'), { recursive: true })
mkdirSync(join(repo, '.claudin'), { recursive: true })
mkdirSync(join(repo, '.git'), { recursive: true })
writeFileSync(join(repo, 'src', 'memory', 'kept.ts'), '')

describe('memoryFacts', () => {
  test('reads the spans, references, dates, measures and links, each once', () => {
    const facts = memoryFacts(
      'Shipped in #384 on 2026-12-02 (`src/a.ts`, `src/a.ts:12`), cost −33% and $0.49, see [[gate]] and [[gate]]. Not a ref: a&#39; or x#12 or path/#99.',
    )
    expect(facts.spans).toEqual(['src/a.ts', 'src/a.ts:12'])
    expect(facts.refs).toEqual(['#384'])
    expect(facts.dates).toEqual(['2026-12-02'])
    expect(facts.measures).toEqual(['−33%', '$0.49'])
    expect(facts.links).toEqual(['gate'])
  })
})

describe('codePaths', () => {
  const top = new Set(['src', 'scripts', '.claudin'])

  test('a span under a top-level directory is code, its line suffix dropped', () => {
    expect(codePaths(['src/a.ts:12-30', 'scripts/b.ts', '.claudin/rules/x.md', 'src/memory/'], top)).toEqual([
      'src/a.ts',
      'scripts/b.ts',
      '.claudin/rules/x.md',
      'src/memory/',
    ])
  })

  test('a MIME type, an owner/repo, a glob, a bare name or a sentence is not', () => {
    expect(codePaths(['application/json', 'owner/repo', 'src/**', 'src', 'src/a b.ts', '/abs/src/a.ts', 'npm run build'], top)).toEqual([])
  })
})

describe('the repository', () => {
  test('its top-level directories, .git aside; none for one that does not exist', () => {
    expect([...topLevelDirs(repo)].sort()).toEqual(['.claudin', 'src'])
    expect(topLevelDirs(join(repo, 'missing')).size).toBe(0)
  })

  test('the code a body cites that it no longer has', () => {
    expect(missingCodePaths('See `src/memory/kept.ts`, `src/memory/gone.ts:4` and `docs/x.md`.', repo)).toEqual(['src/memory/gone.ts'])
    expect(missingCodePaths('See `src/memory/`.', repo)).toEqual([])
  })
})

describe('droppedFacts', () => {
  const gone = '---\nname: a\ndescription: d\nexpires: 2027-01-31\n---\nShipped in #42 on 2026-12-02, cost −33%, see `src/a.ts` and [[gate]].\n'

  test('each fact of the body the kept text lacks, as written; the frontmatter is not a fact', () => {
    expect(droppedFacts(gone, 'Nothing kept.')).toEqual(['#42', '2026-12-02', '−33%', '`src/a.ts`', '[[gate]]'])
    expect(droppedFacts(gone, 'Since #42 (2026-12-02), −33%; `src/a.ts`; [[gate]].')).toEqual([])
  })

  test('a PR number is not kept by a longer one', () => {
    expect(droppedFacts('Since #42.', 'Since #4242.')).toEqual(['#42'])
    expect(droppedFacts('Since #42.', 'Since #42, and #4242.')).toEqual([])
  })
})
