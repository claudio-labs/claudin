/**
 * A macOS `security` for suites, on any platform: an executable first on PATH
 * over a folder of items. The code under test spawns it as it spawns the real
 * one, and no Keychain is touched.
 *
 * It answers like the real tool where that matters here: exit 44 for an item
 * that is not there, exit 36 for one that cannot be read, and hex for one with
 * a byte outside ASCII (44 and the hex checked on macOS 26, 2027-01-01).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { clearKeychainCache } from 'src/platform/secureStorage/macOsKeychainHelpers.js'

const SCRIPT = `
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs')

function run([operation, ...args]) {
  const option = {}
  for (let i = 0; i < args.length; i++) if (/^-[asX]$/.test(args[i])) option[args[i][1]] = args[++i]
  appendFileSync(__dirname + '/calls', operation.split('-')[0] + ' ' + option.s + '\\n')
  const file = __dirname + '/items/' + encodeURIComponent(option.s)
  const refused = kind => existsSync(file + '.' + kind)
  if (operation === 'add-generic-password') {
    if (refused('unwritable')) return 1
    writeFileSync(file, Buffer.from(option.X, 'hex'))
    return 0
  }
  if (refused('unreadable')) return 36
  if (!existsSync(file)) return 44
  if (operation === 'delete-generic-password') rmSync(file)
  else {
    const data = readFileSync(file)
    console.log(data.some(byte => byte > 126 || byte < 32) ? data.toString('hex') : data.toString())
  }
  return 0
}

const argv = process.argv.slice(2)
if (argv[0] !== '-i') process.exit(run(argv))
let status = 0
for (const line of readFileSync(0, 'utf8').split('\\n')) {
  const words = [...line.matchAll(/"([^"]*)"|(\\S+)/g)].map(match => match[1] ?? match[2])
  if (words.length > 0) status = run(words)
}
process.exit(status)
`

export type FakeSecurity = {
  /** What the item holds; undefined when there is none. */
  item: (service: string) => unknown
  put: (service: string, data: unknown) => void
  /** Make the item answer as under a locked Keychain, or refuse to be written. */
  refuse: (service: string, kind: 'unreadable' | 'unwritable') => void
  allow: (service: string) => void
  /** Every call since the last time this was asked, as `find Claudin-credentials`. */
  calls: () => string[]
  restore: () => void
}

/** Puts the fake on PATH and the process on macOS, until `restore`. */
export function installFakeSecurity(): FakeSecurity {
  const dir = mkdtempSync(join(tmpdir(), 'claudin-fake-security-'))
  const items = join(dir, 'items')
  const calls = join(dir, 'calls')
  mkdirSync(items)
  writeFileSync(join(dir, 'security.cjs'), SCRIPT)
  // Through sh: a long path to bun does not fit in a shebang on every kernel.
  writeFileSync(join(dir, 'security'), `#!/bin/sh\nexec '${process.execPath}' '${dir}/security.cjs' "$@"\n`)
  chmodSync(join(dir, 'security'), 0o755)

  const saved = { PATH: process.env.PATH, USER: process.env.USER }
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  process.env.PATH = `${dir}:${saved.PATH}`
  process.env.USER = 'probe'
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  clearKeychainCache()

  const fileOf = (service: string): string => join(items, encodeURIComponent(service))
  return {
    item: service => (existsSync(fileOf(service)) ? JSON.parse(readFileSync(fileOf(service), 'utf8')) : undefined),
    put: (service, data) => {
      writeFileSync(fileOf(service), JSON.stringify(data))
      clearKeychainCache()
    },
    refuse: (service, kind) => writeFileSync(`${fileOf(service)}.${kind}`, ''),
    allow: service => {
      for (const kind of ['unreadable', 'unwritable']) rmSync(`${fileOf(service)}.${kind}`, { force: true })
    },
    calls: () => {
      const made = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []
      rmSync(calls, { force: true })
      return made
    },
    restore: () => {
      Object.defineProperty(process, 'platform', platform)
      for (const key of ['PATH', 'USER'] as const) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
      clearKeychainCache()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
