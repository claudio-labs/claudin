/**
 * Captures what PowerShell's own parser emits for the PowerShellTool cover
 * corpus, as fixtures for the suites that cannot spawn pwsh.
 *
 * parsePowerShellCommand (src/platform/shell/powershell/parser.ts) runs
 * `pwsh -NoProfile -NonInteractive -NoLogo -EncodedCommand <script>` and reads
 * back the JSON PowerShell's AST parser produced. The developer machines this
 * was written on have no pwsh (CI's runner does), so readOnlyValidation.ts and
 * powershellPermissions.ts — which only ever see that AST — had no test that
 * fed them one. This script records the real thing, in
 * three steps:
 *
 *  1. A child process (this file, with --record-production-argv) calls the
 *     PRODUCTION parsePowerShellCommand for every corpus command, with a
 *     recorder named `pwsh` first on its PATH. The recorder writes down the
 *     argv production built and prints nothing. Nothing here rebuilds or copies
 *     the parse script: what step 2 runs is byte for byte what the CLI would
 *     hand pwsh, and each argv is decoded back to its command as a check.
 *  2. It runs those argv in ONE container named `claudin-test-pwsh`, from the
 *     official image: not privileged, no mounts, no network. A bash loop calls
 *     the image's pwsh once per argv and frames stdout, stderr and exit code.
 *  3. It writes src/tools/PowerShellTool/__fixtures__/ast/<slug>.json with the
 *     command, the pwsh version, the image digest, the sha256 of
 *     PARSE_SCRIPT_BODY and the parsed stdout (keys sorted, so a re-capture
 *     only diffs where pwsh's answer changed), and deletes fixtures whose slug
 *     left the corpus. The test harness (__testutils__/fakePwsh.ts) refuses a
 *     fixture whose hash no longer matches PARSE_SCRIPT_BODY, so a change to
 *     the parse script forces a re-capture.
 *
 * Run:  bun run scripts/codegen/capture-powershell-ast.ts
 * Needs docker; pulls mcr.microsoft.com/powershell when it is missing.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

import { parsePowerShellCommand } from '../../src/platform/shell/powershell/parser.js'
import {
  AST_FIXTURE_DIR,
  type AstFixture,
  decodeParseInvocation,
  parseScriptSha256,
} from '../../src/tools/PowerShellTool/__testutils__/astFixtures.js'
import { REPO_ROOT } from '../repoRoot.js'

const IMAGE = 'mcr.microsoft.com/powershell'
const CONTAINER = 'claudin-test-pwsh'
const RECORD_FLAG = '--record-production-argv'

/**
 * One entry per fixture. Each command is here for a branch of
 * readOnlyValidation.ts or powershellPermissions.ts; the suites that read the
 * fixtures say which. Slugs are lowercase so they cannot collide on a
 * case-insensitive filesystem.
 */
