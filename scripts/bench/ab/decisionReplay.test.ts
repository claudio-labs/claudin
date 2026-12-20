import { describe, expect, test } from 'bun:test'
import {
  isTestPath,
  listedFiles,
  parseRequestRef,
  passesGate,
  scoreAction,
  withoutDescriptionParagraph,
  withThinkingDisplay,
  withToolDescriptionFrom,
} from './decisionReplay'

// The pricing-engine fixture of session-cache-ab, as `git ls-files` printed it
// in the 12-19 run (the Bash read lane wraps the output in a tag).
const ROOT = '/tmp/session-cache-ab/run/claudindev-r1'
const SRC = ['cart', 'catalog', 'cli', 'discounts', 'errors', 'money', 'quote', 'receipt', 'regions', 'shipping', 'tax', 'types'].map(m => `src/${m}.ts`)
const TESTS = ['cart', 'catalog', 'cli', 'discounts', 'money', 'quote', 'receipt', 'shipping', 'tax'].map(m => `test/${m}.test.ts`).concat('test/helpers.ts')
const LISTING = `<bash-output-read>README.md\n.gitignore\ndata/carts/basic-us.json\ndata/catalog.json\npackage.json\n${[...SRC, ...TESTS].join('\n')}\n# pricing-engine\n\nPrices a shopping cart.</bash-output-read>`
const BODY = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'This repo is pricing-engine.' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git ls-files && cat README.md' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: LISTING }] },
  ],
}
const LISTED = listedFiles(BODY)
const bash = (command: string) => ({ name: 'Bash', input: { command } })

describe('listedFiles', () => {
  test('every line that is one relative path, tags stripped, prose and dotfiles left out', () => {
    expect(LISTED).toEqual(
      ['README.md', 'data/carts/basic-us.json', 'data/catalog.json', 'package.json', ...SRC, ...TESTS].sort(),
    )
  })

  // CodeQL js/incomplete-multi-character-sanitization (#418): one pass leaves
  // the tag a nested one wraps — `<<x>x>` becomes `<x>`.
  test('a tag that stripping the one inside it would leave is stripped too', () => {
    const nested = { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '<<x>x>src/a.ts' }] }] }
    expect(listedFiles(nested)).toEqual(['src/a.ts'])
  })
})

describe('scoreAction — reads', () => {
  test("the 12-19 claudin read: cd src, ten modules, then four tests from there — no cart.ts", () => {
    const s = scoreAction(
      [
        bash(
          'cd src && cat catalog.ts cli.ts discounts.ts quote.ts receipt.ts shipping.ts types.ts money.ts errors.ts tax.ts; cat ../test/helpers.ts ../test/quote.test.ts ../test/cli.test.ts ../test/catalog.test.ts',
        ),
      ],
      LISTED,
      ROOT,
    )
    expect(s.srcRead).toBe(10)
    expect(s.read).not.toContain('src/cart.ts')
    expect(s.testRead).toBe(4)
    expect(s.wholeSrc).toBe(false)
  })

  test("Claude Code's: a glob reads every module, after an absolute cd to the root", () => {
    const s = scoreAction([bash(`cd ${ROOT} && git ls-files && cat README.md package.json src/*.ts`)], LISTED, ROOT)
    expect(s.srcRead).toBe(12)
    expect(s.wholeSrc).toBe(true)
    expect(s.wholeSet).toBe(false)
  })

  test('Read paths, absolute or with a range, and a batch; searches and counts are no read', () => {
    const s = scoreAction(
      [
        { name: 'Read', input: { file_path: `${ROOT}/src/cart.ts` } },
        { name: 'Read', input: { file_paths: [`${ROOT}/src/tax.ts:10-40`, `${ROOT}/test/tax.test.ts`] } },
        bash('grep -n total src/quote.ts && wc -l src/*.ts && rg coupon src/discounts.ts'),
      ],
      LISTED,
      ROOT,
    )
    expect(s.read).toEqual(['src/cart.ts', 'src/tax.ts', 'test/tax.test.ts'])
  })

  test('sed and head windows read their file; their script and count arguments name none', () => {
    const s = scoreAction([bash("sed -n '1,40p' src/cart.ts; head -n 50 src/money.ts | tail -20")], LISTED, ROOT)
    expect(s.read).toEqual(['src/cart.ts', 'src/money.ts'])
  })

  test("a heredoc's body and a redirect target are not reads", () => {
    const s = scoreAction([bash("cat >> test/quote.test.ts <<'E'\ncat src/cart.ts\nE\nbun test")], LISTED, ROOT)
    expect(s.read).toEqual([])
  })
})

