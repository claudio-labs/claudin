// tsconfig/jsconfig `compilerOptions.paths` and `baseUrl`, read the way tsc
// reads them, for the path resolver: the nearest config up from a file, JSONC
// (comments, trailing commas), `extends` followed — a relative path, or a
// package's config under node_modules — with the child overriding the base.
// `paths` resolve against `baseUrl` when one is set, else against the
// directory of the config that declared them.

import { dirname, isAbsolute, join, resolve } from 'path'

import { safeParseJSONC } from 'src/shared/data/json.js'

/** One target of an alias, absolute: what precedes and follows its `*`. */
type AliasTarget = { prefix: string; suffix: string }

type PathAlias = {
  /** The key as written: `src/*`, `@/*`, `~config`. */
  key: string
  prefix: string
  suffix: string
  /** False for a key with no `*`, which matches only itself. */
  wildcard: boolean
  targets: readonly AliasTarget[]
}

export type AliasConfig = {
  /** Absolute, or null when no config in the chain sets one. */
  baseUrl: string | null
  aliases: readonly PathAlias[]
}

/** What the reader needs from a MoveContext. */
export type ConfigReader = {
  root: string
  readConfig(absPath: string): string | null
}

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json']

/** A chain longer than this is a cycle tsc would refuse too. */
const MAX_EXTENDS_DEPTH = 16

type RawOptions = {
  baseUrl?: string
  paths?: Record<string, unknown>
  /** The directory `paths` resolve against when there is no baseUrl. */
  pathsBase?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The config file an `extends` entry names, or null when none can be read. */
function resolveExtends(entry: string, fromDir: string, reader: ConfigReader): string | null {
  const candidates: string[] = []
  if (entry.startsWith('.') || isAbsolute(entry)) {
    const base = resolve(fromDir, entry)
    candidates.push(base, `${base}.json`)
  } else {
    // A package name: tsc walks node_modules up from the config.
    for (let dir = fromDir; ; dir = dirname(dir)) {
      const base = join(dir, 'node_modules', entry)
      candidates.push(base, `${base}.json`, join(base, 'tsconfig.json'))
      if (dir === reader.root || dirname(dir) === dir) break
    }
  }
  return candidates.find(path => path.endsWith('.json') && reader.readConfig(path) !== null) ?? null
}

function readOptions(configPath: string, reader: ConfigReader, depth: number): RawOptions | null {
  if (depth > MAX_EXTENDS_DEPTH) return null
  const json = safeParseJSONC(reader.readConfig(configPath))
  if (!isRecord(json)) return null
  const dir = dirname(configPath)

  const merged: RawOptions = {}
  const extendsList = Array.isArray(json.extends) ? json.extends : [json.extends]
  for (const entry of extendsList) {
    if (typeof entry !== 'string') continue
    const basePath = resolveExtends(entry, dir, reader)
    const base = basePath ? readOptions(basePath, reader, depth + 1) : null
    if (base) Object.assign(merged, base)
  }

  const options = isRecord(json.compilerOptions) ? json.compilerOptions : {}
  if (typeof options.baseUrl === 'string') merged.baseUrl = resolve(dir, options.baseUrl)
  if (isRecord(options.paths)) {
    merged.paths = options.paths
    merged.pathsBase = dir
  }
  return merged
}

/** `./src/` → `/repo/src/`: `resolve` drops the trailing slash a `*` relies on. */
function absolutePrefix(base: string, before: string): string {
  if (before === '') return `${base}/`
  const abs = resolve(base, before)
  return before.endsWith('/') ? `${abs}/` : abs
}

function toAlias(key: string, targets: unknown, base: string): PathAlias | null {
  if (!Array.isArray(targets)) return null
  const star = key.indexOf('*')
  // tsc accepts at most one `*` per pattern.
  if (star !== key.lastIndexOf('*')) return null
  const parsed: AliasTarget[] = []
  for (const target of targets) {
    if (typeof target !== 'string') continue
    const targetStar = target.indexOf('*')
    if (targetStar !== target.lastIndexOf('*')) continue
    if (star < 0) {
      parsed.push({ prefix: resolve(base, target), suffix: '' })
    } else if (targetStar >= 0) {
      parsed.push({
        prefix: absolutePrefix(base, target.slice(0, targetStar)),
        suffix: target.slice(targetStar + 1),
      })
    }
  }
  if (parsed.length === 0) return null
  return star < 0
    ? { key, prefix: key, suffix: '', wildcard: false, targets: parsed }
    : { key, prefix: key.slice(0, star), suffix: key.slice(star + 1), wildcard: true, targets: parsed }
}

/** The aliases one config file declares, its `extends` chain included; null when it cannot be read. */
export function readAliasConfig(configPath: string, reader: ConfigReader): AliasConfig | null {
  const options = readOptions(configPath, reader, 0)
  if (!options) return null
  const baseUrl = options.baseUrl ?? null
  const base = baseUrl ?? options.pathsBase ?? dirname(configPath)
  const aliases: PathAlias[] = []
  for (const [key, targets] of Object.entries(options.paths ?? {})) {
    const alias = toAlias(key, targets, base)
    if (alias) aliases.push(alias)
  }
  return { baseUrl, aliases }
}

/**
 * The alias config that governs a file in `fromDir`: the nearest tsconfig.json
 * (or jsconfig.json) walking up to the project root. `memo` is keyed by
 * directory and by config path, and is the caller's to scope (one per move).
 */
export function nearestAliasConfig(
  fromDir: string,
  reader: ConfigReader,
  memo: Map<string, AliasConfig | null>,
): AliasConfig | null {
  const visited: string[] = []
  let found: AliasConfig | null = null
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const cached = memo.get(`dir:${dir}`)
    if (cached !== undefined) {
      found = cached
      break
    }
    visited.push(dir)
    const configPath = CONFIG_NAMES.map(name => join(dir, name)).find(path => reader.readConfig(path) !== null)
    if (configPath) {
      const key = `config:${configPath}`
      const config = memo.has(key) ? (memo.get(key) ?? null) : readAliasConfig(configPath, reader)
      memo.set(key, config)
      found = config
      break
    }
    if (dir === reader.root || dirname(dir) === dir) break
  }
  for (const dir of visited) memo.set(`dir:${dir}`, found)
  return found
}