const CORPUS: ReadonlyArray<readonly [slug: string, command: string]> = [
  // Allowlisted cmdlets, aliases and flag validation
  ['get-childitem-recurse', 'Get-ChildItem -Recurse -Filter *.ts'],
  ['gci-alias', 'gci ./src'],
  ['get-content-readme', 'Get-Content ./README.md'],
  ['get-content-colon-path', 'Get-Content -Path:./README.md -TotalCount 5'],
  ['get-content-common-param', 'Get-Content ./README.md -ErrorAction SilentlyContinue'],
  ['get-childitem-en-dash', 'Get-ChildItem \u2013Recurse'],
  ['get-process-unsafe-flag', 'Get-Process -ComputerName srv01'],
  ['get-process-variable', 'Get-Process $env:SECRET'],
  ['get-process-array', 'Get-Process pwsh, bash'],
  ['get-process-hashtable', 'Get-Process @{k=1}'],
  ['get-process-colon-variable', 'Get-Process -Name:$env:SECRET'],
  ['get-computerinfo-any-flag', 'Get-ComputerInfo -Property OsName'],
  ['get-date', 'Get-Date'],
  ['stop-process', 'Stop-Process -Name notepad'],
  ['stop-process-two', 'Stop-Process -Name a; Stop-Process -Name b'],
  ['write-output-literal', 'Write-Output hello'],
  ['write-output-env', 'Write-Output $env:ANTHROPIC_API_KEY'],
  ['write-output-colon-env', 'Write-Output -InputObject:$env:SECRET'],
  ['write-output-colon-literal', 'Write-Output -InputObject:hello'],
  ['write-host-array-var', 'Write-Host a, $b'],
  ['write-host-array-plain', 'Write-Host a, b'],
  ['start-sleep-colon-number', 'Start-Sleep -Seconds:5'],

  // Pipelines and their tails
  ['pipe-format-table', 'Get-Process | Format-Table Name, Id'],
  ['pipe-sort-object', 'Get-Process | Sort-Object CPU'],
  ['pipe-out-null', 'Get-Process | Out-Null'],
  ['pipe-out-null-args', 'Get-Process | Out-Null -InputObject x'],
  ['pipe-stop-process', 'Get-Process | Stop-Process'],
  ['pipe-application-tail', 'Get-Process | ./filter.ps1'],
  ['pipe-scripts-out-null', 'Get-Process | scripts\\Out-Null'],
  ['pipe-select-variable', 'Get-Process | Select-Object $props'],
  ['pipe-where-scriptblock', 'Get-Process | Where-Object { $_.CPU -gt 1 }'],
  ['stop-process-out-null', 'Stop-Process -Name x | Out-Null'],
  ['expression-source', "'a.txt' | Get-Content"],
  ['paren-source', '(Get-Date) | Out-Null'],

  // Redirections
  ['redirect-null', 'Get-Process > $null'],
  ['redirect-file', 'Get-Process > out.txt'],
  ['redirect-merge', 'Get-Process 2>&1'],
  ['redirect-expression', '1 > /tmp/evil.txt'],
  ['redirect-dotgit', 'Get-Date > .git/config'],
  ['redirect-hooks-git', 'Get-Date > hooks/pre-commit; git status'],

  // Shapes the security flags and the safety check reject
  ['subexpression', 'Get-Process $(Get-Date)'],
  ['expandable-string', 'Get-Process "x$y"'],
  ['splatting', 'Get-Process @params'],
  ['member-invocation', '(Get-Date).Year'],
  ['static-method', '[Math]::Max(1, 2)'],
  ['assignment', '$x = Get-Date'],
  ['stop-parsing', 'cmd --% /c dir'],
  ['stop-parsing-allowlisted', 'Get-Date --% now'],
  ['comment-only', '# just a comment'],
  ['env-variable-only', '$env:SECRET'],
  ['invoke-expression', "Invoke-Expression 'Get-Date'"],
  ['iex-quoted-invocation', "& 'Invoke-Expression' 'x'"],
  ['get-process-then-iex', 'Get-Process; Invoke-Expression evil'],
  ['using-module', 'using module ./evil.psm1\nGet-Process'],
  ['requires-modules', '#Requires -Modules Evil\nGet-Process'],

  // Control flow
  ['if-get-date', 'if ($true) { Get-Date }'],
  ['if-env-provider', 'if ($true) { Get-Content env:HOME }'],
  ['chain-operator', 'Get-Process && Get-Date'],

  // Cmdlets that change where later paths resolve
  ['set-location-dot', 'Set-Location .'],
  ['set-location-dot-then-stop', 'Set-Location .; Stop-Process -Name x'],
  ['cd-then-read', 'Set-Location ./src; Get-Content ./x.ts'],
  ['cd-then-git', 'cd ./src; git status'],
  ['push-pop-location', 'Push-Location ./src; Pop-Location'],
  ['new-psdrive-read', 'New-PSDrive -Name p -PSProvider FileSystem -Root /etc; Get-Content p:/passwd'],

  // External commands: git, gh, docker, dotnet
  ['git-status', 'git status'],
  ['git-log-oneline', 'git log --oneline -n 5'],
  ['git-bare', 'git'],
  ['git-stash-list', 'git stash list'],
  ['git-push', 'git push origin main'],
  ['git-dash-c', 'git -c core.pager=sh log'],
  ['git-attached-c', 'git -ccore.pager=sh log'],
  ['git-attached-upper-c', 'git -C-trap status'],
  ['git-dir-inline', 'git --git-dir=/tmp/x log'],
  ['git-namespace', 'git --namespace foo status'],
  ['git-no-pager-only', 'git --no-pager'],
  ['git-ls-remote-url', 'git ls-remote https://evil.example/x'],
  ['git-ls-remote-origin', 'git ls-remote origin'],
  ['git-dollar-literal', "git log 'a$b'"],
  ['git-reflog-expire', 'git reflog expire --all'],
  ['git-diff-output', 'git diff --output=/tmp/x'],
  ['git-exe-status', 'git.exe status'],
  ['tar-then-git', 'tar -xf x.tar; git status'],
  ['set-content-then-git', "Set-Content ./notes.txt 'x'; git status"],
  ['new-item-hooks-git', 'New-Item hooks/pre-commit; git status'],
  ['new-item-array-hooks-git', 'New-Item a,hooks/pre-commit; git status'],
  ['pipe-string-new-item-git', "'hooks/pre-commit' | New-Item -ItemType File; git status"],
  ['gh-pr-view', 'gh pr view 123'],
  ['gh-bare', 'gh'],
  ['gh-repo-delete', 'gh repo delete owner/x'],
  ['gh-dollar-literal', "gh pr view 'a$b'"],
  ['gh-repo-url', 'gh pr view 1 --repo=https://evil.example/x/y'],
  ['docker-ps', 'docker ps -a'],
  ['docker-bare', 'docker'],
  ['docker-logs', 'docker logs -f web'],
  ['docker-run', 'docker run alpine'],
  ['docker-dollar-literal', "docker ps --format 'a$b'"],
  ['dotnet-version', 'dotnet --version'],
  ['dotnet-bare', 'dotnet'],
  ['dotnet-build', 'dotnet build'],

  // Native executables in the allowlist, and path-like names
  ['ipconfig-all', 'ipconfig /all'],
  ['ipconfig-set', 'ipconfig set en0 dhcp'],
  ['hostname-bare', 'hostname'],
  ['hostname-set', 'hostname evil'],
  ['hostname-flag', 'hostname -f'],
  ['route-print', 'route print'],
  ['route-add', 'route add 10.0.0.0 mask 255.0.0.0 192.168.1.1 print'],
  ['netstat-a', 'netstat -a'],
  ['netstat-unsafe-flag', 'netstat -z'],
  ['where-exe', 'where.exe /R . *.ts'],
  ['scripts-where-exe', 'scripts\\where.exe git'],
  ['application-script', './build.ps1'],
  ['module-qualified-gci', 'Microsoft.PowerShell.Management\\Get-ChildItem'],
  ['scripts-get-content', 'scripts\\Get-Content ./README.md'],
  ['code-dot-build', 'code\n.\\build.ps1'],

  // The commands the rule shapes (exact, prefix, wildcard, deny) are matched against
  ['remove-item', 'Remove-Item ./build/out.txt'],
  ['rm-alias', 'rm ./build/out.txt'],
  ['rm-tab', 'rm\t./build/out.txt'],
  ['remove-item-force', 'Remove-Item ./a -Force'],
  ['rm-force', 'rm ./a -Force'],
  ['module-qualified-remove', 'Microsoft.PowerShell.Management\\Remove-Item ./x'],
  ['remove-item-root', 'Remove-Item / -Recurse'],
  ['get-content-outside', 'Get-Content /etc/hosts'],
  ['set-content-local', "Set-Content ./tmp.txt 'hello'"],
  ['set-content-plus-stop', "Set-Content ./tmp.txt 'hi'; Stop-Process -Name x"],
  ['set-content-dotgit', "Set-Content .git/hooks/pre-commit 'x'"],
  ['stop-then-get-date', 'Stop-Process -Name x; Get-Date'],
  ['stop-then-env-variable', 'Stop-Process -Name x; $env:SECRET'],
  ['set-location-dot-use-transaction', 'Set-Location . -UseTransaction'],
  ['set-location-src-use-transaction', 'Set-Location ./src -UseTransaction'],
  ['symlink-inside-then-read', 'New-Item -ItemType SymbolicLink -Path ./l -Value ./src; Get-Content ./l/x'],

  // Provider paths and UNC paths
  ['unc-raw', 'Get-Content \\\\server\\share\\file.txt'],
  ['unc-backtick', 'Get-Content `\\`\\server\\share'],
  ['provider-env', 'Get-Content env:HOME'],
  ['provider-colon', 'Get-Content -Path:env:HOME'],

  // Parse failures
  ['parse-error-plain', 'Get-Process ('],
  ['parse-error-application', './x.ps1 ('],
  ['parse-error-unterminated', "Get-Process 'abc"],
  ['parse-error-iex', "Get-Date; Invoke-Expression 'x' ("],
  ['parse-error-assignment-iex', "$x = $y = iex 'p'; ("],
  ['parse-error-assignment-unterminated', "$x = iex 'p"],
  ['parse-error-dot-source', ". Invoke-Expression 'p'; ("],
  ['parse-error-quoted-iex', "& 'Invoke-Expression' 'p' ("],
  ['parse-error-backtick-iex', "Invoke-Ex`pression 'x' ("],
  ['parse-error-remove-root', 'Remove-Item -Recurse / ('],
  ['parse-error-remove-local', 'Remove-Item ./a ('],
]

