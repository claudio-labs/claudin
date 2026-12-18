import { describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'
import type { PermissionResult } from 'src/permissions/PermissionResult.js'
import {
  checkDangerousRemovalPaths,
  checkPathConstraints,
  PATH_EXTRACTORS,
} from 'src/tools/BashTool/pathValidation.js'

// A path outside the working directories reaches the internal-path check,
// which names the bundled-skills root from MACRO.VERSION — a build-time
// constant that only exists here if an earlier file in the run set it.
;(globalThis as { MACRO?: unknown }).MACRO ??= { VERSION: 'test-version' }

// `checkDangerousRemovalPaths` resolves relative paths against this cwd, so the
// tests pick one whose parent chain reaches `/` — no filesystem access happens.
const CWD = '/tmp'

/** Narrows to the ask branch and hands back the message it carries. */
function askMessage(result: PermissionResult): string {
  if (result.behavior !== 'ask') {
    throw new Error(`expected an ask decision, got '${result.behavior}'`)
  }
  return result.message
}

// `stripWrappersFromArgv` and its suite went with the AST layer: it consumed
// argv that only a tree-sitter parse produced, and that parse never ran. The
// text-based `stripSafeWrappers` is what strips a wrapper on the live path, and
// the `checkPathConstraints` block below exercises it end to end.

describe('PATH_EXTRACTORS', () => {
  // Without `--` handling a path starting with `-` is dropped by the naive
  // flag filter, path validation sees zero paths and returns passthrough.
  test('the flag filter keeps everything after `--`, even if it starts with -', () => {
    expect(PATH_EXTRACTORS.rm(['--', '-/../etc'])).toEqual(['-/../etc'])
  })

  test('find keeps everything after `--`, where it means a search root', () => {
    expect(PATH_EXTRACTORS.find(['--', '-/../../etc'])).toEqual(['-/../../etc'])
  })

  test('still drops flags before `--`', () => {
    expect(PATH_EXTRACTORS.rm(['-rf', 'build'])).toEqual(['build'])
  })
})

describe('checkDangerousRemovalPaths', () => {
  test('asks for a removal of root or a direct child of root', () => {
    expect(checkDangerousRemovalPaths('rm', ['-rf', '/'], CWD).behavior).toBe(
      'ask',
    )
    expect(checkDangerousRemovalPaths('rm', ['/etc'], CWD).behavior).toBe('ask')
    expect(checkDangerousRemovalPaths('rmdir', ['/usr'], CWD).behavior).toBe(
      'ask',
    )
  })

  test('asks for a `--`-hidden path that traverses up to a critical dir', () => {
    // resolve('/tmp', '-/../../etc') === '/etc'
    const result = checkDangerousRemovalPaths('rm', ['--', '-/../../etc'], CWD)
    expect(askMessage(result)).toContain('/etc')
  })

  test('offers no suggestions, so a dangerous removal cannot be saved as a rule', () => {
    const result = checkDangerousRemovalPaths('rm', ['-rf', '/'], CWD)
    if (result.behavior !== 'ask') throw new Error('expected an ask decision')
    expect(result.suggestions).toEqual([])
  })

  test('passes through an ordinary removal inside the project', () => {
    expect(
      checkDangerousRemovalPaths('rm', ['-rf', 'build'], CWD).behavior,
    ).toBe('passthrough')
  })
})

describe('checkPathConstraints', () => {
  const context = getEmptyToolPermissionContext()
  const allowingCwd = (mode: 'default' | 'acceptEdits' = 'default') => ({
    ...getEmptyToolPermissionContext(),
    mode,
    additionalWorkingDirectories: new Map([
      [CWD, { path: CWD, source: 'session' as const }],
    ]),
  })

  test('asks for process substitution, which can write files no redirect names', () => {
    const result = checkPathConstraints(
      { command: 'echo secret > >(tee .git/config)' },
      CWD,
      context,
    )
    expect(askMessage(result)).toContain('Process substitution')

    expect(
      checkPathConstraints({ command: 'cat <(id)' }, CWD, context).behavior,
    ).toBe('ask')
  })

  test('asks when a redirect target carries shell expansion it cannot resolve', () => {
    const result = checkPathConstraints(
      { command: 'echo x > $HOME/pwned' },
      CWD,
      context,
    )
    expect(askMessage(result)).toContain('Shell expansion')
  })

  // The escalation is the point: a dangerous removal must ask even where the
  // ordinary path check would have allowed it (inside a working directory,
  // under acceptEdits). Using a path OUTSIDE the working directories would
  // prove nothing — the working-directory check would ask on its own.
  test('asks for a dangerous removal the ordinary path check would have allowed', () => {
    const result = checkPathConstraints(
      { command: 'rm -rf /tmp' },
      CWD,
      allowingCwd('acceptEdits'),
    )
    expect(askMessage(result)).toContain('Dangerous rm operation')
  })

  test('asks for a write outside every allowed working directory', () => {
    // `context` has no additional working directories, so /etc is off-limits.
    const result = checkPathConstraints(
      { command: 'mkdir /etc/pwned' },
      CWD,
      context,
    )
    expect(askMessage(result)).toContain('was blocked')
  })

  // The shell expands these, we do not — validating the literal text while bash
  // reads something else is the TOCTOU gap both checks close.
  test('asks for a path carrying shell expansion or a tilde variant', () => {
    const expansion = checkPathConstraints(
      { command: 'cat $HOME/.ssh/id_rsa' },
      CWD,
      context,
    )
    expect(askMessage(expansion)).toContain('Shell expansion')

    const tilde = checkPathConstraints(
      { command: 'cat ~root/.ssh/id_rsa' },
      CWD,
      context,
    )
    expect(askMessage(tilde)).toContain('Tilde expansion')
  })

  // A write inside the working directory is only auto-allowed under acceptEdits.
  test('asks for a write inside the working directory outside acceptEdits mode', () => {
    expect(
      checkPathConstraints({ command: 'mkdir sub' }, CWD, allowingCwd())
        .behavior,
    ).toBe('ask')
  })

  // Paths are resolved against the original cwd, so a `cd` earlier in the
  // compound command makes every resolved write path wrong.
  test('asks for a write in a compound command that also changes directory', () => {
    const allowed = allowingCwd('acceptEdits')
    expect(
      checkPathConstraints({ command: 'mkdir sub' }, CWD, allowed).behavior,
    ).toBe('passthrough')
    const withCd = checkPathConstraints(
      { command: 'mkdir sub' },
      CWD,
      allowed,
      true,
    )
    expect(askMessage(withCd)).toContain('change directories')
  })

  test('passes through a plain read inside an allowed working directory', () => {
    expect(
      checkPathConstraints({ command: 'ls' }, CWD, allowingCwd()).behavior,
    ).toBe('passthrough')
  })

  // The Read tool asking before a .env is worth nothing if `cat .env` reads it
  // without a word: the shell path check is the second gate on the same file.
  test('asks before a shell command reads a .env file', () => {
    for (const command of ['cat .env', 'head -5 .env.local', 'grep KEY prod.env']) {
      const result = checkPathConstraints({ command }, CWD, allowingCwd())
      expect(askMessage(result)).toContain('.env')
      expect(result.decisionReason).toMatchObject({
        type: 'safetyCheck',
        classifierApprovable: false,
      })
    }
  })

  test('a broad Read allow rule does not let cat read a .env', () => {
    const context = {
      ...allowingCwd(),
      alwaysAllowRules: { userSettings: ['Read(//tmp/**)'] },
    }
    expect(checkPathConstraints({ command: 'cat .env' }, CWD, context).behavior).toBe('ask')
  })

  // The shell expands these to a .env the path check never saw: it judged
  // only the glob's base directory.
  test('asks before a glob that could expand to a .env', () => {
    for (const command of ['cat .env*', 'cat .en?', 'head .env.*', 'cat ./*.env', 'grep KEY .env*']) {
      const result = checkPathConstraints({ command }, CWD, allowingCwd())
      expect([command, result.behavior]).toEqual([command, 'ask'])
      expect(result.decisionReason).toMatchObject({ type: 'safetyCheck', classifierApprovable: false })
    }
  })

  test('a bare wildcard names no .env', () => {
    expect(checkPathConstraints({ command: 'ls *' }, CWD, allowingCwd()).behavior).toBe('passthrough')
  })

  // tac is a read-only command with no path check at all, so it read any
  // file, inside the working directories or not.
  test('tac is path-checked like cat', () => {
    expect(checkPathConstraints({ command: 'tac .env' }, CWD, allowingCwd()).behavior).toBe('ask')
    expect(checkPathConstraints({ command: 'tac /etc/hostname' }, CWD, allowingCwd()).behavior).toBe('ask')
    expect(checkPathConstraints({ command: 'tac notes.txt' }, CWD, allowingCwd()).behavior).toBe('passthrough')
  })

  test('the "don\'t ask again" offered for a .env names the file, which the guard honors', () => {
    const result = checkPathConstraints({ command: 'cat .env' }, CWD, allowingCwd())
    if (result.behavior !== 'ask') throw new Error('expected an ask decision')
    expect(result.suggestions).toEqual([
      {
        type: 'addRules',
        rules: [{ toolName: 'Read', ruleContent: '//tmp/.env' }],
        behavior: 'allow',
        destination: 'session',
      },
    ])
  })

  test('reads a .env.example without asking', () => {
    expect(
      checkPathConstraints({ command: 'cat .env.example' }, CWD, allowingCwd())
        .behavior,
    ).toBe('passthrough')
  })

  // acceptEdits so a write inside the working directory would pass: what is
  // being proved is that the redirect TARGET is resolved and checked, not that
  // writes ask in general. The `>>` arm matters on its own — appending was
  // never exercised, and it takes a different branch of the extractor.
  test('asks for a redirect whose target lies outside the working directories', () => {
    const allowed = allowingCwd('acceptEdits')
    expect(
      askMessage(
        checkPathConstraints({ command: 'echo x > /etc/pwned' }, CWD, allowed),
      ),
    ).toContain('was blocked')
    expect(
      askMessage(
        checkPathConstraints({ command: 'echo x >> /etc/pwned' }, CWD, allowed),
      ),
    ).toContain('was blocked')
  })

  // Without stripSafeWrappers (pathValidation.ts:845) the base command reads as
  // `timeout`, which is not path-restricted, so the whole path check is skipped
  // and the removal underneath it is never seen.
  test('unwraps a wrapper before validating the command it hides', () => {
    const result = checkPathConstraints(
      { command: 'timeout 5 rm -rf /etc' },
      CWD,
      allowingCwd('acceptEdits'),
    )
    expect(askMessage(result)).toContain('Dangerous rm operation')
  })
})