/** A spec an alias rewrote: the alias, the target it was tried against, and the path it names there. */
export type AliasMatch = { alias: PathAlias; target: AliasTarget; path: string }

/**
 * The paths `spec` maps to, in the order tsc tries them: the matching key with
 * the longest prefix wins (an exact key beats every wildcard), then its targets
 * in their declared order.
 */
export function aliasMatches(spec: string, config: AliasConfig): AliasMatch[] {
  let best: { alias: PathAlias; star: string } | null = null
  for (const alias of config.aliases) {
    if (!alias.wildcard) {
      if (spec === alias.key) {
        best = { alias, star: '' }
        break
      }
      continue
    }
    if (spec.length < alias.prefix.length + alias.suffix.length) continue
    if (!spec.startsWith(alias.prefix) || !spec.endsWith(alias.suffix)) continue
    if (best && best.alias.prefix.length >= alias.prefix.length) continue
    best = { alias, star: spec.slice(alias.prefix.length, spec.length - alias.suffix.length) }
  }
  if (!best) return []
  const { alias, star } = best
  return alias.targets.map(target => ({
    alias,
    target,
    path: alias.wildcard ? `${target.prefix}${star}${target.suffix}` : target.prefix,
  }))
}

/** `absPath` spelled through `alias` again, or null when it no longer sits under the alias's target. */
export function specifierThroughAlias(alias: PathAlias, target: AliasTarget, absPath: string): string | null {
  if (!alias.wildcard) return absPath === target.prefix ? alias.key : null
  if (absPath.length <= target.prefix.length + target.suffix.length) return null
  if (!absPath.startsWith(target.prefix) || !absPath.endsWith(target.suffix)) return null
  const star = absPath.slice(target.prefix.length, absPath.length - target.suffix.length)
  return `${alias.prefix}${star}${alias.suffix}`
}
