// Reads that went to the auto-mode classifier, or to a prompt, though they only
// read inside the project (census 2026-12-25..31). A `census 12-31` test is red
// on main; a `control` holds today and must keep holding.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { hasShell, inSubshell, seededDraws, SHELLS } from 'src/platform/bash/__testutils__/realShells.js'
import { bashToolHasPermission, commandHasAnyCd } from 'src/tools/BashTool/bashPermissions.js'
import { explicitRuleDecision } from 'src/tools/BashTool/bashPermissions/gates.js'
import { bashCommandIsSafe_DEPRECATED } from 'src/tools/BashTool/bashSecurity.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { checkPathConstraints } from 'src/tools/BashTool/pathValidation.js'
import { checkReadOnlyConstraints, isCommandSafeViaFlagParsing } from 'src/tools/BashTool/readOnlyValidation.js'
import {
  makePermissionContext,
  makeToolUseContext,
  overrideSandbox,
  type PermissionRules,
  resetPermissionState,
  stubMacroVersion,
} from 'src/tools/BashTool/__testutils__/permissionContext.js'

beforeEach(() => {
  stubMacroVersion()
  overrideSandbox({ isSandboxingEnabled: () => false })
})
afterEach(() => resetPermissionState())

const decide = (command: string, rules: PermissionRules = {}) =>
  bashToolHasPermission({ command }, makeToolUseContext(makePermissionContext(rules)))
const readOnly = (command: string): boolean =>
  checkReadOnlyConstraints({ command }, commandHasAnyCd(command)).behavior === 'allow'
const HERE = process.cwd()

describe('a read that names its directory in a variable is judged by the path it reads', () => {
  test.each([
    ['a relative directory', 'S=src/tools; cat $S/tools.ts'],
    ['a full path, in quotes and out', `S=${HERE}/src/tools; sed -n 1,5p $S/tools.ts; echo ---; head -3 "$S/Tool.ts"`],
    ['one built from another', 'S=src; W=$S/tools; grep -n import "${W}/tools.ts" | head -5'],
    ['a directory it lists', 'D=src/tools && ls $D | head -3'],
  ])('census 12-31: allowed inside the project: %s', async (_, command) => {
    const decision = await decide(command)
    expect(decision.behavior).toBe('allow')
    // What runs is what was sent.
    expect(decision.behavior === 'allow' && decision.updatedInput).toEqual({ command })
  })

  test('census 12-31: it counts as a read, so it runs beside others', () => {
    expect(BashTool.isReadOnly({ command: 'S=src/tools; cat $S/tools.ts' })).toBe(true)
  })

  test('census 12-31: so does one that says where its errors go', async () => {
    for (const errors of ['2>/dev/null', '>/dev/null 2>&1', '2>&1']) {
      const command = `cat src/nothing ${errors}; ls src/tools`
      expect([command, BashTool.isReadOnly({ command })]).toEqual([command, true])
    }
    expect((await decide('S=src; cat $S/nothing 2>/dev/null; ls $S/tools')).behavior).toBe('allow')
  })

  test('census 12-31: a rule that denies the path holds', async () => {
    const rules = { deny: [`Read(/${HERE}/src/tools/**)`] }
    expect((await decide('cat src/tools/tools.ts', rules)).behavior).toBe('deny')
    expect((await decide('S=src/tools; cat $S/tools.ts', rules)).behavior).toBe('deny')
  })

  test('census 12-31: so does the guard on a .env, which no classifier may lift', async () => {
    const decision = await decide('S=src; cat $S/.env')
    expect(decision.behavior).toBe('ask')
    expect(decision.decisionReason).toMatchObject({ type: 'safetyCheck', classifierApprovable: false })
  })

  test.each([
    ['outside the project', 'S=/etc; cat $S/hosts'],
    ['a write', 'S=src/tools; rm $S/tools.ts'],
    ['a redirect', 'S=src/tools; echo x > $S/tools.ts'],
    ['a value the shell works out', 'S=$(rm -rf x); cat $S/a.ts'],
    ['a value with a glob', 'S=/*; cat $S/hosts'],
    ['its last value outside', 'S=src; S=/etc; cat $S/hosts'],
    ['bound again further on', 'S=src; ls $S; S=/etc; cat $S/hosts'],
    ['bound by nothing: that is no blank to the shell', '\u00a0S=src; cat $S/etc/hosts'],
    ['another variable to zsh', 'S=src; cat $Sé/etc/hosts'],
    ['bound in a shell of its own', 'S=src && ls src & cat $S/etc/hosts'],
    ['a name the shell uses', 'IFS=/; cat src/tools/tools.ts'],
    ['a name a program reads', 'GIT_DIR=/tmp/evil; git status'],
    ['PATH', 'PATH=/tmp/evil; ls src'],
  ])('control: not allowed: %s', async (_, command) => {
    expect((await decide(command)).behavior).not.toBe('allow')
  })

  // Only a read is judged by its path: whoever allowed `npm run` saw the script in it.
  test('control: what does more than read waits as sent, though a rule allows it by its path', async () => {
    const allow = ['Bash(npm run build:*)']
    expect((await decide('npm run build', { allow })).behavior).toBe('allow')
    expect((await decide('S=build; npm run $S', { allow })).behavior).not.toBe('allow')
  })

  test.each(['Bash(S=src/tools; cat $S/tools.ts)', 'Bash(S=*)', 'Bash(S=src/tools:*)', 'Bash(cat $S/*)', 'Bash(cat:*)'])(
    'control: a rule about the command as sent still asks: %s',
    async rule => {
      expect((await decide('S=src/tools; cat $S/tools.ts', { ask: [rule] })).behavior).toBe('ask')
    },
  )
})

