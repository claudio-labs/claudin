import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { Tool } from 'src/tools/Tool.js'
import { GitTool } from 'src/tools/GitTool/GitTool.js'
import { cleanupAllRepos, git, repoWithCommits, writeRepoFile } from 'src/tools/GitTool/__fixtures__/repo.js'
import { DESCRIPTION } from 'src/tools/GitTool/prompt.js'
import { formatGitBatchResult } from 'src/tools/GitTool/run.js'

const roots: string[] = []

/** A directory that is deliberately NOT a git repository. */
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'claudin-git-tool-surface-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  cleanupAllRepos()
})

type CallContext = Parameters<typeof GitTool.call>[1]

function callContext(): CallContext {
  return { abortController: new AbortController(), toolUseId: 'toolu_surface' } as unknown as CallContext
}

/** resolveInput the way the harness calls it (toolExecution.ts), as an optional member of any tool. */
function resolve(input: Parameters<typeof GitTool.call>[0]) {
  const tool = GitTool as unknown as Pick<Tool, 'resolveInput'>
  return tool.resolveInput?.(input, callContext())
}

/**
 * `isReadOnly` is the gate plan mode calls
 * (`planModeHardDenyIfApplicable` → `tool.isReadOnly(input)`,
 * `src/permissions/permissions.ts:1079`), and it fails closed there: a
 * throw is treated as NOT read-only. So the contract this file pins is exactly
 * what decides whether a command can run inside a plan.
 */
describe('GitTool.isReadOnly — the plan-mode gate', () => {
  test('a read batch is read-only', () => {
    expect(GitTool.isReadOnly({ commands: ['git diff'] })).toBe(true)
    expect(GitTool.isReadOnly({ commands: ['git status', 'git diff', 'git log -3'] })).toBe(
      true,
    )
  })

  test('a mutation is not', () => {
    expect(GitTool.isReadOnly({ commands: ['git commit -m x'] })).toBe(false)
    expect(GitTool.isReadOnly({ commands: ['git push'] })).toBe(false)
  })

  test('`git fetch` is not, because it writes refs', () => {
    expect(GitTool.isReadOnly({ commands: ['git fetch'] })).toBe(false)
  })

  test('a mixed batch is not — the rule is AND over the list', () => {
    expect(GitTool.isReadOnly({ commands: ['git diff', 'git commit -m x'] })).toBe(false)
    expect(GitTool.isReadOnly({ commands: ['git commit -m x', 'git diff'] })).toBe(false)
  })

  test('an empty list is not read-only', () => {
    expect(GitTool.isReadOnly({ commands: [] })).toBe(false)
  })

  test('a command the classifier does not know is not read-only', () => {
    expect(GitTool.isReadOnly({ commands: ['git totally-new-subcommand'] })).toBe(false)
  })
})

