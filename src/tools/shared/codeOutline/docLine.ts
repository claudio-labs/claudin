// Where the comments and decorators above a declaration begin.

import { leadingIndent } from 'src/tools/shared/codeOutline/internal.js'

/** A pair with no other inside, type arguments included: what a decorator is called with. */
const RE_INNER_PAIR = /[([{][^()[\]{}]*[)\]}]|<(?:[=-]>|[^<>()[\]{}])*>/g
/** Decorators without their arguments, then at most the modifiers of the declaration below. */
const RE_DECORATORS = /^\s*(?:[@#]\S*(?:\s+|$))*(?:(?:abstract|declare|default|export|fileprivate|final|internal|open|override|private|protected|public|sealed|static)\b\s*)*$/

/** Whether `code` is decorators, with at most modifiers after them: `#[derive(…)]`, `@A @B({ … }) export`, not `@A class B {}`. */
function isDecorators(code: string): boolean {
  let bare = code
  for (let before = ''; bare !== before; ) {
    before = bare
    bare = bare.replace(RE_INNER_PAIR, '')
  }
  return RE_DECORATORS.test(bare)
}

/**
 * The line the decorators that end on line `close` open on — `@Component({`
 * … `})`, `#[derive(` … `)]` — or undefined when that line ends none. The
 * walk stops where the brackets balance, so a body that closes right above
 * costs its own lines; a `parametrize` table can be 600 of them.
 */
function decoratorOpening(masked: readonly string[], close: number, prefixes: readonly string[]): number | undefined {
  let open = 0
  for (let i = close; i >= 0; i--) {
    const code = masked[i]!
    for (const ch of code) {
      if (ch === ')' || ch === ']' || ch === '}') open++
      else if (ch === '(' || ch === '[' || ch === '{') open--
    }
    if (open > 0) continue
    if (!prefixes.some(p => code.trimStart().startsWith(p))) return undefined
    return isDecorators(masked.slice(i, close + 1).join('\n')) ? i : undefined
  }
  return undefined
}

/** A line where a block comment ends, unless it is one held in the text of another. */
const RE_COMMENT_END = /^\s*\/\*.*\*\/|^(?:(?!\/\*).)*\*\//

/**
 * The line the block comment over line `close` opens on, or undefined when
 * there is none or code shares its lines. Its own text may have a line that
 * starts with `/*`, so the opening is the topmost one below the comment before.
 */
function blockCommentOpening(lines: readonly string[], masked: readonly string[], close: number): number | undefined {
  let opening: number | undefined
  for (let i = close; i >= 0 && masked[i]!.trim() === '' && (i === close || !RE_COMMENT_END.test(lines[i]!)); i--) {
    if (lines[i]!.trimStart().startsWith('/*')) opening = i
  }
  return opening
}

/**
 * The first line of the comments and decorators directly above `start`. A
 * block comment and a decorator call are taken whole, and line comments that
 * open deeper than the declaration are left to the body above. `prefixes`
 * start the language's decorators, and its line comments when `//` does not.
 */
export function findDocLine(
  lines: readonly string[],
  masked: readonly string[],
  start: number,
  prefixes: readonly string[],
): number | undefined {
  const margin = leadingIndent(lines[start]!)
  const isLineComment = (i: number): boolean => {
    const text = lines[i]?.trim()
    return !!text && masked[i]!.trim() === '' && (text.startsWith('//') || prefixes.some(p => text.startsWith(p)))
  }
  /** Where the comment or decorator that ends on line `i` starts. */
  const openingOf = (i: number): number | undefined => {
    const text = lines[i]?.trim()
    if (!text || text.startsWith('#!')) return undefined
    if (masked[i]!.trim() !== '') return decoratorOpening(masked, i, prefixes)
    if (!isLineComment(i)) return blockCommentOpening(lines, masked, i)
    let top = i
    while (isLineComment(top) && leadingIndent(lines[top]!) > margin) top--
    return isLineComment(top) ? top : undefined
  }
  let doc: number | undefined
  for (let i = openingOf(start - 1); i !== undefined; i = openingOf(i - 1)) doc = i
  return doc
}
