import { describe, expect, test } from 'bun:test'

import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { cutEdits, extractBlocks, joinBlocks } from 'src/tools/RefactorTool/declarations/blocks.js'

const TS = [
  "import { x } from './x.js'",
  '',
  '/** Doc for parse. */',
  'export function parse(a: string): number',
  'export function parse(a: number): number',
  'export function parse(a: any): number {',
  '  return x(a)',
  '}',
  '',
  'export const limit = 3',
  '',
  '@dec()',
  'class Box {',
  '  method() {}',
  '}',
  '',
  'export default function main() {}',
  '',
].join('\n')

function blocksOf(source: string, symbols: string[], lang: Parameters<typeof extractBlocks>[1] = 'typescript') {
  const result = extractBlocks(source, lang, symbols, 'src/a.ts')
  if ('error' in result) throw new Error(result.error)
  return result.blocks
}

function errorOf(source: string, symbols: string[], lang: Parameters<typeof extractBlocks>[1] = 'typescript'): string {
  const result = extractBlocks(source, lang, symbols, 'src/a.ts')
  if (!('error' in result)) throw new Error('expected a refusal')
  return result.error
}

describe('extractBlocks', () => {
  test('takes every overload with the doc comment as one block', () => {
    const [block, ...rest] = blocksOf(TS, ['parse'])
    expect(rest).toEqual([])
    expect(block!.names).toEqual(['parse'])
    expect(block!.text).toBe(
      [
        '/** Doc for parse. */',
        'export function parse(a: string): number',
        'export function parse(a: number): number',
        'export function parse(a: any): number {',
        '  return x(a)',
        '}',
        '',
      ].join('\n'),
    )
  })

  test("leaves the next declaration's decorator where it is", () => {
    expect(blocksOf(TS, ['limit']).map(block => block.text)).toEqual(['export const limit = 3\n'])
  })

  test('a function whose parameter has an object type moves whole', () => {
    // The block used to end where the parameter's type closed, so a split of
    // src/mcp/utils.ts wrote four lines to the destination and left the rest
    // of the body, headless, in the source.
    const source = [
      'export function stale(',
      '  mcp: {',
      '    clients: string[]',
      '  },',
      '): string[] {',
      '  return mcp.clients',
      '}',
      '',
      'export const after = 1',
      '',
    ].join('\n')
    expect(blocksOf(source, ['stale']).map(block => block.text)).toEqual([
      source.split('\n').slice(0, 7).join('\n') + '\n',
    ])
  })

  test('a function whose type parameter has an object constraint moves whole', () => {
    // The brace of `<T extends { id: string }>` sits before the parameter
    // list, so the block ended on the declaration line; eleven functions of
    // this repo had that shape (similarMemories, filterDeniedAgents …).
    const source = [
      'export function pick<T extends { id: string }>(',
      '  items: T[],',
      '  id: string,',
      '): T | undefined {',
      '  return items.find(i => i.id === id)',
      '}',
      '',
      'export const after = 1',
      '',
    ].join('\n')
    expect(blocksOf(source, ['pick']).map(block => block.text)).toEqual([
      source.split('\n').slice(0, 6).join('\n') + '\n',
    ])
  })

  // The outline gives a decorated class no doc line: the comment above the
  // decorator is read here, or it stays behind to document what comes next.
  test('a doc comment above the decorators moves with them', () => {
    const source = ["import { dec } from './dec.js'", '', '/** Foo. */', '@dec()', 'export class Foo {}', '', 'export const keep = 1', ''].join('\n')
    expect(blocksOf(source, ['Foo']).map(block => block.text)).toEqual(['/** Foo. */\n@dec()\nexport class Foo {}\n'])
  })

  // permissionSetup.ts before #216: an import after a top-level const that
  // has no semicolon. The outline ends the const at the next declaration, and
  // the import went with it, out of the file that still used it.
  test('an import between two declarations stays in the source', () => {
    const source = [
      "const bridge = flag('X')",
      "  ? require('./x.js')",
      '  : null',
      '',
      "import { resolve } from 'path'",
      'import {',
      '  a,',
      "} from './a.js'",
      '',
      'export function keep() {',
      '  return resolve(a)',
      '}',
      '',
    ].join('\n')
    expect(blocksOf(source, ['bridge']).map(block => block.text)).toEqual([
      "const bridge = flag('X')\n  ? require('./x.js')\n  : null\n",
    ])
  })

  test('a template literal that ends the block, holding an import line, stays whole', () => {
    const source = 'export const tpl = `\nimport x from "y"\n`\n\nexport function keep() {}\n'
    expect(blocksOf(source, ['tpl']).map(block => block.text)).toEqual(['export const tpl = `\nimport x from "y"\n`\n'])
  })

  test('two declarations apart are two blocks, joined one blank line apart', () => {
    const blocks = blocksOf(TS, ['parse', 'limit'])
    expect(blocks.map(block => block.names)).toEqual([['parse'], ['limit']])
    expect(joinBlocks(blocks)).toBe(`${blocks[0]!.text}\nexport const limit = 3\n`)
  })

  test('a Rust struct takes its impl along: both carry its name', () => {
    const rust = ['/// Doc', 'pub struct S { a: u8 }', '', 'impl S {', '    pub fn new() -> Self { S { a: 0 } }', '}', ''].join('\n')
    expect(blocksOf(rust, ['S'], 'rust').map(block => block.text)).toEqual([
      '/// Doc\npub struct S { a: u8 }\n',
      'impl S {\n    pub fn new() -> Self { S { a: 0 } }\n}\n',
    ])
  })

  test('refuses a member, naming its parent', () => {
    expect(errorOf(TS, ['method'])).toBe(
      'Refactor: method is declared inside Box (src/a.ts:14); only a top-level declaration moves. Move Box instead, or cut the member with Patch.',
    )
  })

  test('refuses a name the file does not declare, listing what it does', () => {
    expect(errorOf(TS, ['nope'])).toBe(
      'Refactor: src/a.ts declares no top-level nope. Top-level declarations there: parse, parse, parse, limit, Box, main.',
    )
  })

  test('refuses a default export', () => {
    expect(errorOf(TS, ['main'])).toContain('main is the default export of src/a.ts')
  })

  test('refuses a Java class: the file is the unit', () => {
    expect(errorOf('public class Foo {\n}\n', ['Foo'], 'java')).toContain(
      'in Java a class is its own file; move the file instead',
    )
  })

  test('refuses a language that has no declarations', () => {
    expect(errorOf('# Title\n', ['Title'], 'markdown')).toContain('a declaration move is for code')
  })
})