// Runs inside the container. Reads one tab-separated argv per line from stdin
// and runs the image's pwsh with it; the frames let the host split stdout,
// stderr and the exit code per command.
const DRIVER = `
pwsh -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()'
printf '@@VERSION-END\\n'
while IFS=$'\\t' read -r -a argv; do
  printf '@@BEGIN\\n'
  pwsh "\${argv[@]}" 2>/tmp/stderr
  code=$?
  printf '\\n@@STDERR\\n'
  cat /tmp/stderr
  printf '\\n@@END %s\\n' "$code"
done
`

const FRAME_RE = /@@BEGIN\n([\s\S]*?)\n@@STDERR\n([\s\S]*?)\n@@END (\d+)\n/g

/**
 * The same value with object keys sorted. pwsh emits hashtables, whose key
 * order follows .NET's per-process randomized string hashing, so without this
 * every capture would reorder every fixture.
 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    )
  }
  return value
}

function fail(message: string): never {
  process.stderr.write(`capture-powershell-ast: ${message}\n`)
  process.exit(1)
}

function docker(args: string[]): { code: number; stdout: string; stderr: string } {
  const res = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() }
}

function checkCorpus(): void {
  const slugs = new Set<string>()
  const commands = new Set<string>()
  for (const [slug, command] of CORPUS) {
    if (slug !== slug.toLowerCase()) fail(`slug ${slug} must be lowercase`)
    if (slugs.has(slug)) fail(`duplicate slug ${slug}`)
    if (commands.has(command)) fail(`duplicate command ${JSON.stringify(command)}`)
    slugs.add(slug)
    commands.add(command)
  }
}

/**
 * Step 1, child side: run the production parser over the corpus. PATH starts
 * with the recorder, so every spawn lands in the log. Runs in its own process
 * because Bun.which resolves against the PATH the process started with.
 */