describe('GitTool.validateInput — refusals land before anything runs', () => {
  // A pipe into a read-only filter is accepted since census 12-18
  // (grammar.test.ts); a second command is not.
  test('declines a shell operator', async () => {
    const result = await GitTool.validateInput?.({ commands: ['git diff && git status'] })
    expect(result?.result).toBe(false)
  })

  test('declines an interactive form', async () => {
    const result = await GitTool.validateInput?.({ commands: ['git add -p'] })
    expect(result?.result).toBe(false)
    if (result && !result.result) expect(result.message).toContain('hang')
  })

  test('declines a batch when only ONE element is bad', async () => {
    const result = await GitTool.validateInput?.({
      commands: ['git status', 'git rebase -i HEAD~2'],
    })
    expect(result?.result).toBe(false)
  })

  // 2026-11-10: `git add …; git commit -m "… $…"; git status` was refused for
  // the `$`, the model corrected the commit and re-sent it WITHOUT the add,
  // and got "Nothing to commit". The refusal has to say the add never ran.
  test('a refused batch says that none of its commands ran', async () => {
    const result = await GitTool.validateInput?.({
      commands: ['git add a.ts', 'git commit -m "costs $5"', 'git status'],
    })
    expect(result?.result).toBe(false)
    if (result && !result.result) {
      expect(result.message).toContain('unescaped `$`')
      expect(result.message).toContain('Nothing in this call ran')
    }
  })

  test('a single refused command carries no batch note', async () => {
    const result = await GitTool.validateInput?.({ commands: ['git commit -m "costs $5"'] })
    expect(result?.result).toBe(false)
    if (result && !result.result) expect(result.message).not.toContain('Nothing in this call ran')
  })

  test('accepts a well-formed batch', async () => {
    const result = await GitTool.validateInput?.({
      commands: ['git status', 'git diff', 'git commit -m "x"'],
    })
    expect(result?.result).toBe(true)
  })

  test('declines a cwd that is a file', async () => {
    const file = join(scratch(), 'not-a-dir')
    writeFileSync(file, 'x')
    const result = await GitTool.validateInput?.({ commands: ['git status'], cwd: file })
    expect(result?.result).toBe(false)
    if (result && !result.result) expect(result.message).toContain('not a directory')
  })

  // Census 12-18: the grammar accepts the verb, Bash's read-only check the
  // arguments — a `sed -i` is a second operation, and Bash's to run.
  test('declines a filter that does more than read, and names it', async () => {
    const result = await GitTool.validateInput?.({
      commands: ['git status', "git log | sed -i 's/a/b/' notes.txt"],
    })
    expect(result?.result).toBe(false)
    if (result && !result.result) {
      expect(result.message).toContain("pipes into `sed -i 's/a/b/' notes.txt`")
      expect(result.message).toContain('Use Bash for that pipeline.')
      expect(result.message).toContain('Nothing in this call ran')
    }
  })

  test('accepts a pipe into filters that read', async () => {
    const result = await GitTool.validateInput?.({ commands: ['git log --oneline | grep fix | wc -l'] })
    expect(result?.result).toBe(true)
  })

  // The verb reads, but Bash's safety check refuses the arguments: an
  // environ file, a non-breaking space. Neither runs here, nor in a plan.
  test("declines a filter Bash's safety check refuses, and never calls it read-only", async () => {
    for (const cmd of [
      'git log | cat /proc/self/environ',
      'git log | grep x /proc/1/environ',
      'git log | sed -n 1p\u00a0x',
    ]) {
      const result = await GitTool.validateInput?.({ commands: [cmd] })
      expect({ cmd, accepted: result?.result }).toEqual({ cmd, accepted: false })
      if (result && !result.result) expect(result.message).toContain('Use Bash for that pipeline.')
      expect({ cmd, readOnly: GitTool.isReadOnly({ commands: [cmd] }) }).toEqual({ cmd, readOnly: false })
    }
  })
})

// The quoting happens once, in resolveInput, so the classifier, the permission
// check and the run all see the command that runs; the transcript keeps the
// model's text (Tool.resolveInput).
describe('GitTool.resolveInput — plain arguments bash would misread', () => {
  test('quotes them in every command and leaves the rest of the input alone', async () => {
    const resolved = await resolve({ commands: ['git log --oneline --grep=#298 -i', 'git status'], full: true })
    expect(resolved).toEqual({
      ok: true,
      input: { commands: ["git log --oneline --grep='#298' -i", 'git status'], full: true },
    })
  })

  test('a command it cannot read stays as sent, for validateInput to refuse', async () => {
    const resolved = await resolve({ commands: ['git status; rm x'] })
    expect(resolved).toEqual({ ok: true, input: { commands: ['git status; rm x'] } })
  })

  test('a --grep=#1 search runs end to end and finds its commit', async () => {
    const root = repoWithCommits(1)
    writeRepoFile(root, 'src/fix.ts', 'export const fixed = true\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-qm', 'fix: the crash (#1)'])
    const resolved = await resolve({ commands: ['git log --format=%s --grep=#1'] })
    expect(resolved?.ok).toBe(true)
    if (!resolved?.ok) return
    const input = resolved.input as Parameters<typeof GitTool.call>[0]
    expect((await GitTool.validateInput?.(input))?.result).toBe(true)
    const { data } = await runWithCwdOverride(root, () =>
      GitTool.call(input, callContext(), (() => {}) as never, {} as never),
    )
    expect(data.outcomes[0]?.output).toContain('fix: the crash (#1)')
  }, 60_000)
})

