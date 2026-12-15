// Cover for readOnlyValidation.ts — the PowerShell read-only allowlist and the
// git/gh/docker/dotnet validators behind it. Pins what each exported helper
// answers for the AST PowerShell's own parser produces, ahead of the
// slice-ownership refactor.
//
// Every AST here is real: __testutils__/fakePwsh.ts (astFixtures) answers the
// parser's pwsh spawn with the JSON a real pwsh 7.4 printed for that exact
// command (__fixtures__/ast/, captured by scripts/codegen/capture-powershell-ast.ts),
// and parsePowerShellCommand's own transform turns it into what the helpers
// read. A command used here without a fixture fails the test instead of
// silently testing the parse-failure path.
//
// What this cannot reach: the `process.platform === 'win32'` arms of the flag
// checks (a `/` flag on a native exe), the no-safeFlags default (every entry
// without allowAllFlags declares safeFlags, and git/gh/docker/dotnet leave
// before it), the `regex` constraint and the docker config callback (no entry
// declares either), and three guards no parser output can trip — an empty
// pipeline, a missing first element and a pipeline that carries nested
// commands without a security flag.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import type { ParsedCommandElement, ParsedPowerShellCommand } from 'src/platform/shell/powershell/parser.js'
import { parsePowerShellCommand } from 'src/platform/shell/powershell/parser.js'
import * as platform from 'src/shared/proc/platform.js'
import {
  argLeaksValue,
  CMDLET_ALLOWLIST,
  hasSyncSecurityConcerns,
  isAllowlistedCommand,
  isAllowlistedPipelineTail,
  isCwdChangingCmdlet,
  isProvablySafeStatement,
  isReadOnlyCommand,
  isSafeOutputCommand,
  resolveToCanonical,
} from 'src/tools/PowerShellTool/readOnlyValidation.js'
import { CAPTURE_SCRIPT, loadAstFixtures } from 'src/tools/PowerShellTool/__testutils__/astFixtures.js'
import { type FakePwsh, installFakePwsh } from 'src/tools/PowerShellTool/__testutils__/fakePwsh.js'

let fake: FakePwsh | undefined
const spies: Array<{ mockRestore: () => void }> = []

