import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { suggestionForExactCommand } from 'src/tools/BashTool/bashPermissions/suggestions.js'
import {
  commandShape,
  coarseFamily,
  editRuns,
  readSteps,
  renderCensus,
  runCensus,
  type Shape,
} from './addendum-lever-census.ts'

describe('commandShape', () => {
  const cases: Array<[string, Shape]> = [
    // reusable rules
    ['git commit -m "fix"', { shape: 'prefix', reason: 'subcommand', fixable: false, flagged: false }],
    ['NODE_ENV=test npm run build', { shape: 'prefix', reason: 'subcommand', fixable: false, flagged: false }],
    ['sudo systemctl restart x', { shape: 'prefix', reason: 'subcommand', fixable: false, flagged: false }],
    ['cat <<EOF\nhello\nEOF', { shape: 'prefix', reason: 'heredoc', fixable: false, flagged: false }],
    ['for f in a b; do\n  echo "$f"\ndone', { shape: 'prefix', reason: 'multiline', fixable: false, flagged: false }],
    // not fixable
    ['ls', { shape: 'exact', reason: 'single-word', fixable: false, flagged: false }],
    ['python x.py', { shape: 'exact', reason: 'second-token', fixable: false, flagged: false }],
    ['curl https://example.invalid', { shape: 'exact', reason: 'second-token', fixable: false, flagged: false }],
    ['sed -n 1,5p f', { shape: 'exact', reason: 'second-token', fixable: false, flagged: false }],
    // fixable
    ['FOO=1 go build ./...', { shape: 'exact', reason: 'env-assignment', fixable: true, flagged: false }],
    ['timeout 10 npm test', { shape: 'exact', reason: 'wrapper', fixable: true, flagged: false }],
    ['env X=1 cmd', { shape: 'exact', reason: 'wrapper', fixable: true, flagged: false }],
    ['sudo -u foo cmd', { shape: 'exact', reason: 'wrapper', fixable: true, flagged: false }],
    ['echo $(git rev-parse HEAD)', { shape: 'exact', reason: 'substitution', fixable: true, flagged: true }],
    ['echo `date`', { shape: 'exact', reason: 'substitution', fixable: true, flagged: false }],
    ['echo ${VAR}', { shape: 'exact', reason: 'substitution', fixable: true, flagged: true }],
    // a prefix rule, and still a decision every time
    ['git commit -m "$(cat msg)"', { shape: 'prefix', reason: 'subcommand', fixable: false, flagged: true }],
  ]
  for (const [command, expected] of cases) {
    test(JSON.stringify(command), () => {
      expect(commandShape(command)).toEqual(expected)
    })
  }

  // The census mirrors suggestionForExactCommand with its two extractors but
  // without importing BashTool; this pins the mirror to the real thing.
  test('prefix ⇔ the real suggestion is a :* rule', () => {
    for (const [command] of cases) {
      const rules = suggestionForExactCommand(command)
      const update = rules[0]
      const content = update && Array.isArray(update.rules) ? update.rules[0]?.ruleContent : undefined
      // The rule content is the bare `git commit:*`; `Bash(…)` is the display form.
      const prefix = typeof content === 'string' && content.endsWith(':*')
      expect([command, commandShape(command).shape === 'prefix', JSON.stringify(rules)]).toEqual([command, prefix, JSON.stringify(rules)])
    }
  })
})

