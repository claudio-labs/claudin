import { describe, expect, test } from 'bun:test'
import type { AuditedFile } from 'src/memory/memdir/memoryAudit.js'
import { findLinkFindings } from 'src/memory/memdir/memoryLinks.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'

const DIRS = testMemoryDirs({ global: '/g', private: '/r/m', team: '/r/m/team' })

const memory = (name: string, body = '', extra: string[] = []): string =>
  ['---', `name: ${name}`, 'description: d', 'type: project', ...extra, '---', '', body].join('\n')

const files = (scope: AuditedFile['scope'], entries: Record<string, string>): AuditedFile[] =>
  Object.entries(entries).map(([path, content]) => ({ scope, path, content }))

describe('findLinkFindings — broken links', () => {
  test('a [[link]] matches a frontmatter name as well as a file stem', () => {
    // The private memory is named `shared-rule` in a file of another stem: a team link to that name is still broken
    const all = [
      ...files('private', { '/r/m/MEMORY.md': '', '/r/m/feedback-rule.md': memory('shared-rule') }),
      ...files('team', { '/r/m/team/MEMORY.md': '', '/r/m/team/t.md': memory('t', 'Gate on [[shared-rule]].') }),
    ]
    expect(findLinkFindings(all, DIRS)).toEqual([{ kind: 'broken-link', scope: 'team', path: '/r/m/team/t.md', target: '[[shared-rule]]' }])
  })

  test('an index link keeps its anchor off the target: a missing file with an anchor is still broken', () => {
    const all = files('team', {
      '/r/m/team/MEMORY.md': '- [Here](here.md#why) — h\n- [Gone](gone.md#why) — g\n',
      '/r/m/team/here.md': memory('here'),
    })
    expect(findLinkFindings(all, DIRS)).toEqual([{ kind: 'broken-link', scope: 'team', path: '/r/m/team/MEMORY.md', target: 'gone.md#why' }])
  })

  test('a team memory linking a private name is broken; the same link from a private memory resolves', () => {
    const all = [
      ...files('private', { '/r/m/MEMORY.md': '- [P](p.md) — p\n', '/r/m/p.md': memory('p', 'See [[t-note]] and [[mine]].'), '/r/m/mine.md': memory('mine') }),
      ...files('team', { '/r/m/team/MEMORY.md': '- [T](t-note.md) — t\n', '/r/m/team/t-note.md': memory('t-note', 'From [[mine]].') }),
    ]
    const findings = findLinkFindings(all, DIRS).filter(f => f.kind === 'broken-link')
    expect(findings).toEqual([{ kind: 'broken-link', scope: 'team', path: '/r/m/team/t-note.md', target: '[[mine]]' }])
  })

  test('a global memory only sees global ones', () => {
    const all = [
      ...files('global', { '/g/MEMORY.md': '- [G](g.md) — g\n', '/g/g.md': memory('g', 'Like [[p]].') }),
      ...files('private', { '/r/m/MEMORY.md': '- [P](p.md) — p\n', '/r/m/p.md': memory('p') }),
    ]
    expect(findLinkFindings(all, DIRS)).toEqual([{ kind: 'broken-link', scope: 'global', path: '/g/g.md', target: '[[p]]' }])
  })

  test('a [[link]] matches a file stem or a frontmatter name, and reaches the memory either way', () => {
    const all = files('team', {
      '/r/m/team/MEMORY.md': '- [A](a.md) — a\n',
      '/r/m/team/a.md': memory('a', 'By stem [[stem-only]], by name [[Pretty Name]].'),
      '/r/m/team/bugs/stem-only.md': memory('another-name'),
      '/r/m/team/bugs/by-name.md': memory('Pretty Name'),
    })
    expect(findLinkFindings(all, DIRS)).toEqual([])
  })

  test('a [[link]] to a memory not written yet is a forward link, not a finding', () => {
    const all = files('team', { '/r/m/team/MEMORY.md': '- [A](a.md) — a\n', '/r/m/team/a.md': memory('a', 'Later: [[worth-writing]].') })
    expect(findLinkFindings(all, DIRS)).toEqual([])
  })

  test('a markdown link to a missing memory is broken; anchors, URLs and targets outside the directory are not checked', () => {
    const all = [
      ...files('team', {
        '/r/m/team/MEMORY.md': [
          '- [A](a.md#why) — a',
          '- [Gone](decisions/gone.md) — g',
          '- [Skill](../../skills/x/SKILL.md) — s',
          '- [Site](https://example.test/page.md) — u',
        ].join('\n'),
        '/r/m/team/a.md': memory('a'),
      }),
      ...files('private', { '/r/m/MEMORY.md': '- [T](team/a.md) — reached through team\n' }),
    ]
    expect(findLinkFindings(all, DIRS)).toEqual([
      { kind: 'broken-link', scope: 'team', path: '/r/m/team/MEMORY.md', target: 'decisions/gone.md' },
    ])
  })

  test('text in code spans and fences is not a link', () => {
    const all = files('team', {
      '/r/m/team/MEMORY.md': '- [A](a.md) — a\n',
      '/r/m/team/a.md': memory('a', 'Write `[[name]]` or `- [Title](file.md)`.\n\n```\n[[other]]\n```\n'),
    })
    expect(findLinkFindings(all, DIRS)).toEqual([])
  })

  test('one finding per file and target, however often or however spaced it is written', () => {
    const all = [
      ...files('private', { '/r/m/MEMORY.md': '- [M](mine.md) — m\n', '/r/m/mine.md': memory('mine') }),
      ...files('team', {
        '/r/m/team/MEMORY.md': '- [A](a.md) — a\n- [B](b.md) — b\n',
        '/r/m/team/a.md': memory('a', '[[mine]] and again [[mine]]'),
        '/r/m/team/b.md': memory('b', '[[ mine ]]'),
      }),
    ]
    expect(findLinkFindings(all, DIRS).map(f => f.path)).toEqual(['/r/m/team/a.md', '/r/m/team/b.md'])
  })
})