beforeAll(() => {
  fake = installFakePwsh({ astFixtures: true })
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

afterAll(() => {
  fake?.restore()
  fake = undefined
})

/** The real parser's result for a command with a captured AST. */
async function parse(command: string): Promise<ParsedPowerShellCommand> {
  if (!loadAstFixtures().has(command)) {
    throw new Error(`no captured AST for ${JSON.stringify(command)}; add it to ${CAPTURE_SCRIPT} and re-run it`)
  }
  const parsed = await parsePowerShellCommand(command)
  expect(fake?.parseMisses).toEqual([])
  return parsed
}

/** The `index`-th pipeline element of the first statement. */
async function element(command: string, index = 0): Promise<ParsedCommandElement> {
  const parsed = await parse(command)
  const cmd = parsed.statements[0]?.commands[index]
  if (!cmd) throw new Error(`no element ${index} in ${command}`)
  return cmd
}

async function readOnly(command: string): Promise<boolean> {
  return isReadOnlyCommand(command, await parse(command))
}

async function allowlisted(command: string, index = 0): Promise<boolean> {
  return isAllowlistedCommand(await element(command, index), command)
}

describe('isReadOnlyCommand', () => {
  test('a blank command, a missing AST and a failed parse are never read-only', async () => {
    expect(isReadOnlyCommand('   ', await parse('Get-Date'))).toBe(false)
    expect(isReadOnlyCommand('Get-Date')).toBe(false)
    expect(await readOnly('Get-Process (')).toBe(false)
  })

  test('allowlisted cmdlets, aliases, colon-bound paths, common parameters and en-dash flags are read-only', async () => {
    for (const command of [
      'Get-ChildItem -Recurse -Filter *.ts',
      'gci ./src',
      'Get-Content ./README.md',
      'Get-Content -Path:./README.md -TotalCount 5',
      'Get-Content ./README.md -ErrorAction SilentlyContinue',
      'Get-ChildItem \u2013Recurse',
      'Get-Date',
      'Get-ComputerInfo -Property OsName',
      'Set-Location .',
      'Get-Process pwsh, bash',
      'Start-Sleep -Seconds:5',
    ]) {
      expect({ command, readOnly: await readOnly(command) }).toEqual({ command, readOnly: true })
    }
  })

  test('each security flag disqualifies the command', async () => {
    for (const command of [
      'Get-Process $(Get-Date)',
      'Get-Process "x$y"',
      'Get-Process @params',
      '(Get-Date).Year',
      '[Math]::Max(1, 2)',
      '$x = Get-Date',
      'cmd --% /c dir',
      'Get-Process | Where-Object { $_.CPU -gt 1 }',
      '(Get-Date) | Out-Null',
    ]) {
      expect({ command, readOnly: await readOnly(command) }).toEqual({ command, readOnly: false })
    }
  })

  test('the stop-parsing token disqualifies even when every element passes the allowlist', async () => {
    expect(await allowlisted('Get-Date --% now')).toBe(true)
    expect(await readOnly('Get-Date --% now')).toBe(false)
  })

  test('a script with no statements is not read-only', async () => {
    expect(await readOnly('# just a comment')).toBe(false)
  })

  test('a cwd-changing cmdlet disqualifies a compound, not a lone cmdlet', async () => {
    expect(await readOnly('Set-Location ./src; Get-Content ./x.ts')).toBe(false)
    expect(await readOnly('Push-Location ./src; Pop-Location')).toBe(false)
    expect(await readOnly('New-PSDrive -Name p -PSProvider FileSystem -Root /etc; Get-Content p:/passwd')).toBe(false)
    expect(await readOnly('Set-Location .')).toBe(true)
  })

  test('a redirection to $null or a stream merge keeps it read-only; a file redirection does not', async () => {
    expect(await readOnly('Get-Process > $null')).toBe(true)
    expect(await readOnly('Get-Process 2>&1')).toBe(true)
    expect(await readOnly('Get-Process > out.txt')).toBe(false)
    expect(await readOnly('1 > /tmp/evil.txt')).toBe(false)
  })

  test('a pipeline tail must be a zero-arg safe-output cmdlet or pass the allowlist itself', async () => {
    expect(await readOnly('Get-Process | Format-Table Name, Id')).toBe(true)
    expect(await readOnly('Get-Process | Sort-Object CPU')).toBe(true)
    expect(await readOnly('Get-Process | Out-Null')).toBe(true)
    expect(await readOnly('Get-Process | Out-Null -InputObject x')).toBe(false)
    expect(await readOnly('Get-Process | Stop-Process')).toBe(false)
    expect(await readOnly('Get-Process | ./filter.ps1')).toBe(false)
    // Strips to Out-Null, but PowerShell runs scripts\Out-Null.ps1.
    expect(await readOnly('Get-Process | scripts\\Out-Null')).toBe(false)
    expect(await readOnly('Get-Process | Select-Object $props')).toBe(false)
  })

  test('a first element that is not an allowlisted command disqualifies', async () => {
    expect(await readOnly('Stop-Process -Name notepad')).toBe(false)
    expect(await readOnly('if ($true) { Get-Date }')).toBe(false)
    expect(await readOnly("'a.txt' | Get-Content")).toBe(false)
    expect(await readOnly('Get-Process && Get-Date')).toBe(false)
  })

  test('external commands answer through their own validators', async () => {
    expect(await readOnly('git status')).toBe(true)
    expect(await readOnly('git push origin main')).toBe(false)
    expect(await readOnly('docker ps -a')).toBe(true)
    expect(await readOnly('gh pr view 123')).toBe(true)
  })
})

describe('isAllowlistedCommand — names', () => {
  test('a path-like name is refused, except a bare where.exe', async () => {
    expect(await allowlisted('./build.ps1')).toBe(false)
    expect(await allowlisted('Microsoft.PowerShell.Management\\Get-ChildItem')).toBe(false)
    expect(await allowlisted('scripts\\Get-Content ./README.md')).toBe(false)
    expect(await allowlisted('git.exe status')).toBe(false)
    expect(await allowlisted('scripts\\where.exe git')).toBe(false)
    expect(await allowlisted('where.exe /R . *.ts')).toBe(true)
  })

  test('a cmdlet missing from the allowlist, directly or through its alias, is refused', async () => {
    expect(await allowlisted('Stop-Process -Name notepad')).toBe(false)
    expect(await allowlisted('rm ./build/out.txt')).toBe(false)
    expect(await allowlisted("Invoke-Expression 'Get-Date'")).toBe(false)
    expect(await allowlisted('gci ./src')).toBe(true)
  })

  test('a synthetic control-flow element is refused', async () => {
    expect(await allowlisted('if ($true) { Get-Date }')).toBe(false)
  })
})

describe('isAllowlistedCommand — argument element types', () => {
  test('only literals and parameters pass; an array of bare words passes, metacharacters do not', async () => {
    expect(await allowlisted('Get-Process $env:SECRET')).toBe(false)
    expect(await allowlisted('Get-Process @{k=1}')).toBe(false)
    expect(await allowlisted('Get-Process pwsh, bash')).toBe(true)
  })

  test("a colon-bound parameter is judged by its argument's type", async () => {
    expect(await allowlisted('Get-Process -Name:$env:SECRET')).toBe(false)
    expect(await allowlisted('Start-Sleep -Seconds:5')).toBe(true)
    expect(await allowlisted('Get-Content -Path:./README.md -TotalCount 5')).toBe(true)
  })

  test('without children the colon-bound value is judged on its text', async () => {
    const leaking = await element('Get-Process -Name:$env:SECRET')
    expect(isAllowlistedCommand({ ...leaking, children: undefined }, leaking.text)).toBe(false)
    const plain = await element('Get-Content -Path:./README.md -TotalCount 5')
    expect(isAllowlistedCommand({ ...plain, children: undefined }, plain.text)).toBe(true)
  })

  test('an element without elementTypes is refused (fail-closed)', async () => {
    const cmd = await element('Get-Date')
    expect(isAllowlistedCommand(cmd, 'Get-Date')).toBe(true)
    expect(isAllowlistedCommand({ ...cmd, elementTypes: undefined }, 'Get-Date')).toBe(false)
  })
})

describe('isAllowlistedCommand — flags', () => {
  test('a cmdlet flag must be in safeFlags, a common parameter always passes, an en-dash counts as a dash', async () => {
    expect(await allowlisted('Get-Process -ComputerName srv01')).toBe(false)
    expect(await allowlisted('Get-Content ./README.md -ErrorAction SilentlyContinue')).toBe(true)
    expect(await allowlisted('Get-ChildItem \u2013Recurse')).toBe(true)
    expect(await allowlisted('Get-ChildItem -Recurse -Filter *.ts')).toBe(true)
  })

  test('allowAllFlags skips the flag check', async () => {
    expect(await allowlisted('Get-ComputerInfo -Property OsName')).toBe(true)
  })

  test('a native exe flag must be in safeFlags', async () => {
    expect(await allowlisted('netstat -a')).toBe(true)
    expect(await allowlisted('netstat -z')).toBe(false)
    expect(await allowlisted('hostname -f')).toBe(true)
  })
})

describe('isAllowlistedCommand — per-command callbacks', () => {
  test('Write-Output and Write-Host refuse arguments that expand at runtime', async () => {
    expect(await allowlisted('Write-Output hello')).toBe(true)
    expect(await allowlisted('Write-Output $env:ANTHROPIC_API_KEY')).toBe(false)
    expect(await allowlisted('Write-Output -InputObject:$env:SECRET')).toBe(false)
    expect(await allowlisted('Write-Output -InputObject:hello')).toBe(true)
    expect(await allowlisted('Write-Host a, $b')).toBe(false)
    expect(await allowlisted('Write-Host a, b')).toBe(true)
  })

  test('ipconfig and hostname refuse a positional argument', async () => {
    expect(await allowlisted('ipconfig /all')).toBe(true)
    expect(await allowlisted('ipconfig set en0 dhcp')).toBe(false)
    expect(await allowlisted('hostname')).toBe(true)
    expect(await allowlisted('hostname evil')).toBe(false)
  })

  test('route is allowed only when its verb is print', async () => {
    expect(await allowlisted('route print')).toBe(true)
    expect(await allowlisted('route add 10.0.0.0 mask 255.0.0.0 192.168.1.1 print')).toBe(false)
    expect(CMDLET_ALLOWLIST.route?.additionalCommandIsDangerousCallback?.('route print')).toBe(true)
  })

  test('the allowlist has no prototype', () => {
    expect(CMDLET_ALLOWLIST['constructor']).toBeUndefined()
    expect(CMDLET_ALLOWLIST['__proto__']).toBeUndefined()
  })
})

describe('isAllowlistedCommand — git', () => {
  test('read-only subcommands, a bare git and value-taking global flags pass', async () => {
    for (const command of [
      'git status',
      'git log --oneline -n 5',
      'git',
      'git stash list',
      'git --no-pager',
      'git --namespace foo status',
      'git ls-remote origin',
    ]) {
      expect({ command, allowed: await allowlisted(command) }).toEqual({ command, allowed: true })
    }
  })

  test('writing subcommands, dangerous global flags, URLs, $ and write-capable arguments are refused', async () => {
    for (const command of [
      'git push origin main',
      'git -c core.pager=sh log',
      'git -ccore.pager=sh log',
      'git -C-trap status',
      'git --git-dir=/tmp/x log',
      'git ls-remote https://evil.example/x',
      "git log 'a$b'",
      'git reflog expire --all',
      'git diff --output=/tmp/x',
    ]) {
      expect({ command, allowed: await allowlisted(command) }).toEqual({ command, allowed: false })
    }
  })
})

describe('isAllowlistedCommand — gh, docker, dotnet', () => {
  test('gh', async () => {
    expect(await allowlisted('gh pr view 123')).toBe(true)
    expect(await allowlisted('gh')).toBe(true)
    expect(await allowlisted('gh repo delete owner/x')).toBe(false)
    expect(await allowlisted("gh pr view 'a$b'")).toBe(false)
    expect(await allowlisted('gh pr view 1 --repo=https://evil.example/x/y')).toBe(false)
  })

  test('docker', async () => {
    expect(await allowlisted('docker ps -a')).toBe(true)
    expect(await allowlisted('docker')).toBe(true)
    expect(await allowlisted('docker logs -f web')).toBe(true)
    expect(await allowlisted('docker run alpine')).toBe(false)
    expect(await allowlisted("docker ps --format 'a$b'")).toBe(false)
  })

  test('dotnet', async () => {
    expect(await allowlisted('dotnet --version')).toBe(true)
    expect(await allowlisted('dotnet')).toBe(false)
    expect(await allowlisted('dotnet build')).toBe(false)
  })
})

describe('argLeaksValue', () => {
  test('no element leaks nothing', () => {
    expect(argLeaksValue('Write-Output')).toBe(false)
  })

  test('a variable, or an array or colon-bound value carrying one, leaks', async () => {
    expect(argLeaksValue('', await element('Write-Output $env:ANTHROPIC_API_KEY'))).toBe(true)
    expect(argLeaksValue('', await element('Write-Host a, $b'))).toBe(true)
    expect(argLeaksValue('', await element('Write-Output -InputObject:$env:SECRET'))).toBe(true)
  })

  test('literals, plain arrays, bare flags and literal colon-bound values do not', async () => {
    expect(argLeaksValue('', await element('Write-Output hello'))).toBe(false)
    expect(argLeaksValue('', await element('Write-Host a, b'))).toBe(false)
    expect(argLeaksValue('', await element('Get-ChildItem -Recurse -Filter *.ts'))).toBe(false)
    expect(argLeaksValue('', await element('Write-Output -InputObject:hello'))).toBe(false)
  })

  test('without children a colon-bound value is judged on its text', async () => {
    const leaking = await element('Write-Output -InputObject:$env:SECRET')
    expect(argLeaksValue('', { ...leaking, children: undefined })).toBe(true)
    const plain = await element('Write-Output -InputObject:hello')
    expect(argLeaksValue('', { ...plain, children: undefined })).toBe(false)
  })
})

describe('isAllowlistedPipelineTail', () => {
  test('only the migrated transformers count, and only with safe arguments', async () => {
    expect(isAllowlistedPipelineTail(await element('Get-Process | Format-Table Name, Id', 1), '')).toBe(true)
    expect(isAllowlistedPipelineTail(await element('Get-Process | Format-Table Name, Id', 0), '')).toBe(false)
    expect(isAllowlistedPipelineTail(await element('Get-Process | Select-Object $props', 1), '')).toBe(false)
  })
})

describe('isProvablySafeStatement', () => {
  test('only a pipeline made of commands is provably safe', async () => {
    const pipeline = (await parse('Get-Process | Sort-Object CPU')).statements[0]!
    expect(isProvablySafeStatement(pipeline)).toBe(true)
    expect(isProvablySafeStatement({ ...pipeline, commands: [] })).toBe(false)
    expect(isProvablySafeStatement((await parse('$x = Get-Date')).statements[0]!)).toBe(false)
    expect(isProvablySafeStatement((await parse("'a.txt' | Get-Content")).statements[0]!)).toBe(false)
    expect(isProvablySafeStatement((await parse('if ($true) { Get-Date }')).statements[0]!)).toBe(false)
  })
})

describe('name helpers', () => {
  test('resolveToCanonical lowercases, follows aliases and strips PATHEXT only from bare names', () => {
    expect(resolveToCanonical('GCI')).toBe('get-childitem')
    expect(resolveToCanonical('Get-Date')).toBe('get-date')
    expect(resolveToCanonical('git.exe')).toBe('git')
    expect(resolveToCanonical('GIT.CMD')).toBe('git')
    expect(resolveToCanonical('build.ps1')).toBe('build.ps1')
    expect(resolveToCanonical('scripts\\git.exe')).toBe('scripts\\git.exe')
    expect(resolveToCanonical('./git.exe')).toBe('./git.exe')
  })

  test('isCwdChangingCmdlet covers the location cmdlets, their aliases and New-PSDrive', () => {
    for (const name of ['Set-Location', 'cd', 'sl', 'chdir', 'Push-Location', 'pushd', 'Pop-Location', 'popd', 'New-PSDrive']) {
      expect({ name, changes: isCwdChangingCmdlet(name) }).toEqual({ name, changes: true })
    }
    expect(isCwdChangingCmdlet('Get-Date')).toBe(false)
  })

  test('ndr and mount change the namespace only on Windows', () => {
    spies.push(spyOn(platform, 'getPlatform').mockReturnValue('linux'))
    expect(isCwdChangingCmdlet('ndr')).toBe(false)
    expect(isCwdChangingCmdlet('mount')).toBe(false)
    spies.splice(0).forEach(s => s.mockRestore())
    spies.push(spyOn(platform, 'getPlatform').mockReturnValue('windows'))
    expect(isCwdChangingCmdlet('ndr')).toBe(true)
    expect(isCwdChangingCmdlet('mount')).toBe(true)
  })

  test('isSafeOutputCommand is Out-Null alone', () => {
    expect(isSafeOutputCommand('Out-Null')).toBe(true)
    expect(isSafeOutputCommand('out-null')).toBe(true)
    expect(isSafeOutputCommand('Out-String')).toBe(false)
    expect(isSafeOutputCommand('Format-Table')).toBe(false)
  })
})

describe('hasSyncSecurityConcerns', () => {
  test('a blank or plain command raises nothing', () => {
    expect(hasSyncSecurityConcerns('  ')).toBe(false)
    expect(hasSyncSecurityConcerns('Get-ChildItem -Recurse')).toBe(false)
    expect(hasSyncSecurityConcerns('Send-Mail user@example.com')).toBe(false)
    expect(hasSyncSecurityConcerns('Get-Content https://example.com/x')).toBe(false)
  })

  test('each pattern is flagged', () => {
    for (const command of [
      'Get-Process $(Get-Date)',
      'Get-Process @params',
      'Get-Process; @params',
      '(Get-Date).ToString()',
      '$x = 1',
      '$x += 1',
      'cmd --% /c dir',
      'Get-Content \\\\server\\share',
      'Get-Content //server/share',
      '[Environment]::UserName',
    ]) {
      expect({ command, flagged: hasSyncSecurityConcerns(command) }).toEqual({ command, flagged: true })
    }
  })
})
