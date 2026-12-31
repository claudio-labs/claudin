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
 * - names of one or two letters, which mean nothing to a shell or to a program
 *   that only reads (`PATH`, `IFS` and `GIT_DIR` do);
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
const OPENING_RE = /^[ \t\n]*([A-Za-z]{1,2})=("[^"\n]*"|'[^'\n]*'|[^\s;&|<>()"'`\\]+)[ \t]*(?:;(?!;)|&&|\n)/
const LEADING_BLANKS_RE = /^[ \t\n]+/
const PLAIN_WORD_RE = /^[\w./@+,:-][\w./@+,:=-]*$/
const USE_RE = /(?<!\$[\w#]*|~)\$(?:\{([A-Za-z]{1,2})\}|([A-Za-z]{1,2})(?![\w:[\u0080-\uffff]))/y
/** A word that could be one of the names. A flag (`-S`) is not one. */
const BARE_NAME_RE = /(?<![\w-])[A-Za-z]{1,2}(?!\w)/g
const COMMAND_INSIDE_RE = /`|\$\(/y
/** A heredoc, a brace that is no `${`, an `&` that is no `&&`, `2>&1` or `&>`. */
const OUT_OF_ORDER_RE = /<<|(?<!\$)\{|(?<![&<>])&(?![&>])/y

export function writeOutShortVariables(command: string): string {
  const values = new Map<string, string>()
  let rest = command
  for (;;) {
    const opening = OPENING_RE.exec(rest)
    const value = opening && plainValue(opening[2]!, values)
    if (!opening || value === null) break
    values.set(opening[1]!, value)
    rest = rest.slice(opening[0].length)
  }
  if (values.size === 0) return command
  const written = substitute(rest, values)?.replace(LEADING_BLANKS_RE, '')
  if (written === undefined) return command
  for (const [name] of written.matchAll(BARE_NAME_RE)) if (values.has(name)) return command
  return written
}

/** What the shell binds for a value as typed, or null when it is not one plain word. */
function plainValue(typed: string, values: ReadonlyMap<string, string>): string | null {
  const literal = typed.startsWith("'") ? typed : substitute(typed, values)
  if (literal === null) return null
  const value = /^["']/.test(literal) ? literal.slice(1, -1) : literal
  return PLAIN_WORD_RE.test(value) ? value : null
}

/**
 * `text` with every use of a name in `values` written out where the shell
 * expands it. Null when it holds what the shell reads in an order of its own:
 *
 * - a command inside, whose quotes start over;
 * - a brace, which bash expands before the variables: `$S{a,b}` is `$Sa $Sb`;
 * - an `&`, which takes what is chained before it to a shell of its own: in
 *   `S=src && ls & cat $S/a` the `cat` finds no `S`;
 * - a heredoc.
 */
function substitute(text: string, values: ReadonlyMap<string, string>): string | null {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === '\\' && quote !== "'") {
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
