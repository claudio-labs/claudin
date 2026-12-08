import { describe, expect, test } from 'bun:test'

import {
  contentHash,
  dedupeForeign,
  dropShadowed,
  type DedupeEntry,
  type ShadowEntry,
} from 'src/platform/foreignConfig/dedupe.js'
import type { Origin } from 'src/platform/foreignConfig/inPlace.js'

function entry(
  name: string,
  origin: Origin,
  path: string,
  identity: string | null,
  hash?: string | null,
): DedupeEntry<string> {
  return { item: name, origin, path, identity, hash }
}

function names(result: { kept: { item: string }[] }): string[] {
  return result.kept.map(e => e.item)
}

describe('contentHash', () => {
  test('is the same for the same bytes and differs otherwise', () => {
    expect(contentHash('a')).toBe(contentHash('a'))
    expect(contentHash('a')).not.toBe(contentHash('b'))
  })
})

describe('dedupeForeign — links', () => {
  test('a foreign link to one of ours loads ours, once', () => {
    const result = dedupeForeign([
      entry('ours', undefined, '/p/.claudin/skills/x', '/p/.claudin/skills/x'),
      entry('link', 'claude', '/p/.claude/skills/x', '/p/.claudin/skills/x'),
    ])
    expect(names(result)).toEqual(['ours'])
    expect(result.dropped).toEqual([
      { entry: expect.objectContaining({ item: 'link' }), reason: 'link', keptPath: '/p/.claudin/skills/x' },
    ])
  })

  test('our link to a foreign original loads the original', () => {
    const result = dedupeForeign([
      entry('first', undefined, '/p/.claudin/skills/a', '/p/.claudin/skills/a'),
      entry('ourLink', undefined, '/p/.claudin/skills/x', '/p/.claude/skills/x'),
      entry('original', 'claude', '/p/.claude/skills/x', '/p/.claude/skills/x'),
    ])
    expect(names(result)).toEqual(['first', 'original'])
    expect(result.dropped.map(d => [d.entry.item, d.reason])).toEqual([['ourLink', 'link']])
  })

  test('two links to a file outside the project keep the first', () => {
    const result = dedupeForeign([
      entry('a', undefined, '/p/.claudin/rules/r.md', '/shared/r.md'),
      entry('b', 'claude', '/p/.claude/rules/r.md', '/shared/r.md'),
    ])
    expect(names(result)).toEqual(['a'])
  })

  test('two entries of the same origin are left to the loader', () => {
    const result = dedupeForeign([
      entry('link', undefined, '/p/.claudin/skills/a', '/p/.claudin/skills/b'),
      entry('original', undefined, '/p/.claudin/skills/b', '/p/.claudin/skills/b'),
    ])
    expect(names(result)).toEqual(['link', 'original'])
  })

  test('in a mixed group, entries of the winner\u2019s origin all stay', () => {
    const result = dedupeForeign([
      entry('original', undefined, '/p/.claudin/skills/x', '/p/.claudin/skills/x'),
      entry('ourLink', undefined, '/p/.claudin/skills/y', '/p/.claudin/skills/x'),
      entry('theirLink', 'claude', '/p/.claude/skills/x', '/p/.claudin/skills/x'),
    ])
    expect(names(result)).toEqual(['original', 'ourLink'])
  })

  test('an entry with no identity is kept as it is', () => {
    expect(names(dedupeForeign([entry('a', 'claude', '/gone', null)]))).toEqual(['a'])
  })
})

describe('dedupeForeign — copies', () => {
  test('a foreign copy of ours is dropped, wherever it sits', () => {
    const result = dedupeForeign([
      entry('copy', 'opencode', '/p/pkg/.opencode/skills/x', '/p/pkg/.opencode/skills/x', 'h1'),
      entry('ours', undefined, '/p/.claudin/skills/y', '/p/.claudin/skills/y', 'h1'),
    ])
    expect(names(result)).toEqual(['ours'])
    expect(result.dropped).toEqual([
      { entry: expect.objectContaining({ item: 'copy' }), reason: 'copy', keptPath: '/p/.claudin/skills/y' },
    ])
  })

  test('two identical foreign entries keep the first', () => {
    const result = dedupeForeign([
      entry('a', 'claude', '/p/.claude/skills/a', '/p/.claude/skills/a', 'h'),
      entry('b', 'opencode', '/p/.opencode/skills/b', '/p/.opencode/skills/b', 'h'),
    ])
    expect(names(result)).toEqual(['a'])
  })

  test('two identical entries of ours are both kept', () => {
    const result = dedupeForeign([
      entry('a', undefined, '/p/.claudin/rules/a.md', '/p/.claudin/rules/a.md', 'h'),
      entry('b', undefined, '/p/.claudin/rules/b.md', '/p/.claudin/rules/b.md', 'h'),
    ])
    expect(names(result)).toEqual(['a', 'b'])
  })

  test('different content is kept', () => {
    const result = dedupeForeign([
      entry('a', undefined, '/a', '/a', 'h1'),
      entry('b', 'claude', '/b', '/b', 'h2'),
      entry('c', 'claude', '/c', '/c', null),
    ])
    expect(names(result)).toEqual(['a', 'b', 'c'])
  })
})

describe('dropShadowed', () => {
  function shadow(name: string, origin: Origin, level: string, key: string): ShadowEntry<string> {
    return { item: name, origin, path: `${level}/${name}`, level, key }
  }

  test('ours shadows a foreign entry of the same name at the same level', () => {
    const result = dropShadowed([
      shadow('foreign', 'claude', '/p', 'review'),
      shadow('ours', undefined, '/p', 'review'),
    ])
    expect(names(result)).toEqual(['ours'])
    expect(result.dropped.map(d => [d.entry.item, d.reason, d.keptPath])).toEqual([
      ['foreign', 'shadow', '/p/ours'],
    ])
  })

  test('between two agents, the one listed first in the registry wins', () => {
    const result = dropShadowed([
      shadow('oc', 'opencode', '/p', 'x'),
      shadow('cc', 'claude', '/p', 'x'),
    ])
    expect(names(result)).toEqual(['cc'])
  })

  test('the same name at another level is left to the loader', () => {
    const result = dropShadowed([
      shadow('nested', 'claude', '/p/pkg', 'x'),
      shadow('ours', undefined, '/p', 'x'),
    ])
    expect(names(result)).toEqual(['nested', 'ours'])
  })

  test('two entries of one origin are left to the loader', () => {
    const result = dropShadowed([
      shadow('a', 'claude', '/p', 'x'),
      shadow('b', 'claude', '/p', 'x'),
      shadow('c', undefined, '/q', 'y'),
      shadow('d', undefined, '/q', 'y'),
    ])
    expect(names(result)).toEqual(['a', 'b', 'c', 'd'])
  })
})