describe('GitTool — the rest of the tool surface', () => {
  test('always enabled, never concurrent, one description for both slots', async () => {
    expect(GitTool.isEnabled()).toBe(true)
    expect(GitTool.isConcurrencySafe()).toBe(false)
    expect(await GitTool.description()).toBe(DESCRIPTION)
    expect(await GitTool.prompt()).toBe(DESCRIPTION)
  })

  test('the classifier sees the commands, one per line', () => {
    expect(GitTool.toAutoClassifierInput({ commands: ['git add a', 'git commit -m x'] })).toBe(
      'git add a\ngit commit -m x',
    )
  })

  test('call runs the batch, and the result maps to its formatted text', async () => {
    const progress: unknown[] = []
    const { data } = await runWithCwdOverride(scratch(), () =>
      GitTool.call(
        { commands: ['git --version'] },
        callContext(),
        (() => {}) as never,
        {} as never,
        p => progress.push(p),
      ),
    )

    expect(data.outcomes).toHaveLength(1)
    expect(data.outcomes[0]?.exitCode).toBe(0)
    expect(GitTool.mapToolResultToToolResultBlockParam(data, 'toolu_surface')).toEqual({
      tool_use_id: 'toolu_surface',
      type: 'tool_result',
      content: formatGitBatchResult(data),
      is_error: false,
    })
  }, 60_000)

  test('a failed batch maps to an error result', async () => {
    const { data } = await runWithCwdOverride(scratch(), () =>
      GitTool.call({ commands: ['git rev-parse --git-dir'] }, callContext(), (() => {}) as never, {} as never),
    )

    expect(GitTool.mapToolResultToToolResultBlockParam(data, 'toolu_surface').is_error).toBe(true)
  }, 60_000)

  // A condition's "no" is an answer, printed as one, that still holds back
  // the writes after it: the line naming what did not run must not call the
  // condition a failure (census 12-18).
  test('a batch stopped by an answer says the answer held back the writes', () => {
    const stopped = (answer?: string) =>
      formatGitBatchResult({
        outcomes: [
          {
            command: 'git merge-base --is-ancestor HEAD main',
            effectiveCommand: 'git merge-base --is-ancestor HEAD main',
            exitCode: 1,
            output: '',
            interrupted: false,
            ...(answer === undefined ? {} : { answer }),
          },
        ],
        notRun: ['git merge main'],
      })
    const byAnswer = stopped('No: `HEAD` is not an ancestor of `main`.')
    expect(byAnswer).toContain(
      'Stopped because the answer of `git merge-base --is-ancestor HEAD main` holds back the writes after it — not run: `git merge main`.',
    )
    expect(byAnswer).not.toContain('failed')
    expect(stopped()).toContain('Stopped because `git merge-base --is-ancestor HEAD main` failed — not run:')
  })
})

describe('what a call says it is doing', () => {
  const says = (input: unknown) => GitTool.getActivityDescription(input as never)

  test('names each subcommand once, past the global options', () => {
    expect(says({ commands: ['git status'] })).toBe('Running git status')
    expect(says({ commands: ['git add a.ts', 'git add b.ts', 'git commit -m "x"'] })).toBe('Running git add, git commit')
    expect(says({ commands: ['gh pr checks 436 --watch'] })).toBe('Running gh pr checks')
  })

  test('the checks run first, so they lead', () => {
    expect(says({ commands: ['git commit -m x'], checks: ['npm test'] })).toBe('Running checks, git commit')
  })

  test('an input still streaming in, or malformed, never throws', () => {
    for (const input of [undefined, {}, { commands: 'git status' }, { commands: [null] }]) {
      expect(says(input)).toBe('Running git')
    }
  })
})