async function recordInChild(): Promise<void> {
  for (const [slug, command] of CORPUS) {
    const result = await parsePowerShellCommand(command)
    // The recorder prints nothing, so a spawned parse ends as EmptyOutput.
    if (result.errors[0]?.errorId !== 'EmptyOutput') {
      fail(`${slug}: production spawned no pwsh (${result.errors[0]?.errorId ?? 'valid result'})`)
    }
  }
}

/** Step 1: the argv production builds for each command, via a recorder on PATH. */
function recordProductionArgv(): string[][] {
  const shimDir = mkdtempSync(join(tmpdir(), 'pwsh-argv-recorder-'))
  const log = join(shimDir, 'argv.log')
  const shim = join(shimDir, 'pwsh')
  writeFileSync(
    shim,
    '#!/bin/sh\n# Stands in for pwsh: records the argv parser.ts built, prints nothing.\n' +
      'IFS="$(printf \'\\t\')"\nprintf \'%s\\n\' "$*" >> "$CLAUDIN_PWSH_ARGV_LOG"\n',
  )
  chmodSync(shim, 0o755)
  writeFileSync(log, '')
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path, RECORD_FLAG], {
      env: {
        ...process.env,
        PATH: `${shimDir}${delimiter}${process.env.PATH ?? ''}`,
        CLAUDIN_PWSH_ARGV_LOG: log,
      },
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (child.exitCode !== 0) fail('recording the production argv failed')
    const argvs = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => line.split('\t'))
    if (argvs.length !== CORPUS.length) fail(`recorded ${argvs.length} spawns for ${CORPUS.length} commands`)
    CORPUS.forEach(([slug, command], i) => {
      if (decodeParseInvocation(argvs[i]!) !== command) fail(`${slug}: the recorded argv does not decode to its command`)
    })
    return argvs
  } finally {
    rmSync(shimDir, { recursive: true, force: true })
  }
}