describe('readSteps + editRuns', () => {
  const use = (name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id: `${name}-${Math.random()}`, name, input })
  const assistant = (model: string, ...blocks: unknown[]) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: blocks } })
  const human = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } })
  const result = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: text }] } })
  const patch = (...files: string[]) => ({ type: 'tool_use', id: 'p', name: 'Patch', input: { patch: files.map(f => `*** Begin Patch\n*** Update File: ${f}\n@@\n-a\n+b\n*** End Patch`).join('\n') } })

  test('a human prompt and a non-read tool close a run; reads between edits keep it open', () => {
    const lines = [
      human('fix a and b'),
      assistant('claude-x', use('Read', { file_path: 'a.ts' }), use('Read', { file_path: 'b.ts' })),
      result('a'), result('b'),
      assistant('claude-x', use('Edit', { file_path: 'a.ts' })),
      result('ok'),
      assistant('claude-x', use('Grep', { pattern: 'x' })),
      result('ok'),
      assistant('claude-x', use('Edit', { file_path: 'b.ts' })),
      result('ok'),
      assistant('claude-x', { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'bun test' } }),
      result('fail'),
      assistant('claude-x', use('Edit', { file_path: 'a.ts' })),
    ]
    const steps = readSteps(lines)
    expect(steps[0]).toBeNull()
    expect(steps.filter(s => s !== null).map(s => s!.bash)).toEqual([[], [], [], [], ['bun test'], []])
    expect(editRuns(steps)).toEqual([
      { model: 'claude-x', calls: 2, files: 2, split: true, batchable: true },
      { model: 'claude-x', calls: 1, files: 1, split: false, batchable: false },
    ])
  })

  test('one Patch over two files is not a split; an unread file is not batchable', () => {
    const lines = [
      assistant('gemini-x', use('Read', { file_path: 'a.ts' }), use('Edit', { file_path: 'a.ts' })),
      result('a'),
      assistant('gemini-x', patch('a.ts', 'b.ts')),
      result('ok'),
      human('again'),
      assistant('gemini-x', use('Edit', { file_path: 'c.ts' })),
      result('ok'),
      assistant('gemini-x', use('Write', { file_path: 'd.ts' })),
    ]
    expect(editRuns(readSteps(lines))).toEqual([
      { model: 'gemini-x', calls: 2, files: 2, split: false, batchable: false },
      { model: 'gemini-x', calls: 2, files: 2, split: true, batchable: false },
    ])
  })

  test('a half-written last line is skipped', () => {
    expect(readSteps(['{"type":"assistant","message":{"role":"assist'])).toEqual([])
  })
})

describe('runCensus', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lever-census-'))

  test('counts the Bash shapes per model and the edit runs, end to end', () => {
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(
      join(dir, 's.jsonl'),
      [
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'gemini-4-hydrogen-high', content: [
          { type: 'tool_use', id: '1', name: 'Bash', input: { command: 'git commit -m "x"' } },
          { type: 'tool_use', id: '2', name: 'Bash', input: { command: 'echo $(date)' } },
        ] } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'gemini-4-hydrogen-high', content: [
          { type: 'tool_use', id: '3', name: 'Read', input: { file_path: 'a.ts' } },
        ] } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'gemini-4-hydrogen-high', content: [
          { type: 'tool_use', id: '4', name: 'Edit', input: { file_path: 'a.ts' } },
          { type: 'tool_use', id: '5', name: 'Edit', input: { file_path: 'b.ts' } },
        ] } }),
      ].join('\n'),
    )
    writeFileSync(
      join(dir, 'sub', 'agent-1.jsonl'),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5', content: [
        { type: 'tool_use', id: '6', name: 'Bash', input: { command: 'timeout 10 bun test' } },
      ] } }),
    )
    const c = runCensus([join(dir, 's.jsonl'), join(dir, 'sub', 'agent-1.jsonl')])
    expect(c.files).toBe(2)
    expect(c.shapes.total).toBe(3)
    expect(c.shapes.subcommand).toBe(1)
    expect(c.shapes.substitution).toBe(1)
    expect(c.shapes.wrapper).toBe(1)
    expect(c.shapes.fixable).toBe(2)
    expect(c.shapes.flagged).toBe(1)
    expect(c.shapesByFamily.gemini?.total).toBe(2)
    expect(c.shapesByFamily.claude?.wrapper).toBe(1)
    expect(c.runs).toEqual({ runs: 1, split: 0, batchable: 0 })
    expect(c.runsByFamily.gemini?.runs).toBe(1)
    const text = renderCensus(c)
    expect(text).toMatch(/fixable\s+66\.7%/)
    expect(text).toMatch(/gemini: Bash calls 2, prefix 50\.0%, fixable 50\.0%/)
    expect(text).toMatch(/wrapper\s+33\.3%/)
  })

  test('coarseFamily', () => {
    expect(coarseFamily('gemini-4-hydrogen-high')).toBe('gemini')
    expect(coarseFamily('claude-opus-5-5')).toBe('claude')
    expect(coarseFamily('openai/gpt-5-mini')).toBe('gpt')
    expect(coarseFamily('codex')).toBe('gpt')
    expect(coarseFamily('glm-5.4')).toBe('other')
  })

  afterAll(() => rmSync(dir, { recursive: true, force: true }))
})
