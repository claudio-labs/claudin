import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'

import { hasShell, inSubshell, seededDraws, SHELLS } from 'src/platform/bash/__testutils__/realShells.js'
import { writeOutShortVariables } from 'src/platform/bash/shortVariables.js'

describe('the short variables a command opens with, written out', () => {
  test.each([
    ['S=/tmp/x; cat $S/a.log', 'cat /tmp/x/a.log'],
    ['S=/tmp/x && cat ${S}/a.log', 'cat /tmp/x/a.log'],
    ['S=/tmp/x\ncat "$S/a b.log"', 'cat "/tmp/x/a b.log"'],
    ["S='/tmp/x'; W=\"$S/repo\"; ls $W $S", 'ls /tmp/x/repo /tmp/x'],
    // A flag is no use of the name.
    ['d=src; ls -d $d/*.ts', 'ls -d src/*.ts'],
    ['S=a; echo $Sx $S_x $S.txt', 'echo $Sx $S_x a.txt'],
    ['S=/tmp/x; S=/tmp/y; cat $S/a', 'cat /tmp/y/a'],
    // What it cannot take stays, with everything after it.
    ['S=/tmp/x; T="a b"; cat $S/a $T', 'T="a b"; cat /tmp/x/a $T'],
    // A brace in quotes, or around another name, expands nothing.
    ["S=/tmp/x; awk '{print $1}' $S/${f}.log", "awk '{print $1}' /tmp/x/${f}.log"],
    // A no-break space is no blank to the shell: it stays, for the check to see.
    ['S=src;\u00a0cat $S/a', '\u00a0cat src/a'],
    ['S=/tmp/x && ls $S 2>&1 && cat $S/a &>/dev/null', 'ls /tmp/x 2>&1 && cat /tmp/x/a &>/dev/null'],
  ])('%j', (command, written) => {
    expect(writeOutShortVariables(command)).toBe(written)
  })

  test.each([
    ['nothing opens it', 'cat $S/a.log'],
    ['a name some program reads', 'IFS=/; cat a'],
    ['a longer name', 'DIR=/tmp/x; cat $DIR/a'],
    ['a value of two words', 'S="a b"; ls $S'],
    ['a value with a glob', 'S=/tmp/*; ls $S'],
    ['a value under home', 'S=~/x; ls $S'],
    ['for one command only', 'S=/tmp/x cat $S/a'],
    ['bound again further on', 'S=/tmp/x; echo a; S=/tmp/y; cat $S/a'],
    ['bound by a loop', 'S=/tmp/x; for S in a b; do cat $S; done'],
    ['bound by read', 'S=/tmp/x; read S; cat $S'],
    ['literal, in single quotes', "S=/tmp/x; grep '$S' a"],
    ['escaped', 'S=/tmp/x; echo \\$S'],
    ['a zsh modifier', 'S=/tmp/x; echo $S:h'],
    ['a zsh subscript', 'S=/tmp/x; echo $S[1]'],
    ['a longer name to zsh', 'S=src; cat $Sé/etc/hosts'],
    ['the process id and a letter', 'S=/tmp/x; ls /proc/$$S'],
    ['a value that would join another name', 'S=1; echo $x$S'],
    ['a line continuation, which joins the name to what follows', 'S=/tmp/x; cat "$S\\\nx/a"'],
    ['the length of the process id to zsh, and a letter', 'S=a; echo $#$S'],
    ['after a tilde', 'S=/x; echo ~$S'],
    ['a default or a cut', 'S=/tmp/x; echo ${S%/*}'],
    ['a heredoc', "S=/tmp/x; cat <<'EOF'\n$S\nEOF"],
    // bash expands it before the variables: `$Sa $Sb`.
    ['a brace to expand', 'S=/tmp/x; echo $S{a,b}'],
    // Quotes start over in there, so the `$S` is literal.
    ['a command inside', `S=/tmp/x; echo "$(grep '$S' a)"`],
    ['one in backticks', 'S=/tmp/x; echo `cat $S/a`'],
    // `S=src && ls` goes to a shell of its own, and the `cat` finds no `S`.
    ['a chain sent to the background', 'S=src && ls & cat $S/etc/hosts'],
    // No blank to the shell: `\u00a0S=src` is a command, and `$S` is empty.
    ['a blank only Unicode knows, in front', '\u00a0S=src; cat $S/etc/hosts'],
  ])('as sent: %s', (_, command) => {
    expect(writeOutShortVariables(command)).toBe(command)
  })
})

