/**
 * A command with the short variables it opens with written out:
 *
 *   S=/tmp/x; W=$S/repo; cat $S/a.log "$W/b c.ts"   →   cat /tmp/x/a.log "/tmp/x/repo/b c.ts"
 *
 * Models name a long directory first and read under it. Whoever judges the
 * command by its text (the read lane, the read-only check, the permission
 * rules) finds `$S/a.log`, which could be anything, and cannot take a plain
 * read for one. Written out, it is judged by the path it names. What runs is
 * always the command as sent.
 *
 * Only what can mean one thing is written out:
 *
 * - names of one or two letters. `PATH`, `IFS` and `GIT_DIR` mean something to
 *   a shell or a program; of the short ones only `TZ` does, and it only
 *   changes how a time is printed;
 * - values that are one plain word, with nothing left to split or expand;
 * - `$S` and `${S}` outside single quotes. zsh reads more than the name in
 *   `$S:h`, `$S[1]` and `$Sé`, a variable of its own; `$$S` is the process and
 *   an `S`; in `$x$S` a value would join the name before it, and bash takes
 *   the `~` of `~$S` as typed.
 *
 * The command comes back as sent when one of its names is still in it after
 * that (bound again, quoted, used in a way not listed here), and when it holds
 * something the shell reads in an order of its own (`substitute`). The suite
 * runs both texts in zsh and bash and wants the same output.
 */

/**
 * `S=/tmp/x;`, `S="$W/repo" &&`, `S=a` and a newline: the name, and the value
 * as typed. The blanks are the shell's own three: `\s` takes a no-break space
 * too, and after one `S=src` is a command that fails, with `$S` left empty.
 */
const OPENING_RE = /^[ \t\n]*([A-Za-z]{1,2})=("[^"\n]*"|'[^'\n]*'|[^\s;&|<>()"'`\\]+)[ \t]*(?:;(?!;)|&&|\n)[ \t\n]*/
const PLAIN_WORD_RE = /^[\w./@+,:-][\w./@+,:=-]*$/
const USE_RE = /(?<!\$[\w#]*|~)\$(?:\{([A-Za-z]{1,2})\}|([A-Za-z]{1,2})(?![\w:[\u0080-\uffff]))/y
/** A word that could be one of the names. A flag (`-S`) is not one. */
const BARE_NAME_RE = /(?<![\w-])[A-Za-z]{1,2}(?!\w)/g
const COMMAND_INSIDE_RE = /`|\$\(/y
const OUT_OF_ORDER_RE = /<<|(?<!\$)\{|(?<![&<>])&(?![&>])/y
/** How much longer than the command its written-out text may get. `b=$a/$a; c=$b/$b; …` doubles at every name. */
const MAX_GROWTH_CHARS = 10_000

export function writeOutShortVariables(command: string): string {
  const values = new Map<string, string>()
  let rest = command
  for (;;) {
    const opening = OPENING_RE.exec(rest)
    // What the shell binds: the text between the quotes, if any.
    const value = opening && substitute(opening[2]!, values)?.replace(/^(["'])(.*)\1$/, '$2')
    if (!opening || !value || !PLAIN_WORD_RE.test(value)) break
    values.set(opening[1]!, value)
    rest = rest.slice(opening[0].length)
  }
  const written = values.size > 0 ? substitute(rest, values) : null
  if (written === null) return command
  for (const [name] of written.matchAll(BARE_NAME_RE)) if (values.has(name)) return command
  return written
}

/**
 * `text` with every use of a name in `values` written out where the shell
 * expands it. Null when it holds what the shell reads in an order of its own:
 *
 * - a backslash that ends a line, which joins what the text shows apart: to
 *   the shell the name goes on after it, and `$Sx` is another variable;
 * - a command inside, whose quotes start over;
 * - a brace, which bash expands before the variables: `$S{a,b}` is `$Sa $Sb`;
 * - an `&` (not of `&&`, `2>&1` or `&>`), which takes what is chained before it
 *   to a shell of its own: in `S=src && ls & cat $S/a` the `cat` finds no `S`;
 * - a heredoc.
 *
 * Null too when it gets too long to be worth judging.
 */
function substitute(text: string, values: ReadonlyMap<string, string>): string | null {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === '\\' && quote !== "'") {
      if (text[i + 1] === '\n') return null
      out += char + (text[++i] ?? '')
      continue
    }
    if (char === quote) quote = null
    else if (quote === null && (char === '"' || char === "'")) quote = char
    else if (quote !== "'" && matchesAt(COMMAND_INSIDE_RE, text, i)) return null
    else if (quote === null && matchesAt(OUT_OF_ORDER_RE, text, i)) return null
    else if (char === '$' && quote !== "'") {
      USE_RE.lastIndex = i
      const use = USE_RE.exec(text)
      const value = use ? values.get(use[1] ?? use[2]!) : undefined
      if (use && value !== undefined) {
        out += value
        if (out.length > text.length + MAX_GROWTH_CHARS) return null
        i += use[0].length - 1
        continue
      }
    }
    out += char
  }
  return out
}

function matchesAt(sticky: RegExp, text: string, index: number): boolean {
  sticky.lastIndex = index
  return sticky.test(text)
}
