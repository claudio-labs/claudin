import { describe, expect, test } from 'bun:test'
import { classifyRefactorInput, symbolList } from 'src/tools/RefactorTool/input.js'

const none = (): boolean => false
const all = (): boolean => true

describe('classifyRefactorInput', () => {
  test('a rename becomes the rename engine input, `to` as the replacement', () => {
    expect(
      classifyRefactorInput(
        { operation: 'rename', symbol: 'cfg', to: 'config', scope: 'src/**', mode: 'preview', exclude: ['s01'], sitesToken: 't' },
        none,
      ),
    ).toEqual({
      kind: 'rename',
      rename: { symbol: 'cfg', replacement: 'config', scope: 'src/**', mode: 'preview', exclude: ['s01'], sitesToken: 't' },
    })
  })

  test('a rename whose symbol is an existing file is a file move', () => {
    expect(classifyRefactorInput({ operation: 'rename', symbol: 'src/a.ts', to: 'src/b.ts' }, all)).toEqual({
      kind: 'moveFiles',
      from: 'src/a.ts',
      to: 'src/b.ts',
    })
  })

  test('a path-shaped symbol that does not exist stays a rename, for the engine to refuse', () => {
    expect(classifyRefactorInput({ operation: 'rename', symbol: 'a.b', to: 'c' }, none)).toMatchObject({ kind: 'rename' })
  })

  test('a rename without a symbol, or with move fields, names the right call', () => {
    expect(classifyRefactorInput({ operation: 'rename', to: 'x' }, none)).toEqual({
      error: 'Refactor: a rename takes `symbol` (the identifier) and `to` (its new name).',
    })
    const withFrom = classifyRefactorInput({ operation: 'rename', symbol: 'a', from: 'x.ts', to: 'b' }, none)
    expect('error' in withFrom && withFrom.error).toContain('{"operation": "move", "from": <path>, "to": <path>}')
  })

  test('a move with from and to is a file move', () => {
    expect(classifyRefactorInput({ operation: 'move', from: ' src/a.ts ', to: 'src/b/' }, none)).toEqual({
      kind: 'moveFiles',
      from: 'src/a.ts',
      to: 'src/b/',
    })
  })

  test('a move with a symbol moves declarations, several by comma', () => {
    expect(
      classifyRefactorInput({ operation: 'move', symbol: 'parseFoo, ParseOpts', from: 'a.ts', to: 'b.ts', reexport: true }, none),
    ).toEqual({ kind: 'moveDeclarations', symbols: ['parseFoo', 'ParseOpts'], from: 'a.ts', to: 'b.ts', reexport: true })
    expect(classifyRefactorInput({ operation: 'move', symbol: 'parseFoo', to: 'b.ts' }, none)).toEqual({
      kind: 'moveDeclarations',
      symbols: ['parseFoo'],
      to: 'b.ts',
      reexport: false,
    })
  })

  // Refused until the batch round: a file move keeps its old path with a stub now (move/shims/).
  test('reexport on a file move keeps the old path, and is carried only when set', () => {
    expect(classifyRefactorInput({ operation: 'move', from: 'a', to: 'b', reexport: true }, none)).toEqual({
      kind: 'moveFiles',
      from: 'a',
      to: 'b',
      reexport: true,
    })
    expect(classifyRefactorInput({ operation: 'move', from: 'a', to: 'b', reexport: false }, none)).toEqual({
      kind: 'moveFiles',
      from: 'a',
      to: 'b',
    })
  })

  test('refusals name the field that is wrong', () => {
    const cases: Array<[Parameters<typeof classifyRefactorInput>[0], string]> = [
      [{ operation: 'move', to: 'b' }, 'a move takes `from`'],
      [{ operation: 'move', from: 'a', to: 'a' }, 'the same path'],
      [{ operation: 'move', symbol: 'a.b', from: 'x', to: 'y' }, '"a.b" is not an identifier'],
      [{ operation: 'move', from: 'a', to: ' ' }, '`to` is required'],
      [{ operation: 'rename', symbol: 'a', to: 'b', exclude: ['s01'] }, 'needs the `sitesToken`'],
      [{ operation: 'move', renames: [{ symbol: 'a', to: 'b' }] }, '`renames` belongs to operation "rename"'],
      [{ operation: 'rename', moves: [{ from: 'a', to: 'b' }] }, '`moves` belongs to operation "move"'],
    ]
    for (const [input, message] of cases) {
      const result = classifyRefactorInput(input, none)
      expect('error' in result && result.error).toContain(message)
    }
  })
})

test('symbolList splits on commas and spaces', () => {
  expect(symbolList('a, b  c,d')).toEqual(['a', 'b', 'c', 'd'])
})