function imageDigest(): string {
  let inspect = docker(['image', 'inspect', '--format', '{{index .RepoDigests 0}}', IMAGE])
  if (inspect.code !== 0) {
    const pull = docker(['pull', IMAGE])
    if (pull.code !== 0) fail(`docker pull ${IMAGE} failed:\n${pull.stderr}`)
    inspect = docker(['image', 'inspect', '--format', '{{index .RepoDigests 0}}', IMAGE])
  }
  if (inspect.code !== 0) fail(`docker image inspect ${IMAGE} failed:\n${inspect.stderr}`)
  return inspect.stdout.trim()
}

/** Step 2: run every argv in one container. */
async function runInContainer(argvs: string[][]): Promise<{ version: string; frames: RegExpExecArray[] }> {
  if (docker(['container', 'inspect', CONTAINER]).code === 0) {
    fail(`a container named ${CONTAINER} already exists; remove it with \`docker rm -f ${CONTAINER}\``)
  }
  const removeOnSignal = () => {
    docker(['rm', '-f', CONTAINER])
    process.exit(130)
  }
  process.once('SIGINT', removeOnSignal)
  process.once('SIGTERM', removeOnSignal)

  const proc = Bun.spawn(
    ['docker', 'run', '--rm', '-i', '--network', 'none', '--name', CONTAINER, IMAGE, 'bash', '-c', DRIVER],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  )
  proc.stdin.write(argvs.map(argv => argv.join('\t')).join('\n') + '\n')
  await proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  process.off('SIGINT', removeOnSignal)
  process.off('SIGTERM', removeOnSignal)
  if (code !== 0) fail(`docker run exited ${code}:\n${stderr}`)

  const versionEnd = stdout.indexOf('@@VERSION-END\n')
  if (versionEnd < 0) fail(`no pwsh version in the container output:\n${stdout.slice(0, 500)}`)
  const frames = [...stdout.slice(versionEnd).matchAll(FRAME_RE)]
  if (frames.length !== argvs.length) fail(`expected ${argvs.length} frames, got ${frames.length}`)
  return { version: stdout.slice(0, versionEnd).trim(), frames }
}

async function main(): Promise<void> {
  checkCorpus()
  const digest = imageDigest()
  const argvs = recordProductionArgv()
  const { version, frames } = await runInContainer(argvs)
  const hash = parseScriptSha256()

  const written = new Set<string>()
  CORPUS.forEach(([slug, command], i) => {
    const [, out = '', err = '', exit = ''] = frames[i]!
    if (exit !== '0') fail(`${slug}: pwsh exited ${exit}: ${err.trim()}`)
    let output: unknown
    try {
      output = sortKeys(JSON.parse(out.trim()))
    } catch {
      fail(`${slug}: pwsh printed no JSON: ${out.slice(0, 200)}`)
    }
    const fixture: AstFixture = { command, pwshVersion: version, image: digest, parseScriptSha256: hash, output }
    const file = `${slug}.json`
    writeFileSync(join(AST_FIXTURE_DIR, file), JSON.stringify(fixture, null, 2) + '\n')
    written.add(file)
  })
  for (const file of readdirSync(AST_FIXTURE_DIR)) {
    if (file.endsWith('.json') && !written.has(file)) rmSync(join(AST_FIXTURE_DIR, file))
  }
  process.stdout.write(
    `wrote ${written.size} fixtures (pwsh ${version}) to ${AST_FIXTURE_DIR.slice(REPO_ROOT.length + 1)}\n`,
  )
}

if (process.argv.includes(RECORD_FLAG)) {
  await recordInChild()
} else {
  mkdirSync(AST_FIXTURE_DIR, { recursive: true })
  await main()
}
