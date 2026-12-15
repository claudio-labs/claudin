// Pins the shell-rc helpers the installer, the auto-updater and /doctor use,
// ahead of their move to platform/install/ (plan: arch slice ownership, A4):
// where each rc file lives (ZDOTDIR for zsh), which `alias claude=` lines
// count as the installer's own and get filtered, how an alias target is
// extracted, and when that target counts as valid.
//
// Every read goes through a mkdtemp HOME passed as `options.homedir`, and the
// installer's own path (getLocalClaudePath) follows CLAUDIN_CONFIG_DIR, which
// points at a temp dir for the whole file. Nothing is out of reach.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { getLocalClaudePath } from 'src/platform/install/localInstaller.js'
import {
  CLAUDE_ALIAS_REGEX,
  filterClaudeAliases,
  findClaudeAlias,
  findValidClaudeAlias,
  getShellConfigPaths,
  readFileLines,
  writeFileLines,
} from 'src/platform/install/shellConfig.js'

let configDir: string
let priorConfigDir: string | undefined
let home: string

beforeAll(() => {
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), 'shell-config-cfg-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'shell-config-home-'))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function writeRc(rel: string, content: string): string {
  const path = join(home, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
  return path
}

const opts = (env: Record<string, string | undefined> = {}) => ({ homedir: home, env })

describe('getShellConfigPaths', () => {
  test('zsh, bash and fish under the given home', () => {
    expect(getShellConfigPaths({ homedir: '/h', env: {} })).toEqual({
      zsh: '/h/.zshrc',
      bash: '/h/.bashrc',
      fish: '/h/.config/fish/config.fish',
    })
  })

  test('ZDOTDIR moves only the zshrc; an empty one is ignored', () => {
    expect(getShellConfigPaths({ homedir: '/h', env: { ZDOTDIR: '/z' } })).toEqual({
      zsh: '/z/.zshrc',
      bash: '/h/.bashrc',
      fish: '/h/.config/fish/config.fish',
    })
    expect(getShellConfigPaths({ homedir: '/h', env: { ZDOTDIR: '' } }).zsh).toBe('/h/.zshrc')
  })

  test('with no options it reads the OS home and process.env', () => {
    const zshDir = process.env.ZDOTDIR || homedir()
    expect(getShellConfigPaths()).toEqual({
      zsh: join(zshDir, '.zshrc'),
      bash: join(homedir(), '.bashrc'),
      fish: join(homedir(), '.config/fish/config.fish'),
    })
  })
})

describe('CLAUDE_ALIAS_REGEX', () => {
  test('matches an alias named exactly claude, with any spacing', () => {
    expect(CLAUDE_ALIAS_REGEX.test('alias claude=/x')).toBe(true)
    expect(CLAUDE_ALIAS_REGEX.test('   alias   claude  =  "/x"')).toBe(true)
    expect(CLAUDE_ALIAS_REGEX.test('alias claudex=/x')).toBe(false)
    expect(CLAUDE_ALIAS_REGEX.test('# alias claude=/x')).toBe(false)
    expect(CLAUDE_ALIAS_REGEX.test('export claude=/x')).toBe(false)
  })
})

describe('filterClaudeAliases', () => {
  test('the installer path is the config dir local install', () => {
    expect(getLocalClaudePath()).toBe(join(configDir, 'local', 'claudin'))
  })

  test('drops the installer alias in every quoting form and reports it', () => {
    const target = getLocalClaudePath()
    for (const line of [
      `alias claude="${target}"`,
      `alias claude='${target}'`,
      `alias claude=${target}`,
      `  alias claude = "${target}"`,
      `alias claude=${target}   # added by installer`,
    ]) {
      expect(filterClaudeAliases(['export A=1', line, 'echo hi'])).toEqual({
        filtered: ['export A=1', 'echo hi'],
        hadAlias: true,
      })
    }
  })

  test('keeps a user alias that points anywhere else', () => {
    const lines = ['alias claude="/usr/local/bin/claude"', 'alias claude=~/bin/claude', `alias claude="${getLocalClaudePath()}-old"`]
    expect(filterClaudeAliases(lines)).toEqual({ filtered: lines, hadAlias: false })
  })

  test('keeps an alias line with no target, and every non-alias line', () => {
    const lines = ['alias claude=', 'alias claudex="x"', '', 'PATH=$PATH:/x']
    expect(filterClaudeAliases(lines)).toEqual({ filtered: lines, hadAlias: false })
  })

  test('removes every installer alias and keeps the rest in order', () => {
    const target = getLocalClaudePath()
    const out = filterClaudeAliases([`alias claude="${target}"`, 'a', `alias claude='${target}'`, 'alias claude=/mine', 'b'])
    expect(out).toEqual({ filtered: ['a', 'alias claude=/mine', 'b'], hadAlias: true })
  })
})

describe('readFileLines / writeFileLines', () => {
  test('a missing file is null', async () => {
    expect(await readFileLines(join(home, 'nope'))).toBeNull()
  })

  test('a path through a regular file is null (ENOTDIR counts as inaccessible)', async () => {
    const file = writeRc('.bashrc', 'x')
    expect(await readFileLines(join(file, 'child'))).toBeNull()
  })

  test('any other read error is thrown', async () => {
    const err = await readFileLines(home).catch((e: unknown) => e)
    expect((err as NodeJS.ErrnoException).code).toBe('EISDIR')
  })

  test('splits on \\n, keeping the empty tail of a trailing newline', async () => {
    expect(await readFileLines(writeRc('.bashrc', 'one\ntwo\n'))).toEqual(['one', 'two', ''])
  })

  test('writes lines joined by \\n, truncating what was there, and round-trips', async () => {
    const path = writeRc('.zshrc', 'old content that is longer than the new one\n')
    await writeFileLines(path, ['a', 'b', ''])
    expect(readFileSync(path, 'utf8')).toBe('a\nb\n')
    expect(await readFileLines(path)).toEqual(['a', 'b', ''])
  })

  test('creates the file when it does not exist', async () => {
    const path = join(home, 'fresh-rc')
    await writeFileLines(path, ['x'])
    expect(readFileSync(path, 'utf8')).toBe('x')
  })
})

describe('findClaudeAlias', () => {
  test('no rc files: null', async () => {
    expect(await findClaudeAlias(opts())).toBeNull()
  })

  test('finds an alias in .bashrc, quoted or not', async () => {
    writeRc('.bashrc', 'export X=1\nalias claude="/opt/claude/bin/claude"\n')
    expect(await findClaudeAlias(opts())).toBe('/opt/claude/bin/claude')
    writeRc('.bashrc', "alias claude='/q/claude' # note\n")
    expect(await findClaudeAlias(opts())).toBe('/q/claude')
    writeRc('.bashrc', 'alias claude=/bare/claude --flag\n')
    expect(await findClaudeAlias(opts())).toBe('/bare/claude')
  })

  test('zsh is read before bash, and bash before fish', async () => {
    writeRc('.config/fish/config.fish', "alias claude='/from/fish'\n")
    expect(await findClaudeAlias(opts())).toBe('/from/fish')
    writeRc('.bashrc', 'alias claude=/from/bash\n')
    expect(await findClaudeAlias(opts())).toBe('/from/bash')
    writeRc('.zshrc', 'alias claude=/from/zsh\n')
    expect(await findClaudeAlias(opts())).toBe('/from/zsh')
  })

  test('the zshrc is read from ZDOTDIR when it is set', async () => {
    writeRc('.zshrc', 'alias claude=/home/zshrc\n')
    writeRc('zdot/.zshrc', 'alias claude=/zdot/zshrc\n')
    expect(await findClaudeAlias(opts({ ZDOTDIR: join(home, 'zdot') }))).toBe('/zdot/zshrc')
  })

  test('an alias with spaces around = matches the regex but yields no target', async () => {
    writeRc('.bashrc', 'alias claude = "/spaced"\n')
    expect(await findClaudeAlias(opts())).toBeNull()
    writeRc('.bashrc', 'alias claude = "/spaced"\nalias claude=/second\n')
    expect(await findClaudeAlias(opts())).toBe('/second')
  })

  test('an empty alias target is skipped', async () => {
    writeRc('.bashrc', 'alias claude=""\n')
    expect(await findClaudeAlias(opts())).toBeNull()
  })
})

describe('findValidClaudeAlias', () => {
  test('no alias: null', async () => {
    expect(await findValidClaudeAlias(opts())).toBeNull()
  })

  test('an alias to an existing file is returned as written', async () => {
    const bin = writeRc('bin/claude', '#!/bin/sh\n')
    writeRc('.bashrc', `alias claude=${bin}\n`)
    expect(await findValidClaudeAlias(opts())).toBe(bin)
  })

  test('a ~ target is expanded against the given home, and returned unexpanded', async () => {
    writeRc('bin/claude', '#!/bin/sh\n')
    writeRc('.bashrc', 'alias claude=~/bin/claude\n')
    expect(await findValidClaudeAlias(opts())).toBe('~/bin/claude')
  })

  test('a symlink to a file counts', async () => {
    const real = writeRc('real/claude', '#!/bin/sh\n')
    const link = join(home, 'link-claude')
    symlinkSync(real, link)
    writeRc('.bashrc', `alias claude=${link}\n`)
    expect(await findValidClaudeAlias(opts())).toBe(link)
  })

  test('a missing target, a dangling symlink and a directory are all invalid', async () => {
    writeRc('.bashrc', `alias claude=${join(home, 'missing')}\n`)
    expect(await findValidClaudeAlias(opts())).toBeNull()

    const dangling = join(home, 'dangling')
    symlinkSync(join(home, 'nowhere'), dangling)
    writeRc('.bashrc', `alias claude=${dangling}\n`)
    expect(await findValidClaudeAlias(opts())).toBeNull()

    mkdirSync(join(home, 'adir'))
    writeRc('.bashrc', `alias claude=${join(home, 'adir')}\n`)
    expect(await findValidClaudeAlias(opts())).toBeNull()
  })
})
