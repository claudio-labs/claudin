// Cover for powershellPermissions.ts — the PowerShell permission flow, pinned
// ahead of the slice-ownership refactor. Two layers:
//
//  - the rule matcher (exact / prefix / wildcard rules, deny / ask / allow,
//    alias and module-prefix canonicalization), driven through the exported
//    powershellToolCheckExactMatchPermission / powershellToolCheckPermission;
//  - the full decision, driven the way the tool runner drives it:
//    PowerShellTool.checkPermissions → parsePowerShellCommand →
//    powershellToolHasPermission → readOnlyValidation / pathValidation /
//    modeValidation, all real.
//
// The AST is real too: __testutils__/fakePwsh.ts (astFixtures) answers the
// parser's pwsh spawn with what a real pwsh 7.4 printed for that exact command
// (__fixtures__/ast/, captured by scripts/codegen/capture-powershell-ast.ts).
// Every command runs with a temp dir as cwd and as the only extra working
// directory, so paths resolve the same on any machine.
//
// What this cannot reach: the parse-failed fallback inside
// getSubCommandsForPermissionCheck (powershellToolHasPermission returns on an
// invalid parse before calling it); extractCommandName's blank-command return
// (every caller passes a non-blank command); a deny or ask from the step-5
// per-command re-check (the step-4 sub-command scan sees the same rules
// first); and the "output-formatting cmdlets with script blocks" ask — a
// script block reaches it only as an argument, and every path that lets such a
// command through the step-5 loop (allow rule, allowlist, acceptEdits) refuses
// a script-block argument first.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { permissionRuleValueToString } from 'src/permissions/permissionRuleParser.js'
import type { PermissionResult } from 'src/permissions/PermissionResult.js'
import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import * as platform from 'src/shared/proc/platform.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import type { ToolPermissionContext } from 'src/tools/Tool.js'
import { getEmptyToolPermissionContext } from 'src/tools/Tool.js'
import {
  powershellPermissionRule,
  powershellToolCheckExactMatchPermission,
  powershellToolCheckPermission,
} from 'src/tools/PowerShellTool/powershellPermissions.js'
import { PowerShellTool } from 'src/tools/PowerShellTool/PowerShellTool.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { CAPTURE_SCRIPT, loadAstFixtures } from 'src/tools/PowerShellTool/__testutils__/astFixtures.js'
import {
  type FakePwsh,
  installFakePwsh,
  makeContext,
  makeStateHarness,
} from 'src/tools/PowerShellTool/__testutils__/fakePwsh.js'

// `MACRO` is replaced at build time and absent under the test runner; a read
// outside the working directories reaches getBundledSkillsRoot, which reads
// MACRO.VERSION. Same values as pathValidation.test.ts.
const globals = globalThis as Record<string, unknown>
const MACRO_WAS_DEFINED = globals.MACRO !== undefined
if (!MACRO_WAS_DEFINED) {
  globals.MACRO = {
    VERSION: '99.0.0',
    DISPLAY_VERSION: '0.0.0-test',
    BUILD_TIME: '1970-01-01T00:00:00.000Z',
    ISSUES_EXPLAINER: 'report the issue',
    PACKAGE_URL: '@claudiolabs/claudin',
    NATIVE_PACKAGE_URL: undefined,
  }
}

const DENIED = (command: string) => `Permission to use PowerShell with command ${command} has been denied.`

let fake: FakePwsh | undefined
const spies: Array<{ mockRestore: () => void }> = []
let DIR = ''
let BARE_REPO = ''
let configDir = ''
let priorConfigDir: string | undefined

