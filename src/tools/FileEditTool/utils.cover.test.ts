// FileEditTool/utils — the pure helpers the topic suites (fuzzyEdit,
// editedFile, groupEditsByFile, twoFileDiffSnippet) leave unpinned: trailing
// whitespace stripping, curly-quote restoration, multi-edit application and
// its errors, the patch → edits inverse, input normalization (desanitizing)
// and edit equivalence. Only normalizeFileEditInput and
// areFileEditsInputsEquivalent touch the disk, through a real temp file.
//
// A replace_all DELETION where some matches end a line and some do not is the
// F2 bug (FileEditTool.replaceAll.test.ts) and is not pinned here.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { setOriginalFsImplementation } from 'src/shared/fs/fsOperations.js'
import {
  LEFT_DOUBLE_CURLY_QUOTE,
  LEFT_SINGLE_CURLY_QUOTE,
  RIGHT_DOUBLE_CURLY_QUOTE,
  RIGHT_SINGLE_CURLY_QUOTE,
  applyEditToFile,
  areFileEditsEquivalent,
  areFileEditsInputsEquivalent,
  findActualString,
  getEditsForPatch,
  getPatchForEdit,
  getPatchForEdits,
  normalizeFileEditInput,
  normalizeQuotes,
  preserveQuoteStyle,
  resolveFuzzyEdit,
  stripTrailingWhitespace,
} from 'src/tools/FileEditTool/utils.js'
import { getSnippetForTwoFileDiff } from 'src/vcs/diff/twoFileSnippet.js'