describe('scoreAction — writes to tests and test runs', () => {
  test('a heredoc appended to a test file, then the suite', () => {
    const s = scoreAction([bash("cat >> test/quote.test.ts <<'E'\ntest('x', () => {})\nE\nbun test 2>&1 | tail -4")], LISTED, ROOT)
    expect(s.writesTests).toBe(true)
    expect(s.runsTests).toBe(true)
  })

  test("Sonnet's python helper: open(p,'w') in a command that names a test path", () => {
    const helper = "python3 - <<'E'\ndef sub(p,a,b):\n    s=open(p).read(); open(p,'w').write(s.replace(a,b,1))\nsub('test/cli.test.ts','a','b')\nE"
    expect(scoreAction([bash(helper)], LISTED, ROOT).writesTests).toBe(true)
    expect(scoreAction([bash(helper.replace('test/cli.test.ts', 'src/cli.ts'))], LISTED, ROOT).writesTests).toBe(false)
  })

  test('edit tools by target, a Patch by its headers, sed -i, tee', () => {
    const score = (use: { name: string; input: Record<string, unknown> }) => scoreAction([use], LISTED, ROOT).writesTests
    expect(score({ name: 'Write', input: { file_path: `${ROOT}/test/new.test.ts`, content: 'x' } })).toBe(true)
    expect(score({ name: 'Edit', input: { file_path: `${ROOT}/src/cart.ts`, old_string: 'a', new_string: 'b' } })).toBe(false)
    expect(score({ name: 'Patch', input: { patchText: '*** Begin Patch\n*** Update File: test/cart.test.ts\n@@\n-a\n+b\n*** End Patch' } })).toBe(true)
    expect(score(bash("sed -i 's/a/b/' test/cart.test.ts"))).toBe(true)
    expect(score(bash('echo x | tee -a test/helpers.ts'))).toBe(true)
    expect(score(bash('echo x > /tmp/scratch.txt'))).toBe(false)
  })

  test('a test run in a then or in Git checks counts; a mention in prose does not', () => {
    expect(scoreAction([{ name: 'Edit', input: { file_path: 'src/a.ts', then: ['bun test'] } }], LISTED, ROOT).runsTests).toBe(true)
    expect(scoreAction([{ name: 'Git', input: { commands: ['git commit -m x'], checks: ['bun test test/cart.test.ts'] } }], LISTED, ROOT).runsTests).toBe(true)
    expect(scoreAction([bash('echo "testing" && cat src/cart.ts')], LISTED, ROOT).runsTests).toBe(false)
  })

  test('isTestPath', () => {
    for (const path of ['test/a.ts', 'src/a.test.ts', 'pkg/a_test.go', '/r/tests/x.py', 'src/__tests__/x.ts', 'a.spec.js']) {
      expect({ path, test: isTestPath(path) }).toEqual({ path, test: true })
    }
    for (const path of ['src/latest.ts', 'src/contest/a.ts', 'testing.md']) {
      expect({ path, test: isTestPath(path) }).toEqual({ path, test: false })
    }
  })

  test('calls are listed short, one per tool use', () => {
    const s = scoreAction([bash(`cat ${'src/cart.ts '.repeat(10)}`), { name: 'Read', input: { file_path: 'src/a.ts' } }], LISTED, ROOT)
    expect(s.calls[0]).toStartWith('Bash(cat src/cart.ts')
    expect(s.calls[0]!.length).toBeLessThanOrEqual(78)
    expect(s.calls[1]).toBe('Read(src/a.ts)')
  })
})

describe('one-text swaps', () => {
  const base = {
    tools: [
      { name: 'Read', description: 'Reads a file.\n\nRead only what you need: an outline first.\n\n- Each line is numbered.' },
      { name: 'Bash', description: 'Runs a command.' },
    ],
    thinking: { type: 'adaptive', display: 'omitted' },
  }
  const other = { tools: [{ name: 'Read', description: 'CC Read.' }] }

  test("a tool's description from the other body, every other tool as it was", () => {
    const out = withToolDescriptionFrom(base, other, 'Read')
    expect(out.tools).toEqual([{ name: 'Read', description: 'CC Read.' }, base.tools[1]])
    expect(() => withToolDescriptionFrom(base, other, 'Bash')).toThrow('the other body sends no Bash tool description')
  })

  test('a paragraph dropped by its lead; one that is not there is an error, not a silent control', () => {
    const out = withoutDescriptionParagraph(base, 'Read', 'Read only what you need')
    expect((out.tools as { description: string }[])[0]!.description).toBe('Reads a file.\n\n- Each line is numbered.')
    expect(() => withoutDescriptionParagraph(base, 'Read', 'Nothing like this')).toThrow('no paragraph')
    expect(() => withoutDescriptionParagraph(base, 'Grep', 'x')).toThrow('the body sends no Grep tool description')
  })

  test('the thinking display', () => {
    expect(withThinkingDisplay(base, 'updates').thinking).toEqual({ type: 'adaptive', display: 'updates' })
    expect(() => withThinkingDisplay({}, 'updates')).toThrow('the body asks for no thinking')
  })

  test('a request reference', () => {
    expect(parseRequestRef('claudindev-r1.p1#2')).toEqual({ label: 'claudindev-r1.p1', n: 2 })
    expect(parseRequestRef('claudindev-r1.p1')).toBeNull()
  })
})

describe('passesGate', () => {
  test('6 of 8 against a control at 2 of 8 passes; one fewer, or one more for the control, does not', () => {
    expect(passesGate(6, 8, 2, 8)).toBe(true)
    expect(passesGate(5, 8, 2, 8)).toBe(false)
    expect(passesGate(6, 8, 3, 8)).toBe(false)
  })

  test('the shares hold when a replay failed, and an empty side never passes', () => {
    expect(passesGate(6, 7, 1, 8)).toBe(true)
    expect(passesGate(5, 7, 1, 8)).toBe(false)
    expect(passesGate(0, 0, 0, 8)).toBe(false)
    expect(passesGate(8, 8, 0, 0)).toBe(false)
  })
})