describe('cutEdits', () => {
  const cut = (source: string, symbols: string[]) => applyEdits(source, cutEdits(source, blocksOf(source, symbols)))

  test('a block between two others takes one of the blank lines with it', () => {
    expect(cut('export const a = 1\n\nexport const b = 2\n\nexport const c = 3\n', ['b'])).toBe(
      'export const a = 1\n\nexport const c = 3\n',
    )
  })

  test('the first and the last block leave no blank line at the edge', () => {
    expect(cut('export const a = 1\n\nexport const b = 2\n', ['a'])).toBe('export const b = 2\n')
    expect(cut('export const a = 1\n\nexport const b = 2\n', ['b'])).toBe('export const a = 1\n')
  })

  test('blocks without blank lines around them go alone', () => {
    expect(cut('export const a = 1\nexport const b = 2\nexport const c = 3\n', ['b'])).toBe(
      'export const a = 1\nexport const c = 3\n',
    )
  })

  test('two blocks cut at once', () => {
    expect(cut('export const a = 1\n\nexport const b = 2\n\nexport const c = 3\n\nexport const d = 4\n', ['b', 'c'])).toBe(
      'export const a = 1\n\nexport const d = 4\n',
    )
  })

  // Each block used to claim its blank lines on its own: at the end of the
  // file the last one took the newline the one before had taken, and the
  // edits overlapped (found by the TS adapter's suite).
  test('two blocks at the end of the file, one blank line apart', () => {
    expect(cut('export const a = 1\n\nexport const b = 2\n\nexport const c = 3\n', ['b', 'c'])).toBe('export const a = 1\n')
  })
})
