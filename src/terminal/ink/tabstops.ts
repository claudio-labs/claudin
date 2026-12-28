// Tab expansion, inspired by Ghostty's Tabstops.zig
// Uses 8-column intervals (POSIX default, hardcoded in terminals like Ghostty)

import { stringWidth } from 'src/terminal/ink/stringWidth.js'
import { createTokenizer } from 'src/terminal/ink/termio/tokenize.js'

const DEFAULT_TAB_INTERVAL = 8

export function expandTabs(
  text: string,
  interval = DEFAULT_TAB_INTERVAL,
): string {
  if (!text.includes('\t')) {
    return text
  }

  const tokenizer = createTokenizer()
  const tokens = tokenizer.feed(text)
  tokens.push(...tokenizer.flush())

  let result = ''
  let column = 0

  for (const token of tokens) {
    if (token.type === 'sequence') {
      result += token.value
    } else {
      const parts = token.value.split(/(\t|\n)/)
      for (const part of parts) {
        if (part === '\t') {
          const spaces = interval - (column % interval)
          result += ' '.repeat(spaces)
          column += spaces
        } else if (part === '\n') {
          result += part
          column = 0
        } else {
          result += part
          column += stringWidth(part)
        }
      }
    }
  }

  return result
}

const INDENT_RE = /^[ \t]*/

/**
 * A line of code the way a diff draws it: for each character of `code`, itself
 * or the spaces a tab takes. An indenting tab takes two columns, as
 * convertLeadingTabsToSpaces draws it in an Edit's patch. Any other goes to the
 * next tab stop, counted from the end of the indentation: that is drawn
 * narrower than in the file, and text lined up with tabs has to stay so.
 */
export function drawCodeTabs(code: string): string[] {
  const drawn = code.split('')
  let start = INDENT_RE.exec(code)?.[0].length ?? 0
  for (let i = 0; i < start; i++) {
    if (code[i] === '\t') drawn[i] = '  '
  }
  let column = 0
  for (let i = code.indexOf('\t', start); i !== -1; i = code.indexOf('\t', start)) {
    column += stringWidth(code.slice(start, i))
    const width = DEFAULT_TAB_INTERVAL - (column % DEFAULT_TAB_INTERVAL)
    drawn[i] = ' '.repeat(width)
    column += width
    start = i + 1
  }
  return drawn
}
