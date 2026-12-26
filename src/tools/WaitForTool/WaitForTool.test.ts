import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'

import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'
import { maxTimeoutS } from 'src/tools/WaitForTool/limits.js'
import {
  detectSleepPoll,
  renderWaitForAdvice,
  renderWaitForRedirect,
  resetWaitForRedirectMemoForTesting,
  shouldRedirectSleepPoll,
} from 'src/tools/WaitForTool/redirect.js'

function makeCtx(abortController = new AbortController()): ToolUseContext {
  return {
    abortController,
    getAppState: () => ({}),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

function allowCtx(allow: string[]): ToolUseContext {
  const toolPermissionContext: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysAllowRules: { cliArg: allow },
  }
  return {
    abortController: new AbortController(),
    options: { isNonInteractiveSession: false },
    getAppState: () => ({ toolPermissionContext }),
  } as unknown as ToolUseContext
}

beforeAll(() => {
  ;(globalThis as unknown as { MACRO: { VERSION: string } }).MACRO = {
    VERSION: 'test',
  }
})

describe('WaitForTool', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'waitfor-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('schema: command + description required, strict, timeout capped', () => {
    expect(WaitForTool.inputSchema.safeParse({ command: 'ls' }).success).toBe(false)
    expect(
      WaitForTool.inputSchema.safeParse({ command: 'ls', description: 'd' }).success,
    ).toBe(true)
    expect(
      WaitForTool.inputSchema.safeParse({ command: 'ls', description: 'd', extra: 1 })
        .success,
    ).toBe(false)
    expect(
      WaitForTool.inputSchema.safeParse({ command: 'ls', description: 'd', timeout_s: 1800 })
        .success,
    ).toBe(true)
    expect(
      WaitForTool.inputSchema.safeParse({ command: 'ls', description: 'd', timeout_s: 1801 })
        .success,
    ).toBe(false)
    expect(WaitForTool.name).toBe('WaitFor')
    expect(WaitForTool.userFacingName()).toBe('Wait')
  })

  test('says what it is waiting for, however the model worded it', () => {
    expect(WaitForTool.getActivityDescription({ description: 'CI on PR 436' })).toBe('Waiting for CI on PR 436')
    expect(WaitForTool.getActivityDescription({ description: 'Wait for the audit agent' })).toBe('Waiting for the audit agent')
    expect(WaitForTool.getActivityDescription(undefined)).toBe('Waiting for output')
  })

  test('the cap is 1800 s, and CLAUDIN_WAITFOR_MAX_TIMEOUT_S moves it', () => {
    const saved = process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S
    try {
      delete process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S
      expect(maxTimeoutS()).toBe(1800)
      process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S = '600'
      expect(maxTimeoutS()).toBe(600)
      for (const junk of ['', '0', 'abc', '-5']) {
        process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S = junk
        expect([junk, maxTimeoutS()]).toEqual([junk, 1800])
      }
    } finally {
      if (saved === undefined) delete process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S
      else process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S = saved
    }
  })

  test('validateInput rejects an invalid until regex', async () => {
    const bad = await WaitForTool.validateInput?.(
      { command: 'ls', description: 'd', until: '(' } as never,
    )
    expect(bad?.result).toBe(false)
    expect(bad?.result === false && bad.message).toStartWith('Invalid `until` regex: ')
    const ok = await WaitForTool.validateInput?.(
      { command: 'ls', description: 'd', until: 'READY' } as never,
    )
    expect(ok?.result).toBe(true)
  })

  test('until: a leading (?s) or (?i) is read as flags, as PCRE and Python spell them', async () => {
    // The census saw this rejected three times, always to wait for CI rows
    // spread over several lines; JavaScript has no global inline flag group.
    const census = await WaitForTool.validateInput?.(
      { command: 'ls', description: 'd', until: '(?s)^(?!.*pending).*(pass|fail)' } as never,
    )
    expect(census?.result).toBe(true)

    const dotAll = await WaitForTool.call(
      { command: "printf 'pass\\nsmoke'", until: '(?s)pass.smoke', interval_s: 0.2, timeout_s: 5, description: 'd' },
      makeCtx(),
    )
    expect(dotAll.data.matched).toBe(true)

    const caseless = await WaitForTool.call(
      { command: 'echo ready', until: '(?i)READY', interval_s: 0.2, timeout_s: 5, description: 'd' },
      makeCtx(),
    )
    expect(caseless.data.matched).toBe(true)
  })

  test('until: `.` stays on one line unless the pattern asks otherwise', async () => {
    // No implicit flags: a pattern written for one line must not start matching
    // across two, which would end a wait early on output it was not waiting for.
    const { data } = await WaitForTool.call(
      { command: "printf 'pass\\nsmoke'", until: 'pass.smoke', interval_s: 0.2, timeout_s: 1, description: 'd' },
      makeCtx(),
    )
    expect(data.matched).toBe(false)
    expect(data.reason).toBe('timeout')
  })

  // 12 of 124 timeouts since 2026-09-01 had the awaited line in their last
  // output: `^` and `$` anchored the whole output, so `^exit \d+` under a test
  // summary waited out 1,200-1,800 s for a suite that ended in ~7 minutes.
  describe('until: ^ and $ anchor lines', () => {
    const wait = (command: string, until: string, timeout_s = 2) =>
      WaitForTool.call({ command, until, interval_s: 0.2, timeout_s, description: 'd' }, makeCtx())

    for (const [name, command, until] of [
      ['fc0b9f01 11-26: an exit line under the summary', "printf 'Ran 19315 tests across 1248 files.\\nexit 0\\n'", '^exit \\d+'],
      ['a status line among others', "printf '200\\nlog line\\n'", '^(200|30\\d|401)$'],
      ['$ before the trailing newline', 'echo READY', 'READY$'],
      ['a pattern spanning lines that ends at a line', "printf 'stream ended\\n❯ \\n  ? for shortcuts\\n'", 'stream ended[\\s\\S]*❯\\s*$'],
      // Whole output, so no `m`: `$` is the end of input, after the newline
      // printf leaves unless the poll matches the output without it.
      ['a whole-output pattern ending in $ over a trailing newline', "printf 'checks: 3 pass\\nall done\\n'", '^(?![\\s\\S]*pending)[\\s\\S]*done$'],
    ] as const) {
      test(name, async () => {
        const { data } = await wait(command, until)
        expect(data.reason).toBe('match')
      })
    }

    describe('what must not change', () => {
      test('the not-busy lookahead still reads the whole output', async () => {
        const until = '^(?![\\s\\S]*(Clauding|esc to interrupt))[\\s\\S]*$'
        const busy = await wait("printf 'Clauding… (esc to interrupt)\\nmore\\nlast\\n'", until, 1)
        expect(busy.data.matched).toBe(false)
        const idle = await wait("printf 'done\\nmore\\n'", until)
        expect(idle.data.matched).toBe(true)
      })

      test('(?s)^(?=…)(?=…) still needs both rows anywhere in the output', async () => {
        const until = '(?s)^(?=.*A=completed)(?=.*B=completed)'
        const one = await wait("printf 'A=completed\\nB=pending\\n'", until, 1)
        expect(one.data.matched).toBe(false)
        const both = await wait("printf 'B=completed\\nA=completed\\n'", until)
        expect(both.data.matched).toBe(true)
      })

      test('^$ still means an empty output', async () => {
        expect((await wait("printf '123\\n\\n456\\n'", '^$', 1)).data.matched).toBe(false)
        expect((await wait('true', '^$')).data.matched).toBe(true)
      })
    })

    test('the until text says how ^ and $ read', () => {
      const shape = WaitForTool.inputSchema.shape as Record<string, { description?: string }>
      expect(shape.until?.description).toContain('match at line breaks')
    })
  })

  test('until: a flag JavaScript does not have is still an invalid regex', async () => {
    const bad = await WaitForTool.validateInput?.(
      { command: 'ls', description: 'd', until: '(?x) READY # spaced' } as never,
    )
    expect(bad?.result).toBe(false)
  })

  test('read-only exactly when its setup and poll only read, so plan mode lets it watch', () => {
    // The census saw a wait on a task's output file refused in plan mode, where
    // the same `tail` through Bash would have run.
    const input = (fields: { command: string; setup?: string }) => ({ description: 'd', ...fields }) as never
    expect(WaitForTool.isReadOnly(input({ command: 'tail -c 400 package.json; ls src' }))).toBe(true)
    expect(WaitForTool.isReadOnly(input({ command: 'rm -f stale.out' }))).toBe(false)
    // The setup runs too, so it counts.
    expect(WaitForTool.isReadOnly(input({ setup: 'rm -f stale.out', command: 'cat package.json' }))).toBe(false)
  })

  test('a wait that only reads runs beside other tools', () => {
    const input = { command: 'tail -c 400 package.json', description: 'd' } as never
    expect(WaitForTool.isConcurrencySafe(input)).toBe(true)
  })

  test('a wait that writes — in its poll or its setup — does not, like Bash', () => {
    // A `tmux send-keys` setup or an `rm` poll ran in parallel with whatever
    // else the response held, while the same command through Bash would wait.
    const input = (fields: { command: string; setup?: string }) => ({ description: 'd', ...fields }) as never
    expect(WaitForTool.isConcurrencySafe(input({ command: 'rm -f stale.out' }))).toBe(false)
    expect(WaitForTool.isConcurrencySafe(input({ setup: 'rm -f stale.out', command: 'cat package.json' }))).toBe(false)
  })

  test('until: returns as soon as a background writer produces the match', async () => {
    const file = join(dir, 'x')
    writeFileSync(file, 'waiting\n')
    const writer = spawn('sh', ['-c', `sleep 1; echo READY >> ${file}`], { stdio: 'ignore' })
    try {
      const { data } = await WaitForTool.call(
        {
          command: `cat ${file}`,
          until: 'READY',
          interval_s: 0.2,
          timeout_s: 15,
          description: 'ready marker',
        },
        makeCtx(),
      )
      expect(data.reason).toBe('match')
      expect(data.matched).toBe(true)
      expect(data.output).toContain('READY')
      expect(data.polls).toBeGreaterThan(1)
      expect(data.elapsedMs).toBeLessThan(10_000)
    } finally {
      writer.kill()
    }
  })

  test('setup runs once before the first poll', async () => {
    const file = join(dir, 'y')
    const { data } = await WaitForTool.call(
      {
        setup: `echo READY > ${file}`,
        command: `cat ${file}`,
        until: 'READY',
        timeout_s: 10,
        description: 'setup then read',
      },
      makeCtx(),
    )
    expect(data.reason).toBe('match')
    expect(data.polls).toBe(1)
  })

  test('settle: returns once the output stops changing', async () => {
    const { data } = await WaitForTool.call(
      {
        command: 'echo stable',
        settle_s: 0.6,
        interval_s: 0.2,
        timeout_s: 10,
        description: 'settle',
      },
      makeCtx(),
    )
    expect(data.reason).toBe('settled')
    expect(data.matched).toBe(false)
    expect(data.output).toContain('stable')
    // The first read opens the stable window and a later identical one closes
    // it, so two is the floor; a third depends on how fast `echo` runs, and a
    // loaded CI runner closed the window on the second poll.
    expect(data.polls).toBeGreaterThanOrEqual(2)
  })

  test('timeout: returns the last output with reason timeout', async () => {
    const { data } = await WaitForTool.call(
      {
        command: 'echo never',
        until: 'READY',
        interval_s: 0.2,
        timeout_s: 1,
        description: 'timeout',
      },
      makeCtx(),
    )
    expect(data.reason).toBe('timeout')
    expect(data.output).toContain('never')
    // The loop stops once less than MIN_POLL_BUDGET_MS (250ms) remains rather
    // than launching a poll exec would kill — so "timeout" lands up to that
    // much early, never with a "Command timed out" line as the output.
    expect(data.elapsedMs).toBeGreaterThanOrEqual(700)
    expect(data.output).not.toContain('Command timed out')
  })

  test('a cap set below the default timeout caps a call that names none', async () => {
    const saved = process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S
    process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S = '1'
    try {
      const { data } = await WaitForTool.call(
        { command: 'echo never', until: 'READY', interval_s: 0.2, description: 'capped' },
        makeCtx(),
      )
      expect(data.reason).toBe('timeout')
      expect(data.elapsedMs).toBeLessThan(5_000)
    } finally {
      if (saved === undefined) delete process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S
      else process.env.CLAUDIN_WAITFOR_MAX_TIMEOUT_S = saved
    }
  })

  test('abort: stops polling and reports aborted', async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 500)
    const { data } = await WaitForTool.call(
      {
        command: 'echo never',
        until: 'READY',
        interval_s: 0.2,
        timeout_s: 30,
        description: 'abort',
      },
      makeCtx(ac),
    )
    expect(data.reason).toBe('aborted')
    expect(data.elapsedMs).toBeLessThan(5_000)
  })

  test('model-facing result is the output followed by one status line', () => {
    const block = WaitForTool.mapToolResultToToolResultBlockParam(
      { output: 'hi\n', matched: true, reason: 'match', elapsedMs: 4200, polls: 5 },
      'u1',
    )
    expect(block.content).toBe('hi\n[WaitFor: match after 4.2s, 5 polls]')
  })

  test('the status names a non-zero exit of the last poll, and the renderer sees it', () => {
    const data = { output: 'err\n', matched: false, reason: 'timeout' as const, elapsedMs: 2000, polls: 9, exitCode: 7 }
    const block = WaitForTool.mapToolResultToToolResultBlockParam(data, 'u1')
    expect(block.content).toBe('err\n[WaitFor: timeout after 2.0s, 9 polls, last poll exited 7]')
    expect(WaitForTool.outputSchema!.parse(data)).toEqual(data)
    // An exit 0 is not news.
    const ok = WaitForTool.mapToolResultToToolResultBlockParam({ ...data, exitCode: 0 }, 'u1')
    expect(ok.content).toBe('err\n[WaitFor: timeout after 2.0s, 9 polls]')
  })

  test('a result saved before exitCode existed still parses', () => {
    const old = { output: 'x', matched: true, reason: 'match', elapsedMs: 1, polls: 1 }
    expect(WaitForTool.outputSchema!.safeParse(old).success).toBe(true)
  })

  describe('failing: a poll that cannot succeed', () => {
    const wait = (command: string, extra: Record<string, unknown> = {}) =>
      WaitForTool.call(
        { command, until: '^ok', interval_s: 0.2, timeout_s: 2, description: 'd', ...extra } as never,
        makeCtx(),
      )
    // For the tests that end on a poll count. Three polls took up to 2.4 s on
    // a CI runner, so the 2 s default fits only the tests that expect the
    // timeout; a passing test ends at its count and never waits this out.
    const COUNTED = { timeout_s: 6 }

    for (const [name, error] of [
      ['bash syntax error', "bash: -c: line 1: syntax error near unexpected token `)'"],
      ['missing binary', 'bash: line 1: ghh: command not found'],
      ['unknown flag', 'unknown flag: --jsonn'],
      ['unknown command', 'unknown command "rnu" for "gh"'],
      ['jq on the wrong shape', 'jq: error (at <stdin>:0): Cannot iterate over number (1)'],
      ['jq index', 'jq: error (at <stdin>:0): Cannot index string with "status"'],
      ['jq type error, jq wording', 'jq: error (at <stdin>:1): number (1) cannot be matched, as it is not a string'],
      ['jq type error, gojq wording', 'test("success") cannot be applied to: number (1)'],
    ] as const) {
      test(`${name}: ends after three identical failures`, async () => {
        const { data } = await wait(`echo '${error.replaceAll("'", "'\\''")}' >&2; exit 1`, COUNTED)
        expect(data.reason).toBe('failing')
        expect(data.polls).toBe(3)
        expect(data.exitCode).toBe(1)
        expect(data.output).toContain(error)
      }, 10_000)
    }

    test('a missing file keeps polling: the log may appear', async () => {
      const { data } = await wait(`cat ${join(dir, 'not-yet.log')}`)
      expect(data.reason).toBe('timeout')
      expect(data.output).toContain('No such file or directory')
      expect(data.exitCode).toBe(1)
    }, 10_000)

    test('iterating a null keeps polling: the field may be filled in', async () => {
      const { data } = await wait(`echo 'jq: error (at <stdin>:0): Cannot iterate over null (null)' >&2; exit 5`)
      expect(data.reason).toBe('timeout')
      expect(data.exitCode).toBe(5)
    }, 10_000)

    // `.conclusion | test("success")` while the run is still going: the field
    // is null until it is filled in. `requires string inputs` cannot tell a
    // null from a wrong type, so it never ends a wait.
    for (const [name, error] of [
      ['a string function on a null, jq wording', 'jq: error (at <stdin>:1): null (null) cannot be matched, as it is not a string'],
      ['a string function on a null, gojq wording', 'test("success") cannot be applied to: null (null)'],
      ["jq's startswith on a non-string", 'jq: error (at <stdin>:1): startswith() requires string inputs'],
    ] as const) {
      test(`${name} keeps polling`, async () => {
        const { data } = await wait(`echo '${error}' >&2; exit 5`)
        expect(data.reason).toBe('timeout')
        expect(data.exitCode).toBe(5)
      }, 10_000)
    }

    // A counter file lets a poll know how many came before it.
    const nthPoll = (file: string) => `n=$(cat ${file} 2>/dev/null || echo 0); echo $((n+1)) > ${file}`

    test('two identical failures are not yet failing: the third poll may still answer', async () => {
      const count = join(dir, 'count')
      const { data } = await wait(
        `${nthPoll(count)}; if [ "$n" -ge 2 ]; then echo ok; else echo 'unknown flag: --x' >&2; exit 1; fi`,
        COUNTED,
      )
      expect(data.reason).toBe('match')
      expect(data.polls).toBe(3)
    }, 10_000)

    test("a command's own exit 143 is a failure like any other, not a timeout", async () => {
      // Only a poll ShellCommand killed for its timeout is headed "Command
      // timed out", which keeps it from matching the next poll. A script that
      // exits 143 itself gets no such line since exit codes stopped standing
      // for our own kills, so its three identical polls end the wait.
      const count = join(dir, 'count')
      const { data } = await wait(
        `${nthPoll(count)}; echo 'unknown flag: --x' >&2; if [ "$n" -eq 0 ]; then exit 143; fi; exit 1`,
        COUNTED,
      )
      expect(data.reason).toBe('failing')
      expect(data.polls).toBe(3)
    }, 10_000)

    test('a permanent-looking error whose output changes is not the same failure', async () => {
      const { data } = await wait(`echo "unknown flag: --x $(date +%s%N)" >&2; exit 1`)
      expect(data.reason).toBe('timeout')
    }, 10_000)

    test('a permanent-looking error with exit 0 is output, not a failure', async () => {
      const { data } = await wait(`echo 'unknown flag: --x'`)
      expect(data.reason).toBe('timeout')
      expect(data.exitCode).toBe(0)
    }, 10_000)

    test('settle mode ends as failing too', async () => {
      const { data } = await wait(`echo 'ghh: command not found' >&2; exit 127`, {
        until: undefined,
        settle_s: 10,
        ...COUNTED,
      })
      expect(data.reason).toBe('failing')
      expect(data.exitCode).toBe(127)
    }, 10_000)
  })

  // bashToolHasPermission answers `updatedInput: { command }` and the harness
  // applies updatedInput verbatim, so passing it through replaced the whole
  // input before call(): until/settle_s/interval_s/timeout_s vanished and every
  // wait "settled after 3.1s", whatever it was asked for.
  test('on allow it hands back its own input, never the Bash-shaped one', async () => {
    const input = {
      setup: 'echo go',
      command: 'echo stable',
      until: 'NEVER_MATCHES',
      settle_s: 5,
      interval_s: 0.5,
      timeout_s: 8,
      description: 'd',
    }
    const result = await WaitForTool.checkPermissions(input, allowCtx(['Bash(echo:*)']))
    expect(result.behavior).toBe('allow')
    if (result.behavior === 'allow') {
      expect(result.updatedInput).toBe(input)
    }
  })

  // The matcher is permissive by construction: the per-subcommand version it
  // used to build needed argv from a parser that has never produced a tree, and
  // matching.ts treats a MISSING matcher as "no match" — so returning true is
  // what keeps an `if`-conditioned hook firing at all.
  test('permission matcher matches every if condition', async () => {
    const matches = await WaitForTool.preparePermissionMatcher?.({
      setup: 'tmux send-keys -t s Enter',
      command: 'tmux capture-pane -t s -p',
      description: 'd',
    } as never)
    expect(matches?.('tmux send-keys:*')).toBe(true)
    expect(matches?.('tmux capture-pane:*')).toBe(true)
    expect(matches?.('rm:*')).toBe(true)
  })
})

