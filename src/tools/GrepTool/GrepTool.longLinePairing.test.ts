/**
 * Which line a window around a long match belongs to (longLines.ts).
 *
 * The windows came from a second ripgrep run and were handed to the
 * placeholders by order within a file, from the slice shown. Four things put
 * one line's text under another line's number: an `offset` that skips a long
 * line, ripgrep counting a line's terminator against the 500-byte cap, `-o`
 * omitting a long match rather than a long line, and `-U` printing each line
 * of a match on its own (found in the review of 2026-12-19).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'
import { expandOmittedLongMatches, OMITTED_LONG_MATCH } from 'src/tools/GrepTool/longLines.js'

let root = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

const LINE_ONE = `${'a'.repeat(300)}NEEDLE_ONE${'b'.repeat(390)}`
const LINE_TWO = `${'c'.repeat(300)}NEEDLE_TWO${'d'.repeat(390)}`
/** Exactly 500 bytes before the newline: rg counts the "\n" and omits it. */
const EXACT_500 = `${'e'.repeat(490)}NEEDLE_500`

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  root = mkdtempSync(join(tmpdir(), 'grep-long-pairing-'))
  writeFileSync(join(root, 'two.txt'), `${LINE_ONE}\n${LINE_TWO}\n`)
  writeFileSync(join(root, 'edge.txt'), `${EXACT_500}\n${LINE_TWO.replace('NEEDLE_TWO', 'NEEDLE_500')}\n`)
  // -o: line 1 is long but its match is short (printed); line 2's match itself is long (omitted).
  writeFileSync(join(root, 'only.txt'), `${'a'.repeat(600)}NEEDLE_O${'b'.repeat(10)}\n${'c'.repeat(10)}NEEDLE_O${'Z'.repeat(600)}\n`)
  // -o: a short match (printed), then a long one (omitted), on the same line.
  writeFileSync(join(root, 'only-both.txt'), `NEEDLE_O${'q'.repeat(20)}NEEDLE_O${'Z'.repeat(600)}\n`)
  // -U: the match on lines 1-2 is 608 bytes in all, neither line long; line 3 is long.
  writeFileSync(join(root, 'multi.txt'), `${'x'.repeat(300)}FOO\nBAR${'y'.repeat(300)}\n${'z'.repeat(600)}FOO\nBAR\n`)
  // A short match, then a long one, in one file.
  writeFileSync(join(root, 'mixed.txt'), `short NEEDLE_MIX here\n${'m'.repeat(600)}NEEDLE_MIX${'n'.repeat(50)}\n`)
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(root, { recursive: true, force: true })
})

function context(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({
      toolPermissionContext: {
        mode: 'default',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      },
    }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

async function grepText(input: Record<string, unknown>): Promise<string> {
  const { data } = await runWithCwdOverride(root, () =>
    GrepTool.call({ output_mode: 'content', ...input } as never, context()),
  )
  const block = GrepTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_pairing')
  return typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
}

describe('Grep — a window goes to the line it came from', () => {
  test('past an offset, a placeholder shows its own line', async () => {
    const text = await grepText({ pattern: 'NEEDLE_(ONE|TWO)', path: join(root, 'two.txt'), offset: 1 })
    const line2 = text.split('\n').find(l => l.startsWith('2:')) ?? ''
    expect(line2).toContain('NEEDLE_TWO')
  })

  test('a line ripgrep omits at 500 bytes plus its newline shows its own window, not the next line’s', async () => {
    const text = await grepText({ pattern: 'NEEDLE_500', path: join(root, 'edge.txt') })
    const line1 = text.split('\n').find(l => l.startsWith('1:')) ?? ''
    // Line 1 holds only e's; line 2 holds c's and d's. Line 1 must never show line 2's text.
    expect(line1).not.toContain('ccc')
    expect(line1).toContain(`eeeNEEDLE_500`)
  })

  test('-o: an omitted long match shows itself, not another line', async () => {
    const text = await grepText({ pattern: 'NEEDLE_OZ*', path: join(root, 'only.txt'), '-o': true })
    const line2 = text.split('\n').find(l => l.startsWith('2:')) ?? ''
    expect(line2).not.toContain('aaa')
  })

  test('-o: a short match printed before a long one on its line does not take the long one’s window', async () => {
    const text = await grepText({ pattern: 'NEEDLE_OZ*', path: join(root, 'only-both.txt'), '-o': true })
    expect(text.split('\n')).toEqual(['1:NEEDLE_O', `1:NEEDLE_O${'Z'.repeat(142)}…${'Z'.repeat(150)}`])
  })

  test('-U: a match across short lines does not take the long line’s window', async () => {
    const text = await grepText({ pattern: 'FOO\\nBAR', path: join(root, 'multi.txt'), multiline: true })
    const line3 = text.split('\n').find(l => l.startsWith('3:')) ?? ''
    expect(line3).toContain('zzz')
    expect(line3).not.toContain('\n')
  })

  test('a short match printed in full does not take a window meant for a long line', async () => {
    const text = await grepText({ pattern: 'NEEDLE_MIX', path: join(root, 'mixed.txt') })
    expect(text.split('\n')).toEqual(['1:short NEEDLE_MIX here', `2:…${'m'.repeat(150)}NEEDLE_MIX${'n'.repeat(50)}`])
  })

  test('without line numbers, a placeholder is paired by its place among the file’s placeholders, past an offset too', async () => {
    const text = await grepText({ pattern: 'NEEDLE_(ONE|TWO)', path: join(root, 'two.txt'), offset: 1, '-n': false })
    expect(text).toContain('NEEDLE_TWO')
    expect(text).not.toContain('NEEDLE_ONE')
  })

  test('a placeholder takes only its own line’s window, though the second run finds another long line', async () => {
    // The file changed between the two runs: line 1 grew past the cap after
    // the search printed it. Paired by order within the file, line 2's
    // placeholder would show line 1.
    const [line] = await expandOmittedLongMatches([`2:${OMITTED_LONG_MATCH}`], {
      shown: [0, 1],
      onlyMatching: false,
      lineNumbers: true,
      args: [],
      pattern: 'NEEDLE_(ONE|TWO)',
      target: join(root, 'two.txt'),
      signal: new AbortController().signal,
      cwd: root,
    })
    expect(line).toContain('NEEDLE_TWO')
    expect(line).not.toContain('NEEDLE_ONE')
  })
})
