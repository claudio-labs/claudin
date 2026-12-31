import { describe, expect, test } from 'bun:test'
import {
  extractOutputRedirections,
  splitCommand_DEPRECATED,
} from 'src/platform/bash/commands.js'

// `splitCommand_DEPRECATED` is what the permission path actually splits a
// compound command with — the AST parser beside it has never produced a tree in
// a shipped bundle. It had no direct test; the cases below are the ones its own
// SECURITY comments describe, so that the redirect-stripping loop cannot be
// simplified without something going red.
describe('splitCommand_DEPRECATED', () => {
  test('splits on control operators and drops the operators', () => {
    expect(splitCommand_DEPRECATED('ls && git push')).toEqual([
      'ls',
      'git push',
    ])
    expect(splitCommand_DEPRECATED('a; b || c')).toEqual(['a', 'b', 'c'])
  })

  test('a command with no operator comes back as one entry', () => {
    expect(splitCommand_DEPRECATED('git status')).toEqual(['git status'])
  })

  test('strips a file redirection so it is not prompted as a command', () => {
    expect(splitCommand_DEPRECATED('echo hi > out.txt')).toEqual(['echo hi'])
    expect(splitCommand_DEPRECATED('echo hi >> out.txt')).toEqual(['echo hi'])
  })

  test('strips a file-descriptor duplication', () => {
    expect(splitCommand_DEPRECATED('make 2>&1')).toEqual(['make'])
  })

  test('strips the collapsed `> /dev/null 2>&1` pair', () => {
    expect(splitCommand_DEPRECATED('ls > /dev/null 2>&1')).toEqual(['ls'])
  })

  // SECURITY (commands.ts:342-346): shell-quote cannot tell `2>` from `2 >`, so
  // the FD strip requires a preceding SPACE. Without it, a path merely ENDING
  // in a digit loses its last character.
  test('a path ending in a digit survives a following redirect', () => {
    expect(splitCommand_DEPRECATED('cat /tmp/path2 > out')).toEqual([
      'cat /tmp/path2',
    ])
  })

  // SECURITY (same comment): the length check keeps a bare digit that is its
  // own subcommand from being erased.
  test('a bare digit subcommand is not erased by the FD strip', () => {
    expect(splitCommand_DEPRECATED('echo ; 2 > file')).toEqual(['echo', '2'])
  })

  // shell-quote 1.11 decodes `$'…'` (dropping the `$` and expanding `\x27`
  // into a quote). The validators run on the text returned here, so it must
  // be what bash will read — the per-subcommand ANSI-C check looks for `$'`.
  test("ANSI-C quoting comes back verbatim, not decoded", () => {
    expect(
      splitCommand_DEPRECATED(
        "echo hi\ngit diff -G $'a\\x27b' --output=/tmp/out -G $'c\\x27d'",
      ),
    ).toEqual([
      'echo hi',
      "git diff -G $'a\\x27b' --output=/tmp/out -G $'c\\x27d'",
    ])
    expect(splitCommand_DEPRECATED("ls $'a;b' && pwd")).toEqual([
      "ls $'a;b'",
      'pwd',
    ])
  })

  // Until 1.12.1 shell-quote took a comment to the end of the input, so the
  // lines after it came back inside the comment.
  test('the line after a comment comes back as a command of its own', () => {
    expect(splitCommand_DEPRECATED('# note\nrm -rf x')).toEqual([
      '# note',
      'rm -rf x',
    ])
    expect(splitCommand_DEPRECATED("ls # it's a; note\nrm -rf x")).toEqual([
      'ls',
      "# it's a; note",
      'rm -rf x',
    ])
  })

  // Rules are matched against this text, and `__NEW_LINE_…__ rm -rf x` is no
  // `rm`: a deny on it did not hold after a blank line.
  test.each(['ls\n\n', 'ls &&\n', 'ls |\n\n', 'x=$(date)\n', '# note\n\n', '\n'])(
    'a command after %j comes back bare',
    before => {
      expect(splitCommand_DEPRECATED(`${before}rm -rf x`).at(-1)).toBe(
        'rm -rf x',
      )
    },
  )

  test('a redirection takes no target from the next line', () => {
    expect(splitCommand_DEPRECATED('echo hi >\nrm')).toEqual(['echo hi', 'rm'])
  })

  // 1.12.1 drops the backslash of \` in double quotes, as bash does. The
  // validators read this text again, and a bare backtick runs a command.
  test('an escaped backtick comes back escaped', () => {
    const commit = 'git commit -m "fix: guard \\`render()\\`"'
    expect(splitCommand_DEPRECATED(`${commit} && ls`)).toEqual([commit, 'ls'])
  })
})