describe('sleep-poll redirect', () => {
  beforeEach(() => resetWaitForRedirectMemoForTesting())

  test('leading sleep followed by a check is a poll', () => {
    expect(detectSleepPoll('sleep 5; tmux capture-pane -t s -p | tail -30')).toEqual({
      secs: 5,
      setup: '',
      command: 'tmux capture-pane -t s -p | tail -30',
    })
  })

  test('mid-chain sleep splits into setup and command, keeping pipes', () => {
    expect(
      detectSleepPoll('tmux send-keys -t s Enter && sleep 8 && tmux capture-pane -t s -p | tail -25'),
    ).toEqual({
      secs: 8,
      setup: 'tmux send-keys -t s Enter',
      command: 'tmux capture-pane -t s -p | tail -25',
    })
  })

  test('standalone, short, fractional and nested sleeps are not polls', () => {
    expect(detectSleepPoll('sleep 20')).toBeNull()
    expect(detectSleepPoll('sleep 1; cat f')).toBeNull()
    expect(detectSleepPoll('sleep 0.5 && cat f')).toBeNull()
    expect(detectSleepPoll('for i in 1 2 3; do sleep 2; cat f; done')).toBeNull()
    expect(detectSleepPoll('cat f | sleep 5')).toBeNull()
  })

  // Census 12-07..25: 156 of 193 notes cut a loop in two and suggested
  // `"command":"done; ls …"`. `do sleep 2` above is one segment, so it never
  // reached the split; a sleep further down the body is a segment of its own.
  test.each([
    ['a retry loop', 'for i in 1 2 3; do go build ./... && break; sleep 10; done; tail -5 build.log'],
    ['a loop in a subshell', '(for i in 1 2 3; do uv sync && break; sleep 5; done); wc -l uv.log'],
    ['a function body', 'retry() { for i in 1 2; do "$@" && return 0; sleep 6; done; return 1; }; retry gh pr view'],
    ['an if branch', 'if test -f pid; then stop; sleep 3; rm pid; fi'],
    ['a case arm', 'case $1 in up) start; sleep 3; probe;; esac'],
    ['a subshell', '(start; sleep 5; probe); wc -l out.log'],
    ['a group', '{ start; sleep 5; probe; }; wc -l out.log'],
    ['a loop after a background job', '( make test ) > t.log 2>&1 &\nfor i in 1 2 3; do curl -sf :80 && break; sleep 5; done; cat t.log'],
    ['a loop that ends on the next line', 'for i in 1 2; do a && break; sleep 5;\ndone; cat log'],
    ['a loop whose end a comment hides', 'for i in 1 2; do a && break; sleep 5; # again\ndone; cat log'],
  ])('a sleep inside %s is not a poll', (_where, command) => {
    expect(detectSleepPoll(command)).toBeNull()
  })

  test('a whole block on either side of the sleep is still a poll', () => {
    expect(detectSleepPoll('sleep 5; for f in a b; do cat $f; done')).toEqual({
      secs: 5,
      setup: '',
      command: 'for f in a b; do cat $f; done',
    })
    expect(detectSleepPoll('for i in 1 2; do make $i; done; sleep 5; echo $(cat log)')).toEqual({
      secs: 5,
      setup: 'for i in 1 2; do make $i; done',
      command: 'echo $(cat log)',
    })
  })

  // The split used to look for the first sleep in the text.
  test.each([
    ['one inside quotes', "tmux send-keys -t w 'make; sleep 5; make test' Enter", 20, 'cat log'],
    ['one in a loop', 'for i in 1 2; do a && break; sleep 3; done', 10, 'cat log'],
    ['a short one in a loop', 'for i in 1 2; do curl x; sleep 1; done', 10, 'cat log | tail -5'],
    ['a short one just before', 'start; sleep 1', 4, 'cat log'],
  ])('the split is made at the sleep that polls, not at %s', (_which, setup, secs, command) => {
    expect(detectSleepPoll(`${setup}; sleep ${secs}; ${command}`)).toEqual({ secs, setup, command })
  })

  test('a block inside a block after the sleep is still a poll', () => {
    for (const command of ['for r in a b; do if t $r; then e; fi; done', '{ if t; then e; fi; }', 'if ! { a; }; then b; fi']) {
      expect(detectSleepPoll(`sleep 30; ${command}`)).toEqual({ secs: 30, setup: '', command })
    }
  })

  test('refusal is one-shot: the identical resend runs', () => {
    const cmd = 'sleep 5; cat /tmp/out'
    expect(shouldRedirectSleepPoll(cmd)).toBe(true)
    expect(shouldRedirectSleepPoll(cmd)).toBe(false)
  })

  test('refusal text hands back the exact WaitFor call', () => {
    const text = renderWaitForRedirect({
      secs: 8,
      setup: 'tmux send-keys -t s Enter',
      command: 'tmux capture-pane -t s -p',
    })
    expect(text).toContain('Blocked: sleep 8 followed by a check')
    expect(text).toContain(
      'WaitFor({"setup":"tmux send-keys -t s Enter","command":"tmux capture-pane -t s -p","until":"<regex you are waiting for>","timeout_s":48,"description":"<what you wait for, 3-5 words>"})',
    )
    expect(text).toContain('Re-send this exact command')
  })

  test('the call the redirect and the advice hand back validates, under the cap', () => {
    const callOf = (text: string) => JSON.parse(/WaitFor\((\{.*\})\)/.exec(text)![1]!)
    for (const poll of [{ secs: 8, setup: '', command: 'cat /tmp/out' }, { secs: 900, setup: 'make', command: 'tail -3 log' }]) {
      for (const text of [renderWaitForRedirect(poll), renderWaitForAdvice(poll)]) {
        const parsed = WaitForTool.inputSchema.safeParse(callOf(text))
        expect([text, parsed.success]).toEqual([text, true])
      }
    }
  })
})
