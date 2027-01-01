import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { PowerShellTool } from 'src/tools/PowerShellTool/PowerShellTool.js'
import { buildShellBackgroundInfo, pageFailedShellRun, ranInBackground } from 'src/tools/shellToolResultMappers.js'
import { adoptOutputFile, MIN_PAGE_CHARS, pageSavedFile } from 'src/agent/tools/toolResultStorage.js'
import { formatFileSize } from 'src/shared/text/format.js'

const spillDir = mkdtempSync(join(tmpdir(), 'shell-spill-'))
afterAll(() => rmSync(spillDir, { recursive: true, force: true }))

/** A saved run's file, and the page a result built from it shows. */
function spill(name: string, text: string): string {
  const path = join(spillDir, name)
  writeFileSync(path, text)
  return path
}
const pageOf = (content: string) => content.slice(content.indexOf('\n\n') + 2, content.indexOf('\n</persisted-output>'))
const shownOf = (content: string) =>
  Number(/^Lines 1-(\d+) of \d+ are below; Read the file with offset=\d+ and limit=\d+ for the next page\.$/m.exec(content)![1])

// The page of a run that spilled is cut from the saved file itself: stdout has
// been through the output filter, the blank-line strip and a byte cap that
// can end mid-line, and any of them would shift the pointer's line numbers.
test('a shell run that spilled is paged from its saved file, whatever its stdout went through', () => {
  const raw = `\n\n${Array.from({ length: 3_000 }, (_, i) => `out ${i + 1} ${'q'.repeat(30)}`).join('\n')}\n`
  const path = spill('filtered.txt', raw)
  const result = BashTool.mapToolResultToToolResultBlockParam(
    {
      // What the filter left of it: a head, a cut, a tail.
      stdout: 'out 1\n…2990 lines omitted…\nout 3000',
      stderr: '',
      interrupted: false,
      persistedOutputPath: path,
      persistedOutputSize: raw.length,
      persistedOutputLines: 3_002,
    },
    'tool-paged',
  )
  const content = String(result.content)
  expect(content.length).toBeLessThanOrEqual(30_000)
  expect(content).toMatch(/^Lines 1-\d+ of 3002 are below/m)
  const shown = shownOf(content)
  expect(shown).toBeGreaterThan(100)
  // Lines 1-2 of the file are the blank ones trimShellStdout would drop.
  expect(pageOf(content)).toBe(raw.split('\n').slice(0, shown).join('\n'))
  expect(content).not.toContain('lines omitted')
})

test('a line the head cut short is not counted as shown', () => {
  // Lines of mixed width, so the head ends inside one.
  const raw = Array.from({ length: 4_000 }, (_, i) => `l${i + 1} ${'✓'.repeat(i % 7)}${'w'.repeat(23)}`).join('\n')
  const path = spill('multibyte.txt', raw)
  const content = String(
    BashTool.mapToolResultToToolResultBlockParam({ stdout: '', stderr: '', interrupted: false, persistedOutputPath: path, persistedOutputSize: raw.length, persistedOutputLines: 4_000 }, 't').content,
  )
  const shown = shownOf(content)
  expect(pageOf(content)).toBe(raw.split('\n').slice(0, shown).join('\n'))
})

test('the page leaves room for the lines after it: the whole result stays under 30k', () => {
  const raw = `${Array.from({ length: 3_000 }, (_, i) => `row ${i + 1} ${'z'.repeat(30)}`).join('\n')}\n`
  const path = spill('notes.txt', raw)
  const content = String(
    BashTool.mapToolResultToToolResultBlockParam(
      {
        stdout: '',
        stderr: `${'stderr line\n'.repeat(200)}`,
        interrupted: false,
        persistedOutputPath: path,
        persistedOutputSize: raw.length,
        backgroundTaskId: 'bg1',
        readNote: `(${'note '.repeat(300)})`,
      },
      't',
    ).content,
  )
  expect(content.length).toBeLessThanOrEqual(30_000)
  expect(content).toContain('note note')
})