beforeAll(() => {
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), 'pwsh-perm-config-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  getProjectDir.cache.clear?.()
  DIR = realpathSync(mkdtempSync(join(tmpdir(), 'pwsh-perm-')))
  mkdirSync(join(DIR, 'src'))
  // A directory git would treat as a bare repository: HEAD, objects/ and
  // refs/ in the cwd and no .git/HEAD.
  BARE_REPO = join(DIR, 'bare')
  mkdirSync(join(BARE_REPO, 'objects'), { recursive: true })
  mkdirSync(join(BARE_REPO, 'refs'))
  writeFileSync(join(BARE_REPO, 'HEAD'), 'ref: refs/heads/main\n')
  fake = installFakePwsh({ astFixtures: true })
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

afterAll(() => {
  fake?.restore()
  fake = undefined
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  getProjectDir.cache.clear?.()
  rmSync(configDir, { recursive: true, force: true })
  rmSync(DIR, { recursive: true, force: true })
  if (!MACRO_WAS_DEFINED) delete globals.MACRO
})

/** UNC paths are only a hazard on Windows; containsVulnerableUncPath says so. */
function onWindows(): void {
  spies.push(spyOn(platform, 'getPlatform').mockReturnValue('windows'))
}

type Rules = {
  allow?: string[]
  deny?: string[]
  ask?: string[]
  mode?: ToolPermissionContext['mode']
}

function ruleString(content: string): string {
  return permissionRuleValueToString({ toolName: POWERSHELL_TOOL_NAME, ruleContent: content })
}

function permissionContext(rules: Rules = {}): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    mode: rules.mode ?? 'default',
    additionalWorkingDirectories: new Map([[DIR, { path: DIR, source: 'session' as const }]]),
    alwaysAllowRules: { cliArg: (rules.allow ?? []).map(ruleString) },
    alwaysDenyRules: { cliArg: (rules.deny ?? []).map(ruleString) },
    alwaysAskRules: { cliArg: (rules.ask ?? []).map(ruleString) },
  }
}

/** The tool's own permission check, with the temp dir (or `cwd`) as cwd. */
async function check(command: string, rules: Rules = {}, cwd = DIR): Promise<PermissionResult> {
  if (command.trim() !== '' && !loadAstFixtures().has(command)) {
    throw new Error(`no captured AST for ${JSON.stringify(command)}; add it to ${CAPTURE_SCRIPT} and re-run it`)
  }
  const harness = makeStateHarness()
  harness.setAppState(prev => ({ ...prev, toolPermissionContext: permissionContext(rules) }))
  const result = await runWithCwdOverride(cwd, () =>
    PowerShellTool.checkPermissions({ command } as never, makeContext(harness)),
  )
  expect(fake?.parseMisses).toEqual([])
  return result
}

type Outcome = { behavior: PermissionResult['behavior']; reason: string | undefined }

/**
 * Behavior plus what decided it: `deny:<rule>` / `ask:<rule>` / `allow:<rule>`
 * for a rule, `mode:<mode>`, the `other` reason text, or else the message.
 */
function outcome(result: PermissionResult): Outcome {
  const d = result.decisionReason
  let reason: string | undefined
  if (d?.type === 'rule') reason = `${d.rule.ruleBehavior}:${d.rule.ruleValue.ruleContent}`
  else if (d?.type === 'mode') reason = `mode:${d.mode}`
  else if (d?.type === 'other') reason = d.reason
  else reason = 'message' in result ? result.message : undefined
  return { behavior: result.behavior, reason }
}

async function decide(command: string, rules: Rules = {}, cwd = DIR): Promise<Outcome> {
  return outcome(await check(command, rules, cwd))
}

/** The rule contents a result suggests saving. */
function suggested(result: PermissionResult): string[] {
  const suggestions = 'suggestions' in result ? (result.suggestions ?? []) : []
  return suggestions.flatMap(s => ('rules' in s ? s.rules.map(r => r.ruleContent ?? '') : []))
}

describe('powershellPermissionRule', () => {
  test('parses the three rule shapes', () => {
    expect(powershellPermissionRule('Get-Process')).toEqual({ type: 'exact', command: 'Get-Process' })
    expect(powershellPermissionRule('Get-Process:*')).toEqual({ type: 'prefix', prefix: 'Get-Process' })
    expect(powershellPermissionRule('Remove-Item * -Force')).toEqual({
      type: 'wildcard',
      pattern: 'Remove-Item * -Force',
    })
  })
})

