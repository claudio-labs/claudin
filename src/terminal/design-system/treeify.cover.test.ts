// Pins treeify, the tree renderer behind the settings validation-error list,
// ahead of its move to terminal/design-system/ (plan: arch slice ownership,
// A4): the branch glyphs and continuation prefixes, value rendering for every
// kind of leaf (string, number, null, array, function, circular reference),
// the showValues / hideFunctions switches, the empty and whitespace-key
// shortcuts, and that each colour slot goes to the right theme key.
// Leaves come out in the source's order of checks: an object or circular
// reference first, then arrays, then everything else stringified.
//
// Colour runs with chalk at level 3 for this file only (restored after), so
// the escape sequences are real. The two guards at the top of growBranch for a
// non-object node are reachable only from a root that is not a TreeNode; the
// string one is driven through a cast, the null/number one cannot be (a number
// root has no keys and returns "(empty)", a null root throws in Object.keys).
// The `useColors` option is declared but never read.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import { color } from 'src/terminal/design-system/color.js'
import { type TreeNode, treeify } from 'src/terminal/design-system/treeify.js'

const ESC_RE = /\x1b\[/

let savedLevel: typeof chalk.level

beforeAll(() => {
  savedLevel = chalk.level
  chalk.level = 3
})

afterAll(() => {
  chalk.level = savedLevel
})

describe('treeify — shape', () => {
  test('an empty object is "(empty)"', () => {
    expect(treeify({})).toBe('(empty)')
  })

  test('flat keys: ├ for all but the last, └ for the last, "key: value"', () => {
    expect(treeify({ a: 'one', b: 'two', c: 'three' })).toBe('├ a: one\n├ b: two\n└ c: three')
  })

  test('a single key is a last branch', () => {
    expect(treeify({ only: 'v' })).toBe('└ only: v')
  })

  test('nested objects: │ continues under a non-last branch, a space under the last', () => {
    const tree: TreeNode = {
      a: 'one',
      b: { c: 'two', d: { e: 'three' } },
      f: { g: 'four', h: 'five' },
    }
    expect(treeify(tree)).toBe(
      [
        '├ a: one',
        '├ b',
        '│ ├ c: two',
        '│ └ d',
        '│   └ e: three',
        '└ f',
        '  ├ g: four',
        '  └ h: five',
      ].join('\n'),
    )
  })

  test('an empty nested object renders its key and nothing under it', () => {
    expect(treeify({ a: {}, b: 'x' })).toBe('├ a\n└ b: x')
  })

  test('a whitespace key drops the name and the colon', () => {
    expect(treeify({ a: { ' ': 'just a value' } })).toBe('└ a\n  └ just a value')
    expect(treeify({ a: 'x', '  ': 'y' })).toBe('├ a: x\n└ y')
  })

  test('a lone whitespace key with a string value is the shortcut "└ value"', () => {
    expect(treeify({ '': 'root message' })).toBe('└ root message')
    expect(treeify({ ' ': 'spaced' })).toBe('└ spaced')
  })

  test('a lone whitespace key holding an object takes the normal path', () => {
    expect(treeify({ ' ': { k: 'v' } })).toBe('└\n  └ k: v')
  })
})

describe('treeify — leaf values', () => {
  test('arrays are summarized by length', () => {
    const tree = { list: ['a', 'b', 'c'], none: [] } as unknown as TreeNode
    expect(treeify(tree)).toBe('├ list: [Array(3)]\n└ none: [Array(0)]')
  })

  test('falsy and non-string leaves are stringified', () => {
    const tree = { zero: 0, no: false, nil: null, undef: undefined, n: 7 } as unknown as TreeNode
    expect(treeify(tree)).toBe('├ zero: 0\n├ no: false\n├ nil: null\n├ undef: undefined\n└ n: 7')
  })

  test('functions show as [Function], or are dropped with hideFunctions', () => {
    const tree = { fn: () => 1, x: 'y' } as unknown as TreeNode
    expect(treeify(tree)).toBe('├ fn: [Function]\n└ x: y')
    expect(treeify(tree, { hideFunctions: true })).toBe('└ x: y')
  })

  test('showValues: false keeps the keys and drops leaf values', () => {
    const tree = { a: 'one', b: { c: 'two' }, list: ['x'] } as unknown as TreeNode
    expect(treeify(tree, { showValues: false })).toBe('├ a\n├ b\n│ └ c\n└ list: [Array(1)]')
  })

  test('a reference back to an ancestor prints [Circular]', () => {
    const root: Record<string, unknown> = { name: 'root' }
    root.self = root
    const child: Record<string, unknown> = { leaf: 'x' }
    child.up = child
    root.child = child
    expect(treeify(root as TreeNode)).toBe(
      ['├ name: root', '├ self: [Circular]', '└ child', '  ├ leaf: x', '  └ up: [Circular]'].join('\n'),
    )
  })

  test('a reference to an already-rendered sibling is also [Circular]', () => {
    const shared = { k: 'v' }
    expect(treeify({ first: shared, second: shared })).toBe('├ first\n│ └ k: v\n└ second: [Circular]')
  })

  test('a circular value under a whitespace key keeps a space before the marker', () => {
    const root: Record<string, unknown> = {}
    root[' '] = root
    root.z = 'end'
    expect(treeify(root as TreeNode)).toBe('├ [Circular]\n└ z: end')
  })

  test('a non-empty string root renders as itself (cast; not a TreeNode)', () => {
    expect(treeify('ab' as unknown as TreeNode)).toBe('ab')
  })
})

describe('treeify — colours', () => {
  const slots = { treeChar: 'inactive', key: 'text', value: 'success' } as const
  const dark = {
    t: color('inactive', 'dark'),
    k: color('text', 'dark'),
    v: color('success', 'dark'),
  }

  test('colours are on for this file', () => {
    expect(ESC_RE.test(dark.v('x'))).toBe(true)
  })

  test('each slot is painted with its own theme key', () => {
    const out = treeify({ a: 'one', b: { c: 'two' } }, { treeCharColors: slots, themeName: 'dark' })
    expect(out).toBe(
      [
        `${dark.t('├')} ${dark.k('a')}: ${dark.v('one')}`,
        `${dark.t('└')} ${dark.k('b')}`,
        `${dark.t(' ')} ${dark.t('└')} ${dark.k('c')}: ${dark.v('two')}`,
      ].join('\n'),
    )
  })

  test('the │ continuation is painted as a tree char', () => {
    const out = treeify({ a: { b: 'x' }, z: 'y' }, { treeCharColors: slots })
    expect(out.split('\n')[1]).toBe(`${dark.t('│')} ${dark.t('└')} ${dark.k('b')}: ${dark.v('x')}`)
  })

  test('the theme defaults to dark and follows themeName', () => {
    const tree = { a: 'one' }
    const byDefault = treeify(tree, { treeCharColors: slots })
    expect(byDefault).toBe(treeify(tree, { treeCharColors: slots, themeName: 'dark' }))
    const light = treeify(tree, { treeCharColors: slots, themeName: 'light' })
    expect(light).not.toBe(byDefault)
    expect(light).toBe(
      `${color('inactive', 'light')('└')} ${color('text', 'light')('a')}: ${color('success', 'light')('one')}`,
    )
  })

  test('the empty marker, the shortcut and [Circular] take the value colour', () => {
    expect(treeify({}, { treeCharColors: slots })).toBe(dark.v('(empty)'))
    expect(treeify({ '': 'msg' }, { treeCharColors: slots })).toBe(`${dark.t('└')} ${dark.v('msg')}`)
    const root: Record<string, unknown> = {}
    root.me = root
    expect(treeify(root as TreeNode, { treeCharColors: slots })).toBe(`${dark.t('└')} ${dark.k('me')}: ${dark.v('[Circular]')}`)
  })

  test('without treeCharColors nothing is painted, even with colours on', () => {
    const out = treeify({ a: { b: 'x' } }, { themeName: 'light' })
    expect(ESC_RE.test(out)).toBe(false)
    expect(out).toBe('└ a\n  └ b: x')
  })

  test('an unset slot leaves that part plain', () => {
    const out = treeify({ a: 'one' }, { treeCharColors: { key: 'text' } })
    expect(out).toBe(`└ ${dark.k('a')}: one`)
  })
})