test('BashTool result mapper tolerates null stderr', () => {
  const result = BashTool.mapToolResultToToolResultBlockParam(
    {
      stdout: 'ok',
      stderr: null as unknown as string,
      interrupted: false,
    },
    'tool-1',
  )

  expect(result).toMatchObject({
    type: 'tool_result',
    tool_use_id: 'tool-1',
    content: 'ok',
  })
})

test('BashTool result mapper tolerates null stdout', () => {
  const result = BashTool.mapToolResultToToolResultBlockParam(
    {
      stdout: null as unknown as string,
      stderr: 'problem',
      interrupted: false,
    },
    'tool-2',
  )

  expect(result).toMatchObject({
    type: 'tool_result',
    tool_use_id: 'tool-2',
    content: 'problem',
  })
})

// The note a file read carries (BashTool's fitOverBudgetRead, creditShownFiles):
// the model's, after stdout and before stderr and the background note.
test('BashTool result mapper puts a read note right after stdout', () => {
  const result = BashTool.mapToolResultToToolResultBlockParam(
    {
      stdout: 'a\nb\n',
      stderr: '',
      interrupted: false,
      readNote: 'Not shown — …\n(2 files printed whole — …)',
    },
    'tool-5',
  )
  expect(result.content).toBe(
    'a\nb\nNot shown — …\n(2 files printed whole — …)',
  )
})

// Every shell run with both flags off: no note, and the block as it always was.
test('BashTool result mapper without a read note is unchanged', () => {
  const data = { stdout: 'ok\n', stderr: 'warning: x', interrupted: false }
  expect(BashTool.mapToolResultToToolResultBlockParam(data, 'tool-6')).toEqual({
    tool_use_id: 'tool-6',
    type: 'tool_result',
    content: 'ok\nwarning: x',
    is_error: false,
  })
  expect(
    BashTool.mapToolResultToToolResultBlockParam({ ...data, readNote: undefined }, 'tool-6'),
  ).toEqual(BashTool.mapToolResultToToolResultBlockParam(data, 'tool-6'))
})

// CLAUDIN_ADOPT_LEFTOVERS: the line about what the run left running comes last.
test('BashTool result mapper ends with the leftover note', () => {
  const result = BashTool.mapToolResultToToolResultBlockParam(
    {
      stdout: 'started\n',
      stderr: 'warning: x',
      interrupted: false,
      leftoverNote: 'Still running after the command exited: pid 7 `server` — adopted as task bk1.',
    },
    'tool-7',
  )
  expect(result.content).toBe(
    'started\nwarning: x\nStill running after the command exited: pid 7 `server` — adopted as task bk1.',
  )
})

test('PowerShellTool result mapper tolerates null stderr', () => {
  const result = PowerShellTool.mapToolResultToToolResultBlockParam(
    {
      stdout: 'ok',
      stderr: null as unknown as string,
      interrupted: false,
    },
    'tool-3',
  )

  expect(result).toMatchObject({
    type: 'tool_result',
    tool_use_id: 'tool-3',
    content: 'ok',
  })
})

test('PowerShellTool result mapper tolerates null stdout', () => {
  const result = PowerShellTool.mapToolResultToToolResultBlockParam(
    {
      stdout: null as unknown as string,
      stderr: 'problem',
      interrupted: false,
    },
    'tool-4',
  )

  expect(result).toMatchObject({
    type: 'tool_result',
    tool_use_id: 'tool-4',
    content: 'problem',
  })
})

test('a run past the saved-output cap says only its head is saved, never "full output"', async () => {
  const raw = Array.from({ length: 2_000 }, (_, i) => `line ${i + 1} ${'c'.repeat(30)}`).join('\n')
  const source = spill('capped.txt', raw)
  const saved = (await adoptOutputFile(source, 'capped', 10_000))!
  expect(saved.originalSize).toBe(raw.length)
  expect(saved.savedBytes).toBe(10_000)
  const message = pageSavedFile(saved, 30_000, '')
  expect(message).toContain(`only its first ${formatFileSize(10_000)} is saved, to: `)
  expect(message).not.toContain('Full output saved')
})

