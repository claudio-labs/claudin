import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  clipDescription,
  INDEX_DESCRIPTION_CHARS,
  indexClip,
  indexedMemoriesOnDisk,
  prefaceLinks,
  renderIndex,
} from 'src/memory/memdir/derivedIndex.js'
import { fitEntrypointContent } from 'src/memory/memdir/entrypointFit.js'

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

  test('150 by default and on a value that is not a positive integer; the value otherwise', () => {
    delete process.env.CLAUDIN_MEMORY_INDEX_CLIP
    expect(indexClip()).toBe(INDEX_DESCRIPTION_CHARS)
    for (const bad of ['0', '-3', 'abc', '1.5']) {
      process.env.CLAUDIN_MEMORY_INDEX_CLIP = bad
      expect(indexClip()).toBe(INDEX_DESCRIPTION_CHARS)
    }
    process.env.CLAUDIN_MEMORY_INDEX_CLIP = '100'
    expect(indexClip()).toBe(100)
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
    ])
  })

  test('a directory that does not exist lists nothing', () => {
    expect(indexedMemoriesOnDisk(join(root, 'missing'), 'global', '')).toEqual([])
  })
})