test('a value that doubles at every name is left as sent, long before it fills the memory', () => {
  const names = [...'abcdefghijklmnopqrs']
  const doubled = names.slice(1).map((name, i) => `${name}=$${names[i]}/$${names[i]}`)
  const command = `a=x; ${doubled.join('; ')}; ls $s`
  expect(writeOutShortVariables(command).length).toBe(command.length)
})

describe('written out, a command prints what it printed', () => {
  const NAMES = ['S', 'W', 'SP', 'd']
  const VALUES = ['/tmp/x', 'a/b', '.', 'v1.2', 'x@y+z', 'a:b', 'k=v', '-n', 'a b', '$HOME', '*', '~/z', '']
  const SEPARATORS = ['; ', ' && ', '\n', ';', '&&', ' ;\n ', ' & ']
  const uses = (n: string): string[] => [
    `$${n}`, `\${${n}}`, `$${n}/f.ts`, `"$${n}/f g.ts"`, `'$${n}/lit'`, `\\$${n}`, `$${n}:h`, `$${n}[1]`, `\${${n}}x`, `$${n}x`,
    `$${n}_x`, `$${n}.txt`, `"$${n}"/a`, `a$${n}b`, `"it's $${n}"`, `$${n}-$${n}`, `\${${n}%/*}`, `"$${n}"'$${n}'"$${n}"`,
    `\${${n}}[1]`, `$${n}{a,b}`, `{$${n},b}`, `{1\${${n}}3}`, `"{$${n}}"`, `"$(echo '$${n}')"`, `\`echo $${n}\``, `"$${n}\u00a0b"`, `$${n}é`,
    `~$${n}`, `$?${n}`, `$${n}\\\nx`, `"$${n}\\\nx"`, `$1$${n}`, `$x\${${n}}`, `$'$${n}'`, `\${${n}:-x}`, `"\\\\$${n}"`, `$${n}\\ b`,
  ]
  const { random, pick, times } = seededDraws(20261231)

  function command(): string {
    const seen: string[] = []
    const opening = times(3, () => {
      const name = pick(NAMES)
      const value = seen.length > 0 && random() < 0.3 ? `$${pick(seen)}/sub` : pick(VALUES)
      const quote = /\s/.test(value) ? '"' : pick(['', '', '"', "'"])
      seen.push(name)
      return `${name}=${quote}${value}${quote}${pick(SEPARATORS)}`
    }).join('')
    const body = times(3, () => (random() < 0.08 ? `${pick(seen)}=again` : `printf '<%s>' ${times(3, () => pick(uses(pick(seen)))).join(' ')}`))
    return pick(['', '', '', ' ', '\n', '\u00a0']) + opening + pick(['', '', '', ' ', '\u00a0']) + body.join('; ')
  }

  const pairs = Array.from({ length: 12_000 }, command)
    .map(sent => ({ sent, written: writeOutShortVariables(sent) }))
    .filter(({ sent, written }) => sent !== written)

  test('enough of the random commands change for this to mean something', () => {
    expect(pairs.length).toBeGreaterThan(200)
  })

  for (const [name, ...flags] of SHELLS) {
    test.skipIf(!hasShell(name))(`in ${name}`, () => {
      const print = (commands: readonly string[]): string[] => {
        const script = commands.map(c => `${inSubshell(c)} 2>/dev/null; echo "|$?|"`).join('\n')
        return spawnSync(name, [...flags, '-c', script], { encoding: 'utf8', cwd: '/', env: { ...process.env, HOME: '/nonexistent' } }).stdout.split(/(?<=\|\d+\|)\n/)
      }
      const [sent, written] = [print(pairs.map(p => p.sent)), print(pairs.map(p => p.written))]
      expect(sent.length).toBe(pairs.length + 1)
      pairs.forEach((pair, i) => expect([pair, written[i]]).toEqual([pair, sent[i]]))
    }, 60_000)
  }
})
