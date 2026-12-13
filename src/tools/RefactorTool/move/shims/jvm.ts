// The JVM languages name a class by its package, so a stub at the old path
// keeps the old package clause and aliases each class from the new one:
// Kotlin with `typealias` (which also constructs it and reaches its
// companion), Scala with a package object's `type` (and a `val` for a
// companion or an object). What an alias cannot carry — a Kotlin top-level
// function, property or object, a Scala trait's companion — leaves the file's
// importers rewritten. Java and Groovy have no alias at all.

import { dirname, relative, sep } from 'path'

import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { parseSource } from 'src/tools/RefactorTool/references/names/jvm.js'
import type { ShimResult, ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const KOTLIN_RE = /\.kts?$/
const SCALA_RE = /\.scala$/
const JAVA_RE = /\.(?:java|groovy)$/
const IDENTIFIER_RE = /^[A-Za-z_]\w*$/

/** The packages before and after: the old clause, and the new directory under the same source root. */
function packages(from: string, to: string, text: string, lang: 'kotlin' | 'scala'): { old: string; next: string } | null {
  const clause = parseSource(text, lang).packages[0]
  if (!clause) return null
  const packagePath = clause.name.split('.').join(sep)
  const oldDir = dirname(from)
  if (!oldDir.endsWith(`${sep}${packagePath}`)) return null
  const root = oldDir.slice(0, oldDir.length - packagePath.length - 1)
  const segments = relative(root, dirname(to)).split(sep)
  if (segments[0] === '..' || !segments.every(segment => IDENTIFIER_RE.test(segment))) return null
  return { old: clause.name, next: segments.join('.') }
}

export const kotlinShim: ShimRow = {
  id: 'kotlin',

  appliesTo(path: string): boolean {
    return KOTLIN_RE.test(path)
  },

  shim({ move, text }): ShimResult {
    const pkgs = packages(move.from, move.to, text ?? '', 'kotlin')
    if (!pkgs) return { cannot: 'its package does not follow its directory, so the new one is unknown' }
    const topLevel = scanSymbols(text ?? '', 'kotlin').filter(entry => entry.depth === 0)
    const unaliasable = topLevel.filter(entry => entry.kind !== 'class' && entry.kind !== 'interface')
    if (unaliasable.length > 0) {
      return { cannot: `a typealias cannot stand in for ${unaliasable.map(entry => entry.name).join(', ')} (a function, property or object)` }
    }
    const lines = topLevel.map(entry => `typealias ${entry.name} = ${pkgs.next}.${entry.name}`)
    return { content: `package ${pkgs.old}\n\n${lines.join('\n')}\n`, says: 'aliases' }
  },
}

export const scalaShim: ShimRow = {
  id: 'scala',

  appliesTo(path: string): boolean {
    return SCALA_RE.test(path)
  },

  shim({ move, text }): ShimResult {
    const pkgs = packages(move.from, move.to, text ?? '', 'scala')
    if (!pkgs) return { cannot: 'its package does not follow its directory, so the new one is unknown' }
    const topLevel = scanSymbols(text ?? '', 'scala').filter(entry => entry.depth === 0)
    const types = new Set(topLevel.filter(entry => entry.kind !== 'object').map(entry => entry.name))
    const values = new Set(
      topLevel.filter(entry => entry.kind === 'object' || entry.signature.startsWith('case class')).map(entry => entry.name),
    )
    const lines = [
      ...[...types].map(name => `  type ${name} = ${pkgs.next}.${name}`),
      ...[...values].map(name => `  val ${name} = ${pkgs.next}.${name}`),
    ]
    if (lines.length === 0) return { cannot: 'it declares nothing a package object could alias' }
    const dot = pkgs.old.lastIndexOf('.')
    const head = dot < 0 ? '' : `package ${pkgs.old.slice(0, dot)}\n\n`
    return { content: `${head}package object ${pkgs.old.slice(dot + 1)} {\n${lines.join('\n')}\n}\n`, says: 'aliases' }
  },
}

export const javaShim: ShimRow = {
  id: 'java',

  appliesTo(path: string): boolean {
    return JAVA_RE.test(path)
  },

  shim(): ShimResult {
    return { cannot: 'Java and Groovy have no alias for a class in another package' }
  },
}