test('a failing run with stderr past the line keeps a real page, never a page of 0 chars', async () => {
  const raw = Array.from({ length: 4_000 }, (_, i) => `out ${i + 1} ${'d'.repeat(30)}`).join('\n')
  const source = spill('failed.txt', raw)
  const saved = (await adoptOutputFile(source, 'failed-run'))!
  const stderr = 'stderr noise\n'.repeat(3_500)
  const page = pageFailedShellRun(saved, { code: 1, interrupted: false, others: stderr })
  expect(page).not.toContain('Line 1 alone')
  // The page takes its minimum room; the error around it is paged in turn.
  expect(page.length).toBeLessThanOrEqual(MIN_PAGE_CHARS)
  const shown = shownOf(page)
  expect(shown).toBeGreaterThan(0)
  expect(pageOf(page)).toBe(raw.split('\n').slice(0, shown).join('\n'))
})

// `git merge-base --is-ancestor a b` exits with its no, which is no error.
test('an exit the line itself had is not laid to a pipe', () => {
  const result = (hiddenExit: { code: number; answer: boolean; command?: string }) =>
    BashTool.mapToolResultToToolResultBlockParam({ stdout: 'done', stderr: '', interrupted: false, hiddenExit }, 'tool-exit').content
  expect(result({ code: 1, answer: false })).toBe('done')
  expect(result({ code: 1, answer: false, command: 'make big' })).toBe('done\nExit code 1 from `make big`, behind the pipe.')
})

// The launch result is the last thing the model reads before its next call,
// and it did not say a notification would come: in the Mac 12-07..18 corpus 53
// WaitFor calls came right after a `run_in_background` launch, and 42 of them
// ended `notified` — a wait for what would have arrived anyway.
describe('the line a background run adds to its result', () => {
  const NOTIFIED_RE = /\bnotified when it exits\b/
  const NO_POLLING_RE = /no need to (?:wait|poll)/

  test('an explicit run_in_background launch names the task and its file, and says the exit is notified', () => {
    const text = buildShellBackgroundInfo({ backgroundTaskId: 'bash_bg1' })
    expect(text).toContain('Command running in background with ID: bash_bg1.')
    expect(text).toMatch(/Output is being written to: \S+/)
    expect(text).toMatch(NOTIFIED_RE)
    expect(text).toMatch(NO_POLLING_RE)
  })

  test('Bash and PowerShell carry it in the tool_result', () => {
    for (const tool of [BashTool, PowerShellTool]) {
      const { content } = tool.mapToolResultToToolResultBlockParam(
        { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg_both' } as never,
        'toolu_bg',
      )
      expect(String(content)).toMatch(NOTIFIED_RE)
    }
  })

  test('a run the assistant-mode budget moved says so, and that it is notified', () => {
    const text = buildShellBackgroundInfo({ backgroundTaskId: 'bash_bg2', assistantAutoBackgrounded: true })
    expect(text).toContain('moved to the background with ID: bash_bg2')
    expect(text).toContain('you will be notified when it completes')
  })

  test('a run the user backgrounded says who did it', () => {
    const text = buildShellBackgroundInfo({ backgroundTaskId: 'bash_bg3', backgroundedByUser: true })
    expect(text).toMatch(/^Command was manually backgrounded by user with ID: bash_bg3\. Output is being written to: \S+$/)
  })

  test('a foreground run adds nothing', () => {
    expect(buildShellBackgroundInfo({})).toBe('')
    const { content } = BashTool.mapToolResultToToolResultBlockParam(
      { stdout: 'ok', stderr: '', interrupted: false } as never,
      'toolu_fg',
    )
    expect(String(content)).toBe('ok')
  })
})

test('ranInBackground: from the result, or from any wording the model reads', () => {
  expect(ranInBackground({ backgroundTaskId: 'b1' }, '')).toBe(true)
  expect(ranInBackground({ stdout: buildShellBackgroundInfo({ backgroundTaskId: 'b1' }) }, 'Command running in background with ID: b1')).toBe(false)
  for (const why of [{}, { backgroundedByUser: true }, { assistantAutoBackgrounded: true }]) {
    const text = `some output\n${buildShellBackgroundInfo({ backgroundTaskId: 'b1', ...why })}`
    expect({ why, background: ranInBackground(undefined, text) }).toEqual({ why, background: true })
  }
  expect(ranInBackground(undefined, 'the job runs in the background')).toBe(false)
})
