// Python scanner — indentation based.

import {
  leadingIndent,
  linesInLiterals,
  MAX_SIGNATURE_CHARS,
} from 'src/tools/shared/codeOutline/internal.js'
import { findDocLineCLike } from 'src/tools/shared/codeOutline/clike/scan.js'
import type { LiteralSpan } from 'src/tools/shared/codeOutline/mask/core.js'
import { maskPython } from 'src/tools/shared/codeOutline/mask/languages.js'
import type {
  SymbolEntry,
  SymbolKind,
} from 'src/tools/shared/codeOutline/types.js'

const RE_PY_DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/
const RE_PY_CLASS = /^class\s+([A-Za-z_]\w*)/
const PY_DOC_PREFIXES = ['@', '#']

export function scanPython(source: string): SymbolEntry[] {
  const lines = source.split('\n')
  const literals: LiteralSpan[] = []
  const masked = maskPython(source, null, literals).split('\n')
  const carriesOn = carriedLines(masked, linesInLiterals(source, literals))

  type PyCandidate = {
    line: number
    indent: number
    name: string
    kind: SymbolKind
  }
  const candidates: PyCandidate[] = []
  for (let L = 0; L < lines.length; L++) {
    const trimmed = masked[L]!.trim()
    let m = RE_PY_DEF.exec(trimmed)
    if (m) {
      candidates.push({
        line: L,
        indent: leadingIndent(lines[L]!),
        name: m[1]!,
        kind: 'function',
      })
      continue
    }
    m = RE_PY_CLASS.exec(trimmed)
    if (m) {
      candidates.push({
        line: L,
        indent: leadingIndent(lines[L]!),
        name: m[1]!,
        kind: 'class',
      })
    }
  }

  const bodies = candidates.map(c => ({ ...c, end: bodyEndOf(c, lines, carriesOn) }))
  const out: SymbolEntry[] = []
  for (const c of bodies) {
    // depth = number of ancestor candidates strictly containing this one.
    let depthCount = 0
    for (const other of bodies) {
      if (
        other !== c &&
        other.indent < c.indent &&
        other.line < c.line &&
        c.end <= other.end
      ) {
        depthCount++
      }
    }
    const docLine = findDocLineCLike(lines, masked, c.line, PY_DOC_PREFIXES, true)
    out.push({
      name: c.name,
      kind: c.kind === 'class' ? 'class' : depthCount > 0 ? 'method' : 'function',
      signature: trimPySignature(lines[c.line]!),
      startLine: c.line + 1,
      endLine: c.end + 1,
      depth: depthCount,
      ...(docLine !== undefined && { docLine: docLine + 1 }),
    })
  }
  return out.sort((a, b) => a.startLine - b.startLine)
}

/**
 * For each line, whether it starts inside a bracket or a string: its
 * indentation then says nothing. No `def` or `class` starts inside a bracket,
 * so one still open there was never closed, or is a quote the mask misread
 * (`f"{"(" if x else ""}"`): what it seemed to carry is taken back.
 */
function carriedLines(masked: readonly string[], inLiteral: ReadonlySet<number>): boolean[] {
  const carried = masked.map((_, i) => inLiteral.has(i))
  let depth = 0
  let opening = 0 // the line the open bracket is on
  const takeBack = (to: number): void => {
    for (let i = opening + 1; i < to; i++) carried[i] = inLiteral.has(i)
    depth = 0
  }
  for (const [i, code] of masked.entries()) {
    if (depth > 0 && (RE_PY_DEF.test(code.trim()) || RE_PY_CLASS.test(code.trim()))) takeBack(i)
    if (depth > 0) carried[i] = true
    else opening = i
    for (const ch of code) {
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--
    }
  }
  if (depth > 0) takeBack(masked.length)
  return carried
}

/**
 * The last line of a declaration: its signature's own lines, then whatever is
 * indented under it, up to the next code at its margin. A comment at the
 * margin decides nothing, since a body may go on below it.
 */
function bodyEndOf(
  c: { line: number; indent: number },
  lines: readonly string[],
  carriesOn: readonly boolean[],
): number {
  let end = c.line
  for (let i = c.line + 1; i < lines.length; i++) {
    const text = lines[i]!.trim()
    if (carriesOn[i] || (text !== '' && leadingIndent(lines[i]!) > c.indent)) end = i
    else if (text !== '' && !text.startsWith('#')) break
  }
  return end
}

function trimPySignature(raw: string): string {
  let s = raw.trim()
  const colon = s.indexOf(':')
  if (colon >= 0) s = s.slice(0, colon).trim()
  if (s.length > MAX_SIGNATURE_CHARS) {
    s = s.slice(0, MAX_SIGNATURE_CHARS).trimEnd() + '…'
  }
  return s
}