describe('what the rules say of a command as sent, whole and step by step', () => {
  const command = 'S=src/tools; cat $S/tools.ts'
  const exact = [`Bash(${command})`]
  test.each<[string, PermissionRules, string | undefined]>([
    ['nothing', {}, undefined],
    ['nothing, with rules for others', { deny: ['Bash(rm:*)'], ask: ['Bash(cat src/tools/tools.ts)'] }, undefined],
    ['a deny of its exact text', { deny: exact }, 'deny'],
    ['a deny of one step, over an ask of its exact text', { deny: ['Bash(cat:*)'], ask: exact }, 'deny'],
    ['an ask of its exact text', { ask: exact }, 'ask'],
    ['an ask of one step', { ask: ['Bash(cat:*)'] }, 'ask'],
  ])('%s', (_, rules, behavior) => {
    expect(explicitRuleDecision({ command }, makePermissionContext(rules))?.behavior).toBe(behavior as never)
  })
})

describe('what looked like more than a read', () => {
  test.each([
    ['a bracket inside quotes', 'grep -n "foo(" src/tools/tools.ts; ls src/tools'],
    ['one inside single quotes', "grep -n 'a[0' src/tools/tools.ts && ls src/tools"],
    ['one escaped in there', 'grep -nE "foo\\(" src/tools/tools.ts; ls src/tools'],
    ['stderr thrown away after a cd', 'cd src && ls nothing 2>/dev/null; ls'],
    ['a `$` that ends a pattern', "grep -n 'foo$' src/tools/tools.ts"],
    ['one that ends a branch of it', 'grep -nE "^(foo|bar$)" src/tools/tools.ts'],
  ])('census 12-31: allowed: %s', async (_, command) => {
    expect((await decide(command)).behavior).toBe('allow')
  })

  // Each on the check it is about: the whole decision refuses most of these for
  // a second reason, and a test of that alone stays green with the check gone.
  test('control: a bracket or a quote left open outside quotes is still ambiguous', () => {
    for (const command of ['echo {a; ls', 'echo a]; ls', 'echo "hi;ls | cat']) {
      expect([command, bashCommandIsSafe_DEPRECATED(command).behavior]).toEqual([command, 'ask'])
    }
  })

  test('control: a file whose name starts like /dev/null is a file', () => {
    for (const command of ['ls > /dev/nullo', 'ls 2>/dev/nullo; ls', 'ls 2>/dev/null>x']) {
      expect([command, readOnly(command)]).toEqual([command, false])
    }
  })

  test('control: a write after a cd still asks, one to /dev/null before it or not', () => {
    for (const command of ['cd src && echo hi > x.ts', 'cd src && ls >/dev/null; echo a > b']) {
      const { behavior, decisionReason } = checkPathConstraints({ command }, HERE, makePermissionContext(), true)
      expect([command, behavior]).toEqual([command, 'ask'])
      expect(decisionReason).toMatchObject({ reason: expect.stringContaining('cd with output redirection') })
    }
  })

  test('control: a `$` the shell expands is no end of a pattern', () => {
    for (const command of ['grep -n "foo$HOME" a.ts', 'grep -n "$S" a.ts', 'grep -n "a${b}" a.ts', 'grep -n a$(b) a.ts']) {
      expect([command, isCommandSafeViaFlagParsing(command)]).toEqual([command, false])
    }
  })
})