describe('rule matching — exact mode', () => {
  const exact = (command: string, rules: Rules) =>
    outcome(powershellToolCheckExactMatchPermission({ command }, permissionContext(rules)))

  test('deny beats ask beats allow, matched case-insensitively', () => {
    const rules = { deny: ['stop-process -name a'], ask: ['Stop-Process -Name a'], allow: ['Stop-Process -Name a'] }
    const denied = powershellToolCheckExactMatchPermission({ command: ' Stop-Process -Name a ' }, permissionContext(rules))
    expect(denied.behavior).toBe('deny')
    expect('message' in denied ? denied.message : '').toBe(DENIED('Stop-Process -Name a'))
    expect(exact('Stop-Process -Name a', { ask: rules.ask, allow: rules.allow })).toEqual({
      behavior: 'ask',
      reason: 'ask:Stop-Process -Name a',
    })
    expect(exact('Stop-Process -Name a', { allow: rules.allow })).toEqual({
      behavior: 'allow',
      reason: 'allow:Stop-Process -Name a',
    })
  })

  test('a prefix rule matches only its bare prefix; a wildcard never matches', () => {
    expect(exact('Get-Process', { allow: ['Get-Process:*'] }).behavior).toBe('allow')
    expect(exact('Get-Process -Id 1', { allow: ['Get-Process:*'] }).behavior).toBe('passthrough')
    expect(exact('Remove-Item ./a -Force', { deny: ['Remove-Item * -Force'] }).behavior).toBe('passthrough')
  })

  test('an alias on either side resolves to the same cmdlet', () => {
    expect(exact('Remove-Item ./build/out.txt', { deny: ['rm ./build/out.txt'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:rm ./build/out.txt',
    })
    expect(exact('rm ./x', { deny: ['Remove-Item ./x:*'] })).toEqual({ behavior: 'deny', reason: 'deny:Remove-Item ./x:*' })
    expect(exact('Remove-Item ./x', { deny: ['rm ./x:*'] })).toEqual({ behavior: 'deny', reason: 'deny:rm ./x:*' })
    expect(exact('Remove-Item ./y', { deny: ['rm ./x'] }).behavior).toBe('passthrough')
    expect(exact('Remove-Item ./y', { deny: ['rm ./x:*'] }).behavior).toBe('passthrough')
  })

  test('no rule passes through with an exact-command suggestion, unless the command cannot round-trip', () => {
    const plain = powershellToolCheckExactMatchPermission({ command: 'Stop-Process -Name a' }, permissionContext())
    expect(outcome(plain)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(plain)).toEqual(['Stop-Process -Name a'])
    const glob = powershellToolCheckExactMatchPermission({ command: 'Remove-Item ./*.tmp' }, permissionContext())
    expect(suggested(glob)).toEqual([])
    const multiLine = powershellToolCheckExactMatchPermission({ command: 'Get-Date\nGet-Process' }, permissionContext())
    expect(suggested(multiLine)).toEqual([])
  })
})

describe('rule matching — prefix mode', () => {
  const prefix = (command: string, rules: Rules) =>
    outcome(powershellToolCheckPermission({ command }, permissionContext(rules)))

  test('an exact deny or ask wins before prefix rules are read', () => {
    expect(prefix('Stop-Process -Name a', { deny: ['Stop-Process -Name a'], allow: ['Stop-Process:*'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Stop-Process -Name a',
    })
    expect(prefix('Stop-Process -Name a', { ask: ['Stop-Process -Name a'], allow: ['Stop-Process:*'] })).toEqual({
      behavior: 'ask',
      reason: 'ask:Stop-Process -Name a',
    })
  })

  test('prefix deny beats prefix ask; an exact allow beats a prefix allow', () => {
    expect(prefix('Stop-Process -Name a', { deny: ['Stop-Process:*'], ask: ['Stop-Process:*'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Stop-Process:*',
    })
    expect(prefix('Stop-Process -Name a', { ask: ['Stop-Process:*'] })).toEqual({ behavior: 'ask', reason: 'ask:Stop-Process:*' })
    // The prefix rule is listed first, so only the exact check can pick the exact rule.
    expect(prefix('Stop-Process -Name a', { allow: ['Stop-Process:*', 'Stop-Process -Name a'] })).toEqual({
      behavior: 'allow',
      reason: 'allow:Stop-Process -Name a',
    })
    expect(prefix('Stop-Process -Name a', { allow: ['Stop-Process:*'] })).toEqual({ behavior: 'allow', reason: 'allow:Stop-Process:*' })
  })

  test('a prefix matches only on a word boundary', () => {
    expect(prefix('Stop-Processes', { deny: ['Stop-Process:*'] }).behavior).toBe('passthrough')
    expect(prefix('Stop-Process', { deny: ['Stop-Process:*'] }).behavior).toBe('deny')
  })

  test('aliases, tab separators and module prefixes canonicalize for deny', () => {
    expect(prefix('rm ./x', { deny: ['Remove-Item:*'] })).toEqual({ behavior: 'deny', reason: 'deny:Remove-Item:*' })
    expect(prefix('rm\t./x', { deny: ['Remove-Item ./x:*'] })).toEqual({ behavior: 'deny', reason: 'deny:Remove-Item ./x:*' })
    expect(prefix('Remove-Item ./x', { deny: ['rm:*'] })).toEqual({ behavior: 'deny', reason: 'deny:rm:*' })
    expect(prefix('Microsoft.PowerShell.Management\\Remove-Item ./x', { deny: ['Remove-Item:*'] }).behavior).toBe('deny')
    expect(prefix('rm ./x', { deny: ['Microsoft.PowerShell.Management\\Remove-Item:*'] }).behavior).toBe('deny')
  })

  test('a module-qualified allow rule does not widen to other modules', () => {
    expect(prefix('rm ./x', { allow: ['Microsoft.PowerShell.Management\\Remove-Item:*'] }).behavior).toBe('passthrough')
    expect(prefix('rm ./x', { allow: ['Microsoft.PowerShell.Management\\Remove-Item ./x'] }).behavior).toBe('passthrough')
  })

  test('a wildcard rule matches the command and its canonical form', () => {
    expect(prefix('Remove-Item ./a -Force', { deny: ['Remove-Item * -Force'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Remove-Item * -Force',
    })
    expect(prefix('Remove-Item ./a -Force', { deny: ['rm * -Force'] })).toEqual({ behavior: 'deny', reason: 'deny:rm * -Force' })
    expect(prefix('Remove-Item ./a', { deny: ['rm * -Force'] }).behavior).toBe('passthrough')
  })

  test('no rule passes through with a suggestion', () => {
    const result = powershellToolCheckPermission({ command: 'Stop-Process -Name a' }, permissionContext())
    expect(outcome(result)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(result)).toEqual(['Stop-Process -Name a'])
  })
})

describe('checkPermissions — rules before the parse', () => {
  test('an empty command is allowed', async () => {
    expect(await decide('   ')).toEqual({ behavior: 'allow', reason: 'Empty command is safe' })
  })

  test('an exact or prefix deny on the whole command denies', async () => {
    const exactDeny = await check('Stop-Process -Name notepad', { deny: ['Stop-Process -Name notepad'] })
    expect(outcome(exactDeny)).toEqual({ behavior: 'deny', reason: 'deny:Stop-Process -Name notepad' })
    expect('message' in exactDeny ? exactDeny.message : '').toBe(DENIED('Stop-Process -Name notepad'))
    expect(await decide('Stop-Process -Name notepad', { deny: ['Stop-Process:*'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Stop-Process:*',
    })
  })

  test('a rule on the cmdlet denies its alias, tab-separated or matched by a wildcard', async () => {
    expect(await decide('rm\t./build/out.txt', { deny: ['Remove-Item ./build/out.txt'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Remove-Item ./build/out.txt',
    })
    expect(await decide('rm ./a -Force', { deny: ['Remove-Item * -Force'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Remove-Item * -Force',
    })
  })

  test('a prefix ask is deferred: a sub-command deny still wins over it', async () => {
    expect(await decide('Stop-Process -Name notepad', { ask: ['Stop-Process:*'] })).toEqual({
      behavior: 'ask',
      reason: 'ask:Stop-Process:*',
    })
    expect(
      await decide('Get-Process; Invoke-Expression evil', { ask: ['Get-Process:*'], deny: ['Invoke-Expression:*'] }),
    ).toEqual({ behavior: 'deny', reason: 'deny:Invoke-Expression:*' })
  })

  test('a raw UNC path asks on Windows, before any later ask', async () => {
    onWindows()
    expect(await decide('Get-Content \\\\server\\share\\file.txt')).toEqual({
      behavior: 'ask',
      reason: 'Command contains a UNC path that could trigger network requests',
    })
  })
})

describe('checkPermissions — a command PowerShell cannot parse', () => {
  test('an exact allow still allows, unless the name is path-like', async () => {
    expect(await decide("Get-Process 'abc", { allow: ["Get-Process 'abc"] })).toEqual({
      behavior: 'allow',
      reason: "allow:Get-Process 'abc",
    })
    const application = await decide('./x.ps1 (', { allow: ['./x.ps1 ('] })
    expect(application.behavior).toBe('ask')
    expect(application.reason).toStartWith('Command contains malformed syntax that cannot be parsed: ')
  })

  test('without rules it asks with the parser error and no suggestion', async () => {
    const result = await check('Get-Process (')
    expect(outcome(result)).toEqual({
      behavior: 'ask',
      reason: 'Command contains malformed syntax that cannot be parsed: An expression was expected after \'(\'.',
    })
    expect(suggested(result)).toEqual([])
  })

  test('a deferred prefix ask keeps its rule as the reason', async () => {
    expect(await decide('Get-Process (', { ask: ['Get-Process:*'] })).toEqual({ behavior: 'ask', reason: 'ask:Get-Process:*' })
  })

  test('every fragment is checked against deny rules, after stripping assignments, operators, quotes and backticks', async () => {
    const deny = { deny: ['Invoke-Expression:*'] }
    for (const command of [
      "Get-Date; Invoke-Expression 'x' (",
      "$x = $y = iex 'p'; (",
      "$x = iex 'p",
      ". Invoke-Expression 'p'; (",
      "& 'Invoke-Expression' 'p' (",
      "Invoke-Ex`pression 'x' (",
    ]) {
      const result = await check(command, deny)
      expect({ command, ...outcome(result) }).toEqual({ command, behavior: 'deny', reason: 'deny:Invoke-Expression:*' })
      expect('message' in result ? result.message : '').toBe(DENIED(command))
    }
  })

  test('fragments that match no rule leave the malformed-syntax ask', async () => {
    expect(await decide("Get-Process 'abc")).toEqual({
      behavior: 'ask',
      reason: "Command contains malformed syntax that cannot be parsed: The string is missing the terminator: '.",
    })
    expect(await decide('Remove-Item ./a (')).toEqual({
      behavior: 'ask',
      reason: "Command contains malformed syntax that cannot be parsed: An expression was expected after '('.",
    })
  })

  test('removing a root path is denied without an AST, past any flag', async () => {
    const result = await check('Remove-Item -Recurse / (')
    expect(outcome(result)).toEqual({ behavior: 'deny', reason: 'Removal targets a protected system path' })
    expect('message' in result ? result.message : '').toBe(
      "Remove-Item on system path '/' is blocked. This path is protected from removal.",
    )
  })
})

describe('checkPermissions — read-only and allowlisted commands', () => {
  test('a read-only command is allowed', async () => {
    for (const command of ['Get-ChildItem -Recurse -Filter *.ts', 'gci ./src', 'Get-Date', 'git status', 'Get-Process > $null']) {
      expect({ command, ...(await decide(command)) }).toEqual({
        command,
        behavior: 'allow',
        reason: 'Command is read-only and safe to execute',
      })
    }
  })

  test('a command nothing allows passes through with one suggestion per sub-command', async () => {
    const one = await check('Stop-Process -Name notepad')
    expect(outcome(one)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(one)).toEqual(['Stop-Process -Name notepad'])
    const two = await check('Stop-Process -Name a; Stop-Process -Name b')
    expect(suggested(two)).toEqual(['Stop-Process -Name a', 'Stop-Process -Name b'])
  })

  test('a zero-arg Out-Null is dropped from the approval list', async () => {
    expect(suggested(await check('Stop-Process -Name x | Out-Null'))).toEqual(['Stop-Process -Name x'])
  })

  test('a Set-Location to the cwd skips approval only in a form the read-only allowlist accepts', async () => {
    expect(await decide('Set-Location .')).toEqual({
      behavior: 'allow',
      reason: 'Command is read-only and safe to execute',
    })
    // -UseTransaction is a switch path validation knows and the read-only
    // allowlist does not, so these two reach the per-command loop — and the
    // cwd shortcut there must not wave the first one through either.
    const toCwd = await check('Set-Location . -UseTransaction')
    expect(outcome(toCwd)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(toCwd)).toEqual(['Set-Location . -UseTransaction'])
    expect(suggested(await check('Set-Location ./src -UseTransaction'))).toEqual(['Set-Location ./src -UseTransaction'])
  })

  test('a cwd change in a compound asks before any per-command approval', async () => {
    expect(await decide('Set-Location .; Stop-Process -Name x')).toEqual({
      behavior: 'ask',
      reason: 'Compound command contains cd with path operation — manual approval required to prevent path resolution bypass',
    })
  })

  test('an allowlisted sub-command beside an allow-ruled one needs nothing', async () => {
    expect(await decide('Stop-Process -Name x; Get-Date', { allow: ['Stop-Process:*'] })).toEqual({
      behavior: 'allow',
      reason: 'All pipeline commands are individually allowed',
    })
  })

  test('a command nested in control flow is not auto-allowed', async () => {
    expect(await decide('if ($true) { Get-Date }')).toEqual({
      behavior: 'ask',
      reason:
        'get-date appears inside a control-flow or chain statement where piped expression sources cannot be statically validated and requires manual approval',
    })
  })
})

describe('checkPermissions — allow rules', () => {
  test('an exact allow applies when no sub-command is path-like or leaks a value', async () => {
    expect(await decide('Stop-Process -Name notepad', { allow: ['Stop-Process -Name notepad'] })).toEqual({
      behavior: 'allow',
      reason: 'allow:Stop-Process -Name notepad',
    })
    const leaking = await check('Write-Output $env:ANTHROPIC_API_KEY', { allow: ['Write-Output $env:ANTHROPIC_API_KEY'] })
    expect(leaking.behavior).toBe('passthrough')
    expect(suggested(leaking)).toEqual(['Write-Output $env:ANTHROPIC_API_KEY'])
    // Two statements whose space-joined text matches the rule: the second is a
    // script path, so the rule does not apply to it.
    const script = await check('code\n.\\build.ps1', { allow: ['code .\\build.ps1'] })
    expect(outcome(script)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(script)).toEqual(['code', '.\\build.ps1'])
  })

  test('a prefix allow covers every sub-command it matches', async () => {
    expect(await decide('Stop-Process -Name notepad', { allow: ['Stop-Process:*'] })).toEqual({
      behavior: 'allow',
      reason: 'All pipeline commands are individually allowed',
    })
  })

  test('a prefix allow does not cover a leaking argument, a path-like name or a symlink compound', async () => {
    expect(suggested(await check('Write-Output $env:ANTHROPIC_API_KEY', { allow: ['Write-Output:*'] }))).toEqual([
      'Write-Output $env:ANTHROPIC_API_KEY',
    ])
    expect(suggested(await check('scripts\\Get-Content ./README.md', { allow: ['Get-Content:*'] }))).toEqual([
      'scripts\\Get-Content ./README.md',
    ])
    const symlink = await check('New-Item -ItemType SymbolicLink -Path ./l -Value ./src; Get-Content ./l/x', {
      allow: ['Get-Content:*'],
      mode: 'acceptEdits',
    })
    expect(outcome(symlink)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(symlink)).toEqual(['New-Item -ItemType SymbolicLink -Path ./l -Value ./src', 'Get-Content ./l/x'])
  })

  test('a statement with no command left to approve is still offered when it is not a plain pipeline', async () => {
    const result = await check('Stop-Process -Name x; $env:SECRET', { allow: ['Stop-Process:*'] })
    expect(outcome(result)).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
    expect(suggested(result)).toEqual(['$env:SECRET'])
  })

  test('a script with no command element is offered as a whole', async () => {
    expect(suggested(await check('$env:SECRET'))).toEqual(['$env:SECRET', '$env:SECRET'])
    expect(await decide('# just a comment')).toEqual({ behavior: 'passthrough', reason: 'This command requires approval' })
  })
})

describe('checkPermissions — sub-command rules', () => {
  test('a deny rule matches a sub-command by text or by its canonical name and args', async () => {
    expect(await decide('Get-Process; Invoke-Expression evil', { deny: ['Invoke-Expression evil'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Invoke-Expression evil',
    })
    expect(await decide("& 'Invoke-Expression' 'x'", { deny: ['Invoke-Expression:*'] })).toEqual({
      behavior: 'deny',
      reason: 'deny:Invoke-Expression:*',
    })
  })

  test('an ask rule on a sub-command asks, by text or canonical form', async () => {
    expect(await decide('Stop-Process -Name a; Stop-Process -Name b', { ask: ['Stop-Process -Name b'] })).toEqual({
      behavior: 'ask',
      reason: 'ask:Stop-Process -Name b',
    })
    expect(await decide('rm ./build/out.txt', { ask: ['Remove-Item ./build/out.txt'] })).toEqual({
      behavior: 'ask',
      reason: 'ask:Remove-Item ./build/out.txt',
    })
  })
})

describe('checkPermissions — the AST-level guards', () => {
  test('the security check asks', async () => {
    expect(await decide("Invoke-Expression 'Get-Date'")).toEqual({
      behavior: 'ask',
      reason: 'Command uses Invoke-Expression which can execute arbitrary code',
    })
  })

  test('a using statement or a #Requires directive asks', async () => {
    expect(await decide('using module ./evil.psm1\nGet-Process')).toEqual({
      behavior: 'ask',
      reason: 'Command contains a `using` statement that may load external code (module or assembly)',
    })
    expect(await decide('#Requires -Modules Evil\nGet-Process')).toEqual({
      behavior: 'ask',
      reason: 'Command contains a `#Requires` directive that may trigger module loading',
    })
  })

  test('a provider path or an escaped UNC path in an argument asks', async () => {
    expect(await decide('Get-Content env:HOME')).toEqual({
      behavior: 'ask',
      reason: "Command argument 'env:HOME' uses a non-filesystem provider path and requires approval",
    })
    expect(await decide('Get-Content -Path:env:HOME')).toEqual({
      behavior: 'ask',
      reason: "Command argument '-Path:env:HOME' uses a non-filesystem provider path and requires approval",
    })
    expect(await decide('if ($true) { Get-Content env:HOME }')).toEqual({
      behavior: 'ask',
      reason: "Command argument 'env:HOME' uses a non-filesystem provider path and requires approval",
    })
    onWindows()
    expect(await decide('Get-Content `\\`\\server\\share')).toEqual({
      behavior: 'ask',
      reason: "Command argument '\\\\server\\share' contains a UNC path that could trigger network requests",
    })
  })

  test('cd with git in one compound asks', async () => {
    expect(await decide('cd ./src; git status')).toEqual({
      behavior: 'ask',
      reason: 'Compound commands with cd/Set-Location and git require approval to prevent bare repository attacks',
    })
  })

  test('git in a directory that looks like a bare repository asks', async () => {
    expect(await decide('git status', {}, BARE_REPO)).toEqual({
      behavior: 'ask',
      reason:
        'Git command in a directory with bare-repository indicators (HEAD, objects/, refs/ in cwd without .git/HEAD). Git may execute hooks from cwd.',
    })
  })

  test('writing a git-internal path before git asks', async () => {
    const GIT_INTERNAL =
      'Command writes to a git-internal path (HEAD, objects/, refs/, hooks/, .git/) and runs git. This could plant a malicious hook that git then executes.'
    for (const command of [
      'New-Item hooks/pre-commit; git status',
      'New-Item a,hooks/pre-commit; git status',
      "'hooks/pre-commit' | New-Item -ItemType File; git status",
      'Get-Date > hooks/pre-commit; git status',
    ]) {
      expect({ command, ...(await decide(command)) }).toEqual({ command, behavior: 'ask', reason: GIT_INTERNAL })
    }
  })

  test('a write cmdlet before git with no git-internal target leaves the path check to decide', async () => {
    expect((await decide("Set-Content ./notes.txt 'x'; git status")).reason).toStartWith("set-content targeting '")
  })

  test('an archive extraction before git asks', async () => {
    expect(await decide('tar -xf x.tar; git status')).toEqual({
      behavior: 'ask',
      reason:
        'Compound command extracts an archive and runs git. Archive contents may plant bare-repository indicators (HEAD, hooks/, refs/) that git then treats as the repository root.',
    })
  })

  test('writing under .git/ asks even without git', async () => {
    const DOT_GIT = 'Command writes to .git/ — hooks or config planted there execute on the next git operation.'
    expect(await decide("Set-Content .git/hooks/pre-commit 'x'")).toEqual({ behavior: 'ask', reason: DOT_GIT })
    expect(await decide('Get-Date > .git/config')).toEqual({ behavior: 'ask', reason: DOT_GIT })
  })

  test('a file redirection asks, after the path check had its say', async () => {
    expect((await decide('Get-Process > out.txt')).reason).toStartWith("Output redirection to '")
    const result = await check('Get-Process > out.txt', { mode: 'acceptEdits' })
    expect(outcome(result)).toEqual({
      behavior: 'ask',
      reason: 'Command contains file redirections that could write to arbitrary paths',
    })
    expect(suggested(result)).toEqual(['Get-Process > out.txt'])
  })

  test('path constraints deny a root removal and ask for a read outside the working directories', async () => {
    expect((await check('Remove-Item / -Recurse')).behavior).toBe('deny')
    expect((await check('Get-Content /etc/hosts')).behavior).toBe('ask')
  })
})

describe('checkPermissions — acceptEdits', () => {
  test('a write cmdlet on a working-directory path is allowed by the mode', async () => {
    expect(await decide("Set-Content ./tmp.txt 'hello'", { mode: 'acceptEdits' })).toEqual({
      behavior: 'allow',
      reason: 'mode:acceptEdits',
    })
    expect((await decide("Set-Content ./tmp.txt 'hello'")).behavior).not.toBe('allow')
  })

  test('in a compound, only the sub-commands the mode allows drop out', async () => {
    const result = await check("Set-Content ./tmp.txt 'hi'; Stop-Process -Name x", { mode: 'acceptEdits' })
    expect(result.behavior).toBe('passthrough')
    expect(suggested(result)).toEqual(['Stop-Process -Name x'])
  })
})
