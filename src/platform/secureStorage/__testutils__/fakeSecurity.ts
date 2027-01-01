/**
 * A macOS `security` for suites, on any platform: an executable first on PATH
 * over a folder of items. The code under test spawns it as it spawns the real
 * one, and no Keychain is touched.
 *
 * It answers like the real tool where that matters here: exit 44 for an item
 * that is not there, exit 36 for one that cannot be read, and hex for one with
 * a byte outside ASCII (the hex, and 44 in a locked Keychain too, checked on
 * macOS 26, 2027-01-01).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { clearKeychainCache, keychainCacheState } from 'src/platform/secureStorage/macOsKeychainHelpers.js'

const SCRIPT = `
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs')

const fileOf = service => __dirname + '/items/' + encodeURIComponent(service)

function run([operation, ...args]) {
  const option = {}
  for (let i = 0; i < args.length; i++) if (/^-[asX]$/.test(args[i])) option[args[i][1]] = args[++i]
  appendFileSync(__dirname + '/calls', operation.split('-')[0] + ' ' + option.s + '\\n')
  const file = fileOf(option.s)
  const refused = kind => existsSync(file + '.' + kind)
  if (operation === 'add-generic-password') {
    if (refused('unwritable')) return 1
    writeFileSync(file, Buffer.from(option.X, 'hex'))
    return 0
  }
  if (refused('unreadable')) return 36
  const data = existsSync(file) ? readFileSync(file) : null
  if (operation === 'delete-generic-password') rmSync(file, { force: true })
  else {
    if (data) console.log(data.some(byte => byte > 126 || byte < 32) ? data.toString('hex') : data.toString())
    giveTurn()
  }
  return data ? 0 : 44
}

function giveTurn() {
  const file = __dirname + '/turn'
  if (!existsSync(file)) return
  const turn = JSON.parse(readFileSync(file, 'utf8'))
  turn.afterReads--
  writeFileSync(file, JSON.stringify(turn))
  if (turn.afterReads > 0) return
  rmSync(file)
  for (const [service, item] of Object.entries(turn.items)) writeFileSync(fileOf(service), JSON.stringify(item))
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
  /** Another process writes these items, and this one does not know. */
  leave: (items: Record<string, unknown>) => void
  /** The same, after that many more reads of this process. */
  giveTurn: (afterReads: number, items: Record<string, unknown>) => void
  /** Every call since the last time this was asked, as `find Claudin-credentials`. */
  calls: () => string[]
  restore: () => void
}

/** What a new process knows of the Keychain: nothing. */
export function forgetKeychain(): void {
  clearKeychainCache()
  keychainCacheState.item = null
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
  forgetKeychain()

  const fileOf = (service: string): string => join(items, encodeURIComponent(service))
  const leave = (left: Record<string, unknown>): void => {
    for (const [service, data] of Object.entries(left)) writeFileSync(fileOf(service), JSON.stringify(data))
  }
  return {
    item: service => (existsSync(fileOf(service)) ? JSON.parse(readFileSync(fileOf(service), 'utf8')) : undefined),
    put: (service, data) => {
      leave({ [service]: data })
      clearKeychainCache()
    },
    leave,
    refuse: (service, kind) => writeFileSync(`${fileOf(service)}.${kind}`, ''),
    allow: service => {
      for (const kind of ['unreadable', 'unwritable']) rmSync(`${fileOf(service)}.${kind}`, { force: true })
    },
    giveTurn: (afterReads, left) => writeFileSync(join(dir, 'turn'), JSON.stringify({ afterReads, items: left })),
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
      forgetKeychain()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