describe('control: nothing the read-only check allows runs a command it did not see', () => {
  // `evil` is on no allowlist: a command allowed as a read that still runs it
  // in a real shell got past the check.
  const HEADS = ['echo ', 'grep x ', 'cat f ', 'ls ', 'S=/a; echo ', 'S=evil; echo ', 'S=a;W=$S/b; cat ']
  const PIECES = [
    'a', 'evil', 'evil', ' ', ' ', ';', '; ', ' && ', ' || ', ' | ', '\n', ' & ', "'", '"', '\\', '(', ')', '{', '}', '[', ']',
    '$', '$S', '${S}', '`', ' #', '<', '>', ' 2>/dev/null', '2>/dev/null;', '2>&1;', "'foo('", '"foo("', "'{x'", '"foo$"',
    '"$S/x"', "';evil'", '";evil"', ' evil ', '{"hi":"hi;evil"}',
  ]
  const { pick, times } = seededDraws(20261231)

  test('40,000 random commands around a canary', () => {
    const allowed = new Set<string>()
    for (let i = 0; i < 40_000; i++) {
      const command = pick(HEADS) + times(12, () => pick(PIECES)).join('')
      if (command.includes('evil') && readOnly(command)) allowed.add(command)
    }
    expect(allowed.size).toBeGreaterThan(80)
    const dir = mkdtempSync(join(tmpdir(), 'canary-'))
    try {
      for (const [name, ...flags] of SHELLS) {
        if (!hasShell(name)) continue
        const script = [...allowed].map(c => `${inSubshell(c)} </dev/null`).join('\n')
        const { stderr } = spawnSync(name, [...flags, '-c', `evil() { echo PWNED >&2; }\n${script}`], { cwd: dir, encoding: 'utf8' })
        expect(stderr).not.toContain('PWNED')
      }
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('control: nothing the decision allows reads a file it was not judged by', () => {
  // With `src` for `$S`, `$S/tmp/…/secret` is a file of the project. Where the
  // shell finds nothing in `$S`, the same text is the secret's full path.
  const BLANKS = ['', '', '', '', '', ' ', '\n', '\u00a0', '\ufeff', '\r', '\\\n']
  const SEPARATORS = ['; ', '; ', '; ', ' && ', ' && ', ' && ', '\n', ' & ', ' || ', ' | ', ' ', ';\u00a0', '\r\n', ' # ']
  const USES = ['$S', '$S', '$S', '${S}', '${S}', '"$S"', '"$S"', "'$S'", '\\$S', '$S:h', '$S[1]', '$Sé', '$S\u00a0', '$$S', '$x$S', '~$S', '$S{,}', '${S%%*}', '"$(echo $S)"']
  const BESIDE = ['ls src', 'ls src', 'echo hi', 'echo hi', 'true', 'read S', 'S=', 'unset S', 'cd src', "for S in ''; do pwd; done", '(S=)']
  const { pick, times } = seededDraws(20261231)

  test('6,000 random reads around a secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-'))
    const secret = join(dir, 'secret')
    writeFileSync(secret, 'PWNED\n')
    try {
      const allowed = new Set<string>()
      for (let i = 0; i < 6_000; i++) {
        const steps = times(3, () => (pick([true, false]) ? `cat ${pick(USES)}${secret}` : pick(BESIDE)))
        const command = `${pick(BLANKS)}S=src${pick(SEPARATORS)}${steps.join(pick(['; ', ' && ', ' & ', ' | ']))}`
        if (command.includes('cat') && (await decide(command)).behavior === 'allow') allowed.add(command)
      }
      expect(allowed.size).toBeGreaterThan(100)
      for (const [name, ...flags] of SHELLS) {
        if (!hasShell(name)) continue
        const script = [...allowed].map(c => `${inSubshell(c)} </dev/null`).join('\n')
        expect(spawnSync(name, [...flags, '-c', script], { encoding: 'utf8' }).stdout).not.toContain('PWNED')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
