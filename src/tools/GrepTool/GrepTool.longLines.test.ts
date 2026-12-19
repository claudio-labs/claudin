/**
 * A content-mode match on a line longer than ripgrep's 500 columns.
 *
 * GrepTool passes `--max-columns 500` so a minified bundle or a base64 blob
 * cannot flood the result, and rg then prints `[Omitted long matching line]`
 * in place of the whole line: the model learns that the line matched and
 * nothing of what it says. In the 12-13..18 census that answered 34 (Linux)
 * and 51 (Mac) results, and 17 | 23 of them were followed by another call —
 * a Read of the file, or the same search through `grep | cut -c` in Bash.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { runWithCwdOverride } from 'src/shared/fs/cwd.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
// GlobTool re-exports GrepTool's renderer; loading it first keeps the import
// cycle in the order the tool registry loads them.
import 'src/tools/GlobTool/GlobTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'
import { windowsAround } from 'src/tools/GrepTool/longLines.js'

let root = ''
const globals = globalThis as unknown as { MACRO?: { VERSION: string } }
const priorMacro = globals.MACRO

/** 700 chars, the needle at columns 301-310: inside a 500-column preview. */
const MID_LINE = `${'a'.repeat(300)}NEEDLE_XYZ${'b'.repeat(390)}`
/** 700 chars, the needle at columns 601-611: past it. */
const LATE_LINE = `${'c'.repeat(600)}NEEDLE_LATE${'d'.repeat(89)}`
/** 3,000 chars with the needle twice, far apart. */
const TWICE_LINE = `${'e'.repeat(200)}NEEDLE_TWICE${'f'.repeat(2000)}NEEDLE_TWICE${'g'.repeat(776)}`

beforeAll(() => {
  globals.MACRO = { ...priorMacro, VERSION: priorMacro?.VERSION ?? 'test' }
  root = mkdtempSync(join(tmpdir(), 'grep-long-lines-'))
  writeFileSync(join(root, 'long.txt'), `first line\n${MID_LINE}\nlast line\n`)
  writeFileSync(join(root, 'late.txt'), `first line\n${LATE_LINE}\nlast line\n`)
  writeFileSync(join(root, 'twice.txt'), `${TWICE_LINE}\n`)
  writeFileSync(join(root, 'short.txt'), 'const NEEDLE_SHORT = 1 // a short line\n')
})

afterAll(() => {
  if (priorMacro === undefined) delete globals.MACRO
  else globals.MACRO = priorMacro
  rmSync(root, { recursive: true, force: true })
})

const emptyPermissionContext = {
  mode: 'default' as const,
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: false,
}

function context(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: emptyPermissionContext }),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

/** What the model reads: the tool_result text of a content-mode search. */
async function grepText(input: Record<string, unknown>): Promise<string> {
  const { data } = await runWithCwdOverride(root, () =>
    GrepTool.call({ output_mode: 'content', ...input } as never, context()),
  )
  const block = GrepTool.mapToolResultToToolResultBlockParam(data as never, 'toolu_long')
  return typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
}

describe('Grep — a match on a line longer than 500 columns', () => {
  test('a match in the middle of the line is shown with the text around it', async () => {
    const text = await grepText({ pattern: 'NEEDLE_XYZ' })
    expect(text).toContain('long.txt:2:')
    expect(text).toContain(`${'a'.repeat(40)}NEEDLE_XYZ${'b'.repeat(40)}`)
    expect(text).not.toContain('[Omitted long matching line]')
  })

  test('a match past column 500 is shown too', async () => {
    const text = await grepText({ pattern: 'NEEDLE_LATE' })
    expect(text).toContain('late.txt:2:')
    expect(text).toContain(`${'c'.repeat(40)}NEEDLE_LATE${'d'.repeat(40)}`)
  })

  test('two matches far apart on one line are both shown', async () => {
    const text = await grepText({ pattern: 'NEEDLE_TWICE' })
    expect(text.split('NEEDLE_TWICE').length - 1).toBe(2)
  })

  test('a case-insensitive search finds the text around its match the same way', async () => {
    const text = await grepText({ pattern: 'needle_xyz', '-i': true })
    expect(text).toContain('NEEDLE_XYZ')
  })

  test('the long line stays bounded: the result never carries all of it', async () => {
    const text = await grepText({ pattern: 'NEEDLE_XYZ' })
    expect(text).toContain('long.txt:2:')
    expect(text.length).toBeLessThan(650)
    const twice = await grepText({ pattern: 'NEEDLE_TWICE' })
    expect(twice.length).toBeLessThan(1500)
  })

  test('a short matching line is returned whole', async () => {
    const text = await grepText({ pattern: 'NEEDLE_SHORT' })
    expect(text).toContain('short.txt:1:const NEEDLE_SHORT = 1 // a short line')
  })
})

describe('Grep — the shapes a long matching line comes in', () => {
  test('a single-file search, whose lines name no file', async () => {
    const text = await grepText({ pattern: 'NEEDLE_XYZ', path: join(root, 'long.txt') })
    expect(text).toContain(`2:…${'a'.repeat(150)}NEEDLE_XYZ${'b'.repeat(150)}…`)
  })

  test('without line numbers', async () => {
    const text = await grepText({ pattern: 'NEEDLE_LATE', '-n': false })
    expect(text).toContain(`late.txt:…${'c'.repeat(150)}NEEDLE_LATE${'d'.repeat(89)}`)
  })
})

describe('windowsAround', () => {
  const line = `${'x'.repeat(400)}AB${'y'.repeat(400)}`

  test('a window either side of a match, an ellipsis where it stops short of the line', () => {
    expect(windowsAround(line, [{ start: 400, end: 402 }])).toBe(`…${'x'.repeat(150)}AB${'y'.repeat(150)}…`)
  })

  test('matches close together share one window; the start of the line takes no ellipsis', () => {
    const near = `ab${'z'.repeat(100)}cd`
    expect(windowsAround(near, [{ start: 0, end: 2 }, { start: 102, end: 104 }])).toBe(near)
  })

  test('at most three windows, and a count of the rest', () => {
    const many = Array.from({ length: 5 }, () => `${'-'.repeat(400)}M`).join('')
    const starts = Array.from({ length: 5 }, (_, i) => 400 + i * 401)
    const text = windowsAround(many, starts.map(start => ({ start, end: start + 1 })))
    expect(text.split('M').length - 1).toBe(3)
    expect(text.endsWith(' (+2 more on this line)')).toBe(true)
  })

  test('offsets are UTF-8 bytes: a window lands on the match past multi-byte text', () => {
    const accented = `${'é'.repeat(300)}NEEDLE${'ü'.repeat(300)}`
    const start = Buffer.byteLength('é'.repeat(300))
    const text = windowsAround(accented, [{ start, end: start + 6 }])
    expect(text).toBe(`…${'é'.repeat(150)}NEEDLE${'ü'.repeat(150)}…`)
  })
})
