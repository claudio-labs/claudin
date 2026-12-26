import { describe, expect, test } from 'bun:test'

import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'

describe('scanSymbols — Python', () => {
  test('class with methods, plain function, and decorator docLine', () => {
    const src = [
      'class Greeter:',
      '    def __init__(self, name):',
      '        self.name = name',
      '',
      '    @property',
      '    def greeting(self):',
      '        return "hi " + self.name',
      '',
      'def standalone():',
      '    return 1',
    ].join('\n')
    const syms = scanSymbols(src, 'python')
    const byName = Object.fromEntries(syms.map(s => [s.name, s]))

    expect(byName.Greeter).toMatchObject({
      kind: 'class',
      startLine: 1,
      depth: 0,
    })
    expect(byName.__init__).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 2,
      endLine: 3,
    })
    expect(byName.greeting).toMatchObject({
      kind: 'method',
      depth: 1,
      startLine: 6,
      docLine: 5,
    })
    expect(byName.standalone).toMatchObject({
      kind: 'function',
      depth: 0,
      startLine: 9,
      endLine: 10,
    })
  })

  test('a brace inside a Python string does not affect indentation bounds', () => {
    const src = [
      'def f():',
      '    s = "a } weird { string"',
      '    return s',
      'def g():',
      '    return 2',
    ].join('\n')
    const syms = scanSymbols(src, 'python')

    expect(syms.map(s => s.name)).toEqual(['f', 'g'])
    expect(syms[0]).toMatchObject({ startLine: 1, endLine: 3 })
  })

  // `) -> int:` sits at the def's own indentation, and read as code it ended
  // the body: 860 functions of one 1,528-file service came out as their
  // parameters alone.
  test('a signature over several lines does not end the body', () => {
    const src = [
      'async def fetch(',
      '    url: str,',
      '    *,',
      '    retries: int = 3,',
      ') -> dict[str, Any]:',
      '    data = await get(url)',
      '    return data',
      '',
      'NEXT = 1',
    ].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([{ name: 'fetch', startLine: 1, endLine: 7 }])
  })

  test('a body that is only a docstring belongs to its class', () => {
    const src = ['class NotFound(Exception):', '    """Nothing by that id."""', '', '', 'class Next:', '    pass'].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([
      { name: 'NotFound', startLine: 1, endLine: 2 },
      { name: 'Next', startLine: 5, endLine: 6 },
    ])
  })

  test('a triple-quoted string at column 0 neither ends the body nor escapes it', () => {
    const src = [
      'def query():',
      '    return """',
      'select 1',
      '# not a comment',
      'def not_code():',
      '"""',
      '',
      'def after():',
      '    pass',
    ].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([
      { name: 'query', startLine: 1, endLine: 6 },
      { name: 'after', startLine: 8, endLine: 9 },
    ])
  })

  test('a comment inside the body stays in it, one at its margin does not extend it', () => {
    const src = ['def f():', '# at the margin', '    a()', '    # still f', '', '# about g', 'def g():', '    pass'].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([
      { name: 'f', startLine: 1, endLine: 4 },
      { name: 'g', startLine: 7, endLine: 8, docLine: 6 },
    ])
  })

  test('a decorator call over several lines is part of the declaration', () => {
    const src = [
      '@router.get(',
      '    "/items/{id}",',
      '    response_model=Item,',
      ')',
      'async def read_item(id: int):',
      '    return id',
      '',
      '# why it is parametrized',
      '@pytest.mark.parametrize(',
      '    "x",',
      '    [1, 2],',
      ')',
      '@pytest.mark.asyncio',
      '# and why it is async',
      'async def test_read(x):',
      '    assert x',
    ].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([
      { name: 'read_item', startLine: 5, docLine: 1 },
      { name: 'test_read', startLine: 15, docLine: 8 },
    ])
    // Any expression is one, and it has its lines to itself.
    for (const decorator of ['@deco(1)(2)', '@reg["a"](1)', '@a or b', '@décor']) {
      expect(scanSymbols(`${decorator}\ndef f():\n    pass`, 'python')).toMatchObject([{ name: 'f', docLine: 1 }])
    }
  })

  test('a call above the def is not a decorator', () => {
    const src = ['register(', '    "x",', ')', 'def f():', '    pass'].join('\n')

    expect(scanSymbols(src, 'python')[0]!.docLine).toBeUndefined()
  })

  test('the last comment of a body is not the doc of the def right below', () => {
    const src = ['def f():', '    a()', '    # still f', 'def g():', '    pass'].join('\n')
    const [f, g] = scanSymbols(src, 'python')

    expect(f).toMatchObject({ name: 'f', endLine: 3 })
    expect(g!.docLine).toBeUndefined()
  })

  test('nor is the last line of a string, whatever it reads like', () => {
    const src = ['HELP = """', '# usage"""', 'def f():', '    pass'].join('\n')

    expect(scanSymbols(src, 'python')[0]!.docLine).toBeUndefined()
  })

  // Python 3.12 lets a nested string reuse the quote. The mask ends the
  // literal there and reads the `(` as code, open to the end of the file.
  test('a bracket left open costs the lines down to the next def, not the file', () => {
    const src = [
      'def a():',
      '    return f"{"(" if x else ""}"',
      '',
      'X = 1',
      '',
      'def b(',
      '    x,',
      '):',
      '    return 1',
      '',
      'def c():',
      '    return f"{"(" if x else ""}"',
      '',
      'Y = 1',
    ].join('\n')

    expect(scanSymbols(src, 'python')).toMatchObject([
      { name: 'a', startLine: 1, endLine: 2 },
      { name: 'b', startLine: 6, endLine: 9 },
      { name: 'c', startLine: 11, endLine: 12 },
    ])
  })
})