// Every target this returns is path-validated by checkPathConstraints, and a
// target it neither returns nor flags is never validated at all — the
// invariant hasDangerousExpansion's doc comment states. It had no direct test.
describe('extractOutputRedirections', () => {
  test('captures the target of `>` and `>>` and strips it from the command', () => {
    expect(extractOutputRedirections('echo hi > out.txt')).toEqual({
      commandWithoutRedirections: 'echo hi',
      redirections: [{ target: 'out.txt', operator: '>' }],
      hasDangerousRedirection: false,
    })
    expect(extractOutputRedirections('echo hi >> out.txt')).toEqual({
      commandWithoutRedirections: 'echo hi',
      redirections: [{ target: 'out.txt', operator: '>>' }],
      hasDangerousRedirection: false,
    })
  })

  test('a non-stdout fd keeps its redirection in the command', () => {
    expect(extractOutputRedirections('make 2> err.log')).toEqual({
      commandWithoutRedirections: 'make 2> err.log',
      redirections: [{ target: 'err.log', operator: '>' }],
      hasDangerousRedirection: false,
    })
  })

  test('fd duplication is not a file target', () => {
    expect(extractOutputRedirections('make 2>&1')).toEqual({
      commandWithoutRedirections: 'make 2>&1',
      redirections: [],
      hasDangerousRedirection: false,
    })
  })

  test('`>&` with a file sends both streams to it', () => {
    expect(extractOutputRedirections('make >& all.log').redirections).toEqual([
      { target: 'all.log', operator: '>' },
    ])
  })

  test('zsh `>!` force-clobber validates the target without the `!`', () => {
    expect(extractOutputRedirections('echo hi >!out.txt').redirections).toEqual(
      [{ target: 'out.txt', operator: '>' }],
    )
  })

  test('a target that expands is flagged instead of captured', () => {
    for (const command of [
      'echo hi > $HOME/x',
      'echo hi > ~/.bashrc',
      'echo hi > *.sh',
      'echo hi > `pwd`/x',
    ]) {
      const result = extractOutputRedirections(command)
      expect(result.hasDangerousRedirection).toBe(true)
      expect(result.redirections).toEqual([])
    }
  })

  // SECURITY (commands.ts:668-675): the quoted-heredoc body ends at the first
  // `ls`, so the `> /etc/passwd` after it is a real redirect bash executes.
  test('a redirect after a quoted heredoc is still captured', () => {
    const result = extractOutputRedirections(
      "cat <<'ls'\nx\\\nls\n> /etc/passwd\nls",
    )
    expect(result.redirections).toEqual([
      { target: '/etc/passwd', operator: '>' },
    ])
  })

  // shell-quote 1.12 returns these as ONE operator each, where 1.11 split them
  // into tokens the `>`/`>>` branch handled, so after the bump their targets
  // were neither captured nor flagged.
  test('captures the target of the single-token redirections', () => {
    expect(extractOutputRedirections('make &> all.log')).toEqual({
      commandWithoutRedirections: 'make',
      redirections: [{ target: 'all.log', operator: '>' }],
      hasDangerousRedirection: false,
    })
    expect(extractOutputRedirections('make &>> all.log').redirections).toEqual(
      [{ target: 'all.log', operator: '>>' }],
    )
    expect(extractOutputRedirections('echo hi >| out.txt').redirections).toEqual(
      [{ target: 'out.txt', operator: '>' }],
    )
    expect(extractOutputRedirections('cat <> data.bin').redirections).toEqual([
      { target: 'data.bin', operator: '>>' },
    ])
  })

  test('`2>|` keeps its fd in the command, like `2>`', () => {
    expect(extractOutputRedirections('make 2>| err.log')).toEqual({
      commandWithoutRedirections: 'make 2> err.log',
      redirections: [{ target: 'err.log', operator: '>' }],
      hasDangerousRedirection: false,
    })
  })

  test('a single-token redirection to anything but a plain target is flagged', () => {
    for (const command of [
      'make &> $LOG',
      'make &>> ~/x',
      'echo hi >| *.sh',
      'make &>! out.txt',
      'make &>',
    ]) {
      const result = extractOutputRedirections(command)
      expect(result.hasDangerousRedirection).toBe(true)
      expect(result.redirections).toEqual([])
    }
  })

  test('a command shell-quote cannot parse fails closed', () => {
    expect(extractOutputRedirections('echo ${} > out.txt')).toEqual({
      commandWithoutRedirections: 'echo ${} > out.txt',
      redirections: [],
      hasDangerousRedirection: true,
    })
  })

  test('an escaped backtick is still escaped in what is left', () => {
    expect(extractOutputRedirections('grep "\\`x" *\\`y f > out.txt')).toEqual({
      commandWithoutRedirections: 'grep \\`x *\\`y f',
      redirections: [{ target: 'out.txt', operator: '>' }],
      hasDangerousRedirection: false,
    })
  })
})