// No `unindexed` finding: every memory is listed by its index (derivedIndex.ts).
describe('findLinkFindings — a memory nothing links to', () => {
  test('is no finding: its index lists it from its description', () => {
    const all = [
      ...files('team', { '/r/m/team/MEMORY.md': '', '/r/m/team/lost.md': memory('lost') }),
      ...files('private', { '/r/m/a.md': memory('a') }),
    ]
    expect(findLinkFindings(all, DIRS)).toEqual([])
  })
})

describe('findLinkFindings — duplicate names', () => {
  test('two memories of one directory sharing a name are each a finding; across directories they are not', () => {
    const all = [
      ...files('team', {
        '/r/m/team/MEMORY.md': '- [A](a.md) — a\n- [B](bugs/b.md) — b\n',
        '/r/m/team/a.md': memory('same'),
        '/r/m/team/bugs/b.md': memory('same'),
      }),
      ...files('private', { '/r/m/MEMORY.md': '- [C](c.md) — c\n', '/r/m/c.md': memory('same') }),
    ]
    expect(findLinkFindings(all, DIRS)).toEqual([
      { kind: 'duplicate-name', scope: 'team', path: '/r/m/team/a.md', name: 'same' },
      { kind: 'duplicate-name', scope: 'team', path: '/r/m/team/bugs/b.md', name: 'same' },
    ])
  })
})

describe('findLinkFindings — team subjects', () => {
  test("a link to a subject's derived MEMORY.md reaches the subject; the team index declares an empty one, a memory linking it is broken", () => {
    const all = files('team', {
      '/r/m/team/MEMORY.md': '- [Providers](providers/MEMORY.md) — wires\n- [Benches](benches/MEMORY.md) — not filled yet\n',
      '/r/m/team/providers/kimi.md': memory('kimi'),
      '/r/m/team/providers/decisions/wire.md': memory('wire'),
      '/r/m/team/note.md': memory('note', 'See [Benches](benches/MEMORY.md) and [Providers](providers/MEMORY.md).'),
    })
    expect(findLinkFindings(all, DIRS).filter(f => f.kind === 'broken-link')).toEqual([
      { kind: 'broken-link', scope: 'team', path: '/r/m/team/note.md', target: 'benches/MEMORY.md' },
    ])
  })
})