let dir: string
beforeAll(() => {
  setOriginalFsImplementation()
  dir = mkdtempSync(join(tmpdir(), 'edit-utils-cover-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function fixture(name: string, content: string): string {
  const p = join(dir, name)
  writeFileSync(p, content)
  return p
}

describe('stripTrailingWhitespace', () => {
  test('strips each line and keeps CRLF, LF and CR endings as they were', () => {
    expect(stripTrailingWhitespace('a  \r\nb\t\nc \rd   ')).toBe('a\r\nb\nc\rd')
    expect(stripTrailingWhitespace('')).toBe('')
  })
})

describe('quotes', () => {
  test('normalizeQuotes turns every curly quote straight', () => {
    expect(
      normalizeQuotes(`${LEFT_DOUBLE_CURLY_QUOTE}a${RIGHT_DOUBLE_CURLY_QUOTE} ${LEFT_SINGLE_CURLY_QUOTE}b${RIGHT_SINGLE_CURLY_QUOTE}`),
    ).toBe(`"a" 'b'`)
  })

  test('findActualString returns the file bytes behind a quote-normalized match, or null', () => {
    const file = `say ${LEFT_DOUBLE_CURLY_QUOTE}hi${RIGHT_DOUBLE_CURLY_QUOTE} now`
    expect(findActualString(file, 'say "hi"')).toBe(`say ${LEFT_DOUBLE_CURLY_QUOTE}hi${RIGHT_DOUBLE_CURLY_QUOTE}`)
    expect(findActualString(file, 'absent')).toBeNull()
  })

  test('preserveQuoteStyle leaves new_string alone when nothing was normalized, or no curly quote was involved', () => {
    expect(preserveQuoteStyle('a', 'a', '"x"')).toBe('"x"')
    expect(preserveQuoteStyle('a b', 'a\u00a0b', '"x"')).toBe('"x"')
  })

  test('double quotes open after whitespace or brackets and close elsewhere', () => {
    const actual = `${LEFT_DOUBLE_CURLY_QUOTE}a${RIGHT_DOUBLE_CURLY_QUOTE}`
    expect(preserveQuoteStyle('"a"', actual, '"x" ("y") [\u2014"z"]')).toBe(
      `${LEFT_DOUBLE_CURLY_QUOTE}x${RIGHT_DOUBLE_CURLY_QUOTE} (${LEFT_DOUBLE_CURLY_QUOTE}y${RIGHT_DOUBLE_CURLY_QUOTE}) [\u2014${LEFT_DOUBLE_CURLY_QUOTE}z${RIGHT_DOUBLE_CURLY_QUOTE}]`,
    )
  })

  test("single quotes: a contraction's apostrophe closes, a quote opens after a space", () => {
    const actual = `${LEFT_SINGLE_CURLY_QUOTE}a${RIGHT_SINGLE_CURLY_QUOTE}`
    expect(preserveQuoteStyle("'a'", actual, "don't 'go'")).toBe(
      `don${RIGHT_SINGLE_CURLY_QUOTE}t ${LEFT_SINGLE_CURLY_QUOTE}go${RIGHT_SINGLE_CURLY_QUOTE}`,
    )
    expect(preserveQuoteStyle("'a'", actual, "'")).toBe(LEFT_SINGLE_CURLY_QUOTE)
  })

  test('both kinds at once; a single quote right after an opening double one closes', () => {
    const actual = `${LEFT_DOUBLE_CURLY_QUOTE}${LEFT_SINGLE_CURLY_QUOTE}a${RIGHT_SINGLE_CURLY_QUOTE}${RIGHT_DOUBLE_CURLY_QUOTE}`
    expect(preserveQuoteStyle(`"'a'"`, actual, `"'b'"`)).toBe(
      `${LEFT_DOUBLE_CURLY_QUOTE}${RIGHT_SINGLE_CURLY_QUOTE}b${RIGHT_SINGLE_CURLY_QUOTE}${RIGHT_DOUBLE_CURLY_QUOTE}`,
    )
  })
})

describe('resolveFuzzyEdit', () => {
  test('an unindented old_string is re-indented to the file line, blank lines kept', () => {
    const r = resolveFuzzyEdit('  foo()  \n', 'foo()\n', 'bar()\n\nbaz()')
    expect(r).toEqual({ kind: 'match', matchedOldString: '  foo()  \n', adjustedNewString: '  bar()\n\n  baz()' })
  })

  test('a new line that does not share the assumed indent is left alone', () => {
    const r = resolveFuzzyEdit('    a()  \n', '  a()', '  b()\nc()')
    expect(r).toEqual({ kind: 'match', matchedOldString: '    a()  ', adjustedNewString: '    b()\nc()' })
  })

  test('empty old_string, or one made only of a newline, never fuzzy-matches', () => {
    expect(resolveFuzzyEdit('a\n', '', 'x')).toEqual({ kind: 'none' })
    expect(resolveFuzzyEdit('a\n', 'zzz ', 'x')).toEqual({ kind: 'none' })
  })
})

describe('applyEditToFile (surviving cases)', () => {
  test('replace and replace_all write new_string literally ($& is not a pattern)', () => {
    expect(applyEditToFile('a a', 'a', '$&$&')).toBe('$&$& a')
    expect(applyEditToFile('a a', 'a', 'b', true)).toBe('b b')
  })

  test('a single deletion mid-line removes only the match', () => {
    expect(applyEditToFile('keep TODO here\n', 'TODO ', '')).toBe('keep here\n')
  })
})

describe('getPatchForEdits', () => {
  test('an empty file with an empty edit yields an empty file', () => {
    const r = getPatchForEdits({ filePath: 'e.txt', fileContents: '', edits: [{ old_string: '', new_string: '', replace_all: false }] })
    expect(r.updatedFile).toBe('')
  })

  test('empty old_string replaces the content wholesale', () => {
    const r = getPatchForEdits({ filePath: 'n.txt', fileContents: '', edits: [{ old_string: '', new_string: 'hi\n', replace_all: false }] })
    expect(r.updatedFile).toBe('hi\n')
  })

  test('several edits apply in order and the patch shows them', () => {
    const r = getPatchForEdits({
      filePath: 'm.txt',
      fileContents: 'one\ntwo\nthree\n',
      edits: [
        { old_string: 'one', new_string: 'ONE', replace_all: false },
        { old_string: 'three', new_string: 'THREE', replace_all: false },
      ],
    })
    expect(r.updatedFile).toBe('ONE\ntwo\nTHREE\n')
    expect(r.patch.length).toBeGreaterThan(0)
  })

  test('an old_string inside an earlier new_string is refused', () => {
    expect(() =>
      getPatchForEdits({
        filePath: 'm.txt',
        fileContents: 'a\nb\n',
        edits: [
          { old_string: 'a', new_string: 'xyz', replace_all: false },
          { old_string: 'y\n', new_string: 'q', replace_all: false },
        ],
      }),
    ).toThrow('old_string is a substring of a new_string from a previous edit')
  })

  test('an edit that changes nothing is refused as not found', () => {
    expect(() => getPatchForEdit({ filePath: 'm.txt', fileContents: 'a\n', oldString: 'zzz', newString: 'q' })).toThrow(
      'String not found in file. Failed to apply edit.',
    )
  })

  test('edits that cancel out are refused as a no-op', () => {
    expect(() =>
      getPatchForEdits({
        filePath: 'm.txt',
        fileContents: 'a b\n',
        edits: [
          { old_string: 'a', new_string: 'b', replace_all: false },
          { old_string: 'b b', new_string: 'a b', replace_all: false },
        ],
      }),
    ).toThrow('Original and edited file match exactly')
  })
})

describe('getSnippetForTwoFileDiff', () => {
  test('identical contents give an empty snippet', () => {
    expect(getSnippetForTwoFileDiff('a\n', 'a\n')).toBe('')
  })

  test('a snippet past 8 KB is cut at a line boundary with a count of what was dropped', () => {
    const before = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')
    const after = Array.from({ length: 2000 }, (_, i) => `LINE ${i} changed`).join('\n')
    const s = getSnippetForTwoFileDiff(before, after)
    expect(s).toMatch(/\n\n\.\.\. \[\d+ lines truncated\] \.\.\.$/)
    expect(s.length).toBeLessThan(8192 + 64)
  })

  test('a single huge line is cut at the byte cap', () => {
    const s = getSnippetForTwoFileDiff('x\n', `${'y'.repeat(10_000)}\n`)
    expect(s).toMatch(/\.\.\. \[1 lines truncated\] \.\.\.$/)
    expect(s.length).toBeLessThan(8192 + 64)
  })
})

describe('getEditsForPatch', () => {
  test('a hunk becomes one edit: context in both, - in old, + in new', () => {
    const { patch } = getPatchForEdit({ filePath: 'p.txt', fileContents: 'a\nb\nc\n', oldString: 'b', newString: 'B' })
    expect(getEditsForPatch(patch)).toEqual([{ old_string: 'a\nb\nc', new_string: 'a\nB\nc', replace_all: false }])
  })
})

describe('normalizeFileEditInput', () => {
  test('no edits is returned as is', () => {
    expect(normalizeFileEditInput({ file_path: '/x', edits: [] })).toEqual({ file_path: '/x', edits: [] })
  })

  test('an exact match keeps old_string and strips new_string trailing whitespace', () => {
    const p = fixture('norm.ts', 'const a = 1\n')
    expect(
      normalizeFileEditInput({ file_path: p, edits: [{ old_string: 'const a = 1', new_string: 'const a = 2   ', replace_all: false }] }),
    ).toEqual({ file_path: p, edits: [{ old_string: 'const a = 1', new_string: 'const a = 2', replace_all: false }] })
  })

  // `import { a, ` → `import { ` was written `import {b }`: the space is no
  // trailing whitespace when the file goes on after it.
  test('an edit that ends in the middle of a line keeps the space it ends on', () => {
    const p = fixture('norm-mid.ts', "import { a, b } from './x'\r\nconst c = f(1) + 2\nlast()")
    const to = (old_string: string, new_string: string) => normalizeFileEditInput({ file_path: p, edits: [{ old_string, new_string, replace_all: false }] }).edits[0]!.new_string
    expect(to('import { a, ', 'import { ')).toBe('import { ')
    expect(to('const c = ', 'const c =\t \n  ')).toBe('const c =\n  ')
    // At the end of a line, a CRLF one and the file's last included, it is.
    expect(to("from './x'", "from './y' ")).toBe("from './y'")
    expect(to('+ 2', '+ 3 ')).toBe('+ 3')
    expect(to('last()', 'last(1) ')).toBe('last(1)')
    expect(to('+ 2\n', '+ 3 \n ')).toBe('+ 3\n')
    // Past a newline it is the next line's indentation, which the file has.
    expect(to("'./x'\n", "'./y'\n    ")).toBe("'./y'\n")
    expect(to('+ 2\n', '    ')).toBe('')
    // Unless the edit joins the two lines.
    expect(to('+ 2\n', '+ 3, ')).toBe('+ 3, ')
  })

  test('markdown keeps the two trailing spaces of a hard line break', () => {
    const p = fixture('norm.md', 'line\n')
    const out = normalizeFileEditInput({ file_path: p, edits: [{ old_string: 'line', new_string: 'line  ', replace_all: false }] })
    expect(out.edits[0]!.new_string).toBe('line  ')
  })

  test('a sanitized tag in old_string is desanitized, and the same swap applies to new_string', () => {
    const p = fixture('norm-tags.ts', '<function_results>x</function_results>\n')
    const out = normalizeFileEditInput({ file_path: p, edits: [{ old_string: '<fnr>x', new_string: '<fnr>y', replace_all: false }] })
    expect(out.edits[0]).toEqual({ old_string: '<function_results>x', new_string: '<function_results>y', replace_all: false })
  })

  test('no match even desanitized keeps old_string', () => {
    const p = fixture('norm-none.ts', 'abc\n')
    const out = normalizeFileEditInput({ file_path: p, edits: [{ old_string: 'zzz', new_string: 'q', replace_all: false }] })
    expect(out.edits[0]).toEqual({ old_string: 'zzz', new_string: 'q', replace_all: false })
  })

  test('a missing file returns the input unchanged, as does an unreadable one', () => {
    const edits = [{ old_string: 'a', new_string: 'b  ', replace_all: false }]
    expect(normalizeFileEditInput({ file_path: join(dir, 'nope.ts'), edits })).toEqual({ file_path: join(dir, 'nope.ts'), edits })
    const d = join(dir, 'a-dir')
    mkdirSync(d)
    expect(normalizeFileEditInput({ file_path: d, edits })).toEqual({ file_path: d, edits })
  })
})

describe('edit equivalence', () => {
  const e = (old_string: string, new_string: string) => ({ old_string, new_string, replace_all: false })

  test('literally identical edits are equivalent without applying them', () => {
    expect(areFileEditsEquivalent([e('a', 'b')], [e('a', 'b')], '')).toBe(true)
  })

  test('different strings with the same outcome are equivalent; a different outcome is not', () => {
    expect(areFileEditsEquivalent([e('a', 'b')], [e('a ', 'b ')], 'a c\n')).toBe(true)
    expect(areFileEditsEquivalent([e('a', 'b')], [e('c', 'd')], 'a c\n')).toBe(false)
  })

  test('two failures are equivalent only when they fail the same way; one failure is not', () => {
    expect(areFileEditsEquivalent([e('x', 'y')], [e('z', 'y')], 'a\n')).toBe(true)
    expect(areFileEditsEquivalent([e('x', 'y')], [e('a', 'b')], 'a\n')).toBe(false)
  })

  test('inputs: another path is never equivalent; a missing file compares against empty content', () => {
    const p = fixture('eq.ts', 'a c\n')
    expect(areFileEditsInputsEquivalent({ file_path: p, edits: [e('a', 'b')] }, { file_path: `${p}x`, edits: [e('a', 'b')] })).toBe(false)
    expect(areFileEditsInputsEquivalent({ file_path: p, edits: [e('a', 'b')] }, { file_path: p, edits: [e('a', 'b')] })).toBe(true)
    expect(areFileEditsInputsEquivalent({ file_path: p, edits: [e('a', 'b')] }, { file_path: p, edits: [e('a ', 'b ')] })).toBe(true)
    const missing = join(dir, 'missing-eq.ts')
    expect(
      areFileEditsInputsEquivalent({ file_path: missing, edits: [e('', 'x')] }, { file_path: missing, edits: [e('', 'y')] }),
    ).toBe(false)
  })

  test('inputs: a read failure other than ENOENT propagates', () => {
    const d = join(dir, 'eq-dir')
    mkdirSync(d)
    expect(() =>
      areFileEditsInputsEquivalent({ file_path: d, edits: [e('a', 'b')] }, { file_path: d, edits: [e('c', 'd')] }),
    ).toThrow()
  })
})
