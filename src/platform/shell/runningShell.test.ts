import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getShellCompletions } from 'src/platform/bash/shellCompletion.js'
import {
  describeShell,
  findSuitableShell,
  shellCandidates,
  shellKindOf,
} from 'src/platform/shell/runningShell.js'

describe('shellKindOf', () => {
  test('reads the file name, never the folders above it', () => {
    expect(shellKindOf('/bin/bash')).toBe('bash')
    expect(shellKindOf('/opt/homebrew/bin/zsh-5.9')).toBe('zsh')
    expect(shellKindOf('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('bash')
    expect(shellKindOf('/home/bashir/.nix-profile/bin/zsh')).toBe('zsh')
    expect(shellKindOf('/home/bashir/.nix-profile/bin/fish')).toBeNull()
    expect(shellKindOf(undefined)).toBeNull()
  })
})

describe('shellCandidates', () => {
  const found = { bash: '/usr/bin/bash', zsh: '/usr/bin/zsh' }

  test('a bash or zsh login shell comes first, then the same kind elsewhere', () => {
    const zsh = shellCandidates('/opt/zsh', found)
    expect(zsh.slice(0, 3)).toEqual(['/opt/zsh', '/usr/bin/zsh', '/bin/zsh'])
    expect(zsh.at(-1)).toBe('/usr/bin/bash')
    expect(shellCandidates('/bin/bash', found).slice(0, 2)).toEqual(['/bin/bash', '/usr/bin/bash'])
  })

  test('any other login shell, or none, runs commands in bash before zsh', () => {
    for (const login of ['/usr/bin/fish', '/bin/tcsh', undefined]) {
      const order = shellCandidates(login, found)
      expect(order[0]).toBe('/usr/bin/bash')
      expect(order).not.toContain(login as string)
      expect(order.at(-1)).toBe('/usr/bin/zsh')
    }
  })
})

describe('describeShell', () => {
  test('names the shell that runs, and the login shell when it is another one', () => {
    expect(describeShell('/usr/bin/bash', '/usr/bin/bash', 'linux')).toBe('bash')
    expect(describeShell('/usr/bin/bash', undefined, 'linux')).toBe('bash')
    expect(describeShell('/usr/bin/bash', '/usr/bin/fish', 'linux')).toBe(
      "bash (the user's login shell is /usr/bin/fish)",
    )
  })

  test('the bash macOS ships is 3.2, and says what it lacks', () => {
    expect(describeShell('/bin/bash', '/bin/bash', 'darwin')).toStartWith('bash 3.2 (')
    expect(describeShell('/opt/homebrew/bin/bash', '/bin/bash', 'darwin')).toBe('bash')
    expect(describeShell('/bin/bash', '/bin/bash', 'linux')).toBe('bash')
  })

  test('no shell at all is said, not guessed', () => {
    expect(describeShell(null, '/bin/ash', 'linux')).toBe('none found (commands need bash or zsh)')
  })

  test('zsh says where it is not bash', () => {
    const text = describeShell('/bin/zsh', '/bin/zsh', 'darwin')
    expect(text).toStartWith('zsh (an unquoted $VAR splits into words, as in bash, but arrays start at 1; ')
    expect(text).toContain('write "${V}:x"')
  })
})

describe('findSuitableShell', () => {
  let dir: string
  const saved = { SHELL: process.env.SHELL, CLAUDIN_SHELL: process.env.CLAUDIN_SHELL }
  function set(name: 'SHELL' | 'CLAUDIN_SHELL', value: string | undefined): void {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    findSuitableShell.cache.clear?.()
  }
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'running-shell-'))
    mkdirSync(join(dir, 'bash-tools'))
    writeFileSync(join(dir, 'bash-tools', 'fish'), '#!/bin/sh\n')
    chmodSync(join(dir, 'bash-tools', 'fish'), 0o755)
    symlinkSync('/bin/bash', join(dir, 'bash'))
  })
  afterAll(() => {
    set('SHELL', saved.SHELL)
    set('CLAUDIN_SHELL', saved.CLAUDIN_SHELL)
    rmSync(dir, { recursive: true, force: true })
  })

  test('a fish under a folder named bash-tools is not taken for bash', async () => {
    set('CLAUDIN_SHELL', undefined)
    set('SHELL', join(dir, 'bash-tools', 'fish'))
    expect(shellKindOf(await findSuitableShell())).toBe('bash')
    expect(await findSuitableShell()).not.toStartWith(dir)
  })

  test('CLAUDIN_SHELL wins over SHELL, and the answer holds for the session', async () => {
    set('SHELL', '/bin/sh')
    set('CLAUDIN_SHELL', join(dir, 'bash'))
    expect(await findSuitableShell()).toBe(join(dir, 'bash'))
    delete process.env.CLAUDIN_SHELL
    expect(await findSuitableShell()).toBe(join(dir, 'bash'))
  })

  test('the ! completion asks the shell that runs, whatever SHELL says', async () => {
    set('CLAUDIN_SHELL', '/bin/bash')
    for (const login of ['/usr/bin/fish', '/bin/zsh']) {
      set('SHELL', login)
      const items = await getShellCompletions('cat /et', 7, new AbortController().signal)
      expect(items.map(item => item.displayText)).toEqual(['/etc/'])
    }
  })
})
