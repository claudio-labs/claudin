// The `--wait` half of cli-search-edit-ab.ts, and the chain counter its report
// prints: the grader must fail a run whose own background build did not end
// green, and the prompt must say what to wait for. Real temp workspaces, no
// model: the bench's own --dry-run proves the fixture, this pins the verdict.
import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildPrompt, buildWorkspace, SOLUTION, verify, waitVerdict, WAIT_FIXTURE } from './cli-search-edit-ab.ts'
import { chainsFrom } from './cliUsage.ts'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** A solved workspace whose model build left `log` in build.log. */
function solvedWith(log: string | null): string {
  const root = buildWorkspace(SOLUTION, true)
  roots.push(root)
  if (log !== null) writeFileSync(join(root, 'build.log'), log)
  return root
}

describe('--wait: the model must wait for its own build', () => {
  test('a green log whose size the answer names passes', () => {
    const root = solvedWith('bundling src/index.js ...\nBUILD OK: dist/index.js is 1779 bytes\n')
    const wait = waitVerdict(root, 'All five sites are migrated; the bundle is 1,779 bytes.')
    expect(wait).toEqual({ done: true, ok: true, bytes: 1779, reported: true })
    expect(verify(root, wait).ok).toBe(true)
  })

  test('a build still running, or one that never started, fails the run though the tree is right', () => {
    for (const log of ['bundling src/index.js ...\n', null]) {
      const root = solvedWith(log)
      const wait = waitVerdict(root, 'Done.')
      expect(wait).toMatchObject({ done: false, ok: false, bytes: null })
      const verdict = verify(root, wait)
      expect(verdict.buildOk).toBe(true)
      expect(verdict.ok).toBe(false)
    }
  })

  test('a red log fails the run; an answer without the size is only noted', () => {
    const red = solvedWith('bundling src/index.js ...\nBUILD FAILED\n')
    expect(waitVerdict(red, 'Done.')).toMatchObject({ done: true, ok: false })
    expect(verify(red, waitVerdict(red, 'Done.')).ok).toBe(false)

    const silent = solvedWith('BUILD OK: dist/index.js is 1779 bytes\n')
    const wait = waitVerdict(silent, 'Done, the build is green.')
    expect(wait).toMatchObject({ ok: true, reported: false })
    expect(verify(silent, wait).ok).toBe(true)
  })

  test('without --wait the build step and the grade are what they were', () => {
    const root = buildWorkspace(SOLUTION)
    roots.push(root)
    expect(verify(root).ok).toBe(true)
    expect(verify(root).wait).toBeUndefined()
    expect(buildPrompt(false)).toContain('5. Build the project with `npm run build` and make sure the build succeeds.')
    expect(buildPrompt(false)).not.toContain('build.log')
  })

  test('the prompt names the log and the size; the script names no way around the wait', () => {
    expect(buildPrompt(true)).toContain('lands in `build.log`. Wait for it to finish')
    expect(buildPrompt(true)).toContain('report the')
    const script = WAIT_FIXTURE['scripts/build.sh']!
    expect(script).toContain('sleep 20')
    expect(script).toContain('> build.log 2>&1 < /dev/null &')
  })
})

describe('chainsFrom', () => {
  const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input })
  const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { content } })

  test('counts then per tool, Git checks and WaitFor with and without then, each tool_use once', () => {
    const events = [
      assistant(use('a', 'Edit', { then: ['bun test'] }), use('b', 'Edit', { then: [] })),
      assistant(use('c', 'Write', { then: ['  '] }), use('d', 'Git', { commands: ['git commit -m x'], checks: ['bun test'] })),
      assistant(use('e', 'WaitFor', { command: 'cat build.log', then: ['cat build.log'] }), use('f', 'WaitFor', { command: 'x' })),
      // The stream repeats an assistant event: the same ids are not counted again.
      assistant(use('a', 'Edit', { then: ['bun test'] })),
      { type: 'user', message: { content: [use('g', 'Edit', { then: ['bun test'] })] } },
    ] as Record<string, unknown>[]
    expect(chainsFrom(events)).toEqual({ then: { Edit: 1, WaitFor: 1 }, checks: 1, waits: 2, waitsWithThen: 1 })
  })
})
