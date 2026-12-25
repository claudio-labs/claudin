import stripAnsi from 'strip-ansi'

const LINE_BREAK_RE = /[\r\n]+/
/** What a one-line display can use of a line; a poll can print a page on one. */
const MAX_CHARS = 300

/** The last line with text in it, without its colours. A progress bar rewrites its line with \r, so that ends one too. */
export function lastLineOf(output: string | undefined): string | undefined {
  return stripAnsi(output ?? '')
    .split(LINE_BREAK_RE)
    .map(line => line.trim())
    .findLast(line => line !== '')
    ?.slice(0, MAX_CHARS)
}
