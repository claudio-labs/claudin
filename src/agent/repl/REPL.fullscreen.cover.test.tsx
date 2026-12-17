/**
 * Characterization of <REPL> in the fullscreen (alt-screen) layout, on a live
 * Ink root (replLiveHarness.tsx, CLAUDIN_NO_FLICKER=1): page keys scrolling
 * the transcript, the side panel beside the chat (split) or over it
 * (takeover) and its mention insert, a local-jsx command as a centered modal,
 * and the ctrl+o transcript's less-style keys — `/` search with n/N, `[` dump
 * mode, `v` to the editor, and a resize that drops the search.
 *
 * What it cannot reach: the tmux mouse hint needs a tmux session with mouse
 * off; the companion bubble needs the buddy feature; MESSAGE_ACTIONS is a
 * `feature()` flag and reads false under bun test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'

import { createAssistantMessage } from 'src/agent/messages/messages.js'
import {
  KEY,
  mountLiveRepl,
  PROMPT_READY,
  submitPrompt,
  type LiveRepl,
  useLiveReplEnv,
  waitIdle,
} from 'src/agent/repl/__testutils__/replLiveHarness.js'
import type { Command } from 'src/commands/commands.js'
import * as editor from 'src/shared/editor.js'
import { type SidePanelCtx, useSidePanel } from 'src/terminal/contexts/sidePanelContext.js'
import { Text } from 'src/terminal/ink.js'
import { closeSidePanel, openSidePanel, type SidePanelProps } from 'src/terminal/sidePanelStore.js'

const env = useLiveReplEnv()

const spies: Array<{ mockRestore: () => void }> = []
afterEach(() => {
  closeSidePanel()
  for (const s of spies.splice(0)) s.mockRestore()
})

const TIMEOUT = 30_000
const SPLIT_COLUMNS = 140
const NARROW_COLUMNS = 100
const TRANSCRIPT = 'Showing detailed transcript'
const SEARCH_BADGE = /(\d+)\/(\d+)\s*$/m
// The open search bar replaces the footer with a line starting at `/`.
const SEARCH_BAR = /^\s+\//m
// The bar once it has counted the matches for `needle`.
const SEARCH_BAR_COUNTED = /^\s+\/needle\s+\d+\/\d+\s*$/m
const WIDE = 160
const WHITESPACE = /\s+/
const WHITESPACE_RUNS = /\s+/g

async function answeredTurn(repl: LiveRepl, prompt: string, answer: string, filler = ''): Promise<void> {
  const calls = env.model.calls.length
  env.model.next(async function* () {
    yield createAssistantMessage({ content: answer + filler })
  })
  await waitIdle(repl)
  await submitPrompt(repl, prompt)
  await repl.waitUntil(() => env.model.calls.length === calls + 1, `the turn for "${prompt}"`)
  // A long answer can scroll its first line out of a short viewport: wait on
  // its tail.
  const tail = (answer + filler).trim().split(WHITESPACE).slice(-2).join(' ')
  await repl.waitFor(f => f.replace(WHITESPACE_RUNS, ' ').includes(tail), `the answer "${answer}"`)
  await waitIdle(repl)
}

// ── scrolling ───────────────────────────────────────────────────────────────

describe('<REPL> fullscreen page keys', () => {
  test('PgUp scrolls away from the bottom and PgDn comes back, with the prompt still live', async () => {
    const repl = await mountLiveRepl({}, { fullscreen: true, rows: 12 })
    for (let i = 1; i <= 3; i++) {
      await answeredTurn(repl, `question ${i}`, `answer number ${i}`, ' and more words'.repeat(40))
    }
    const bottom = repl.frame()
    await repl.pressUntil(KEY.pageUp, f => f !== bottom, 'the scrolled view')
    await repl.pressUntil(KEY.pageDown, f => f === bottom, 'back at the bottom')
    // Typing after a scroll still reaches the prompt.
    await repl.type('still typing')
    await repl.waitFor(f => f.includes('still typing'), 'the typed text')
  }, TIMEOUT)
})

// ── the side panel ──────────────────────────────────────────────────────────

type PanelProbe = { ctx?: SidePanelCtx | null; props?: SidePanelProps }

function makePanel(probe: PanelProbe): React.ComponentType<SidePanelProps> {
  return function FakeReviewPanel(props: SidePanelProps): React.ReactNode {
    probe.ctx = useSidePanel()
    probe.props = props
    return (
      <Text>
        FAKE REVIEW PANEL nonce={props.changeNonce} messages={props.messages.length}
      </Text>
    )
  }
}

describe('<REPL> the fullscreen side panel', () => {
  test('beside a wide prompt: mentions go into the prompt, a finished turn refreshes it, reopening focuses the prompt', async () => {
    const probe: PanelProbe = {}
    const Panel = makePanel(probe)
    const repl = await mountLiveRepl({}, { fullscreen: true, columns: SPLIT_COLUMNS })
    await waitIdle(repl)
    openSidePanel(Panel)
    await repl.waitFor(f => f.includes('FAKE REVIEW PANEL nonce=0') && PROMPT_READY.test(f), 'the split panel')
    expect(probe.ctx?.open).toBe(true)
    expect(probe.ctx?.focus).toBe('prompt')

    probe.ctx!.insertText('@src/a.ts#L1-2')
    await repl.waitFor(f => f.includes('@src/a.ts#L1-2'), 'the inserted mention')
    // Untouched since: the next insert corrects it in place.
    probe.ctx!.insertText('@src/a.ts#L1-9')
    const corrected = await repl.waitFor(f => f.includes('@src/a.ts#L1-9'), 'the corrected mention')
    expect(corrected).not.toContain('@src/a.ts#L1-2')

    // The panel re-snapshots the conversation at the end of a turn.
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'reviewed the selection' })
    })
    repl.write(KEY.enter)
    await repl.waitFor(f => f.includes('FAKE REVIEW PANEL nonce=1'), 'the refreshed panel')
    expect(probe.props!.messages.length).toBeGreaterThan(0)

    // Focus moved to the panel, then closed and reopened: back on the prompt.
    probe.ctx!.setFocus('panel')
    await repl.waitUntil(() => probe.ctx?.focus === 'panel', 'panel focus')
    probe.props!.onDone()
    await repl.waitFor(f => !f.includes('FAKE REVIEW PANEL'), 'the closed panel')
    openSidePanel(Panel)
    await repl.waitFor(f => f.includes('FAKE REVIEW PANEL'), 'the reopened panel')
    expect(probe.ctx?.focus).toBe('prompt')
  }, TIMEOUT)

  test('too narrow to split, the panel takes the screen and the prompt goes away', async () => {
    const probe: PanelProbe = {}
    const repl = await mountLiveRepl({}, { fullscreen: true, columns: NARROW_COLUMNS })
    await waitIdle(repl)
    openSidePanel(makePanel(probe))
    const frame = await repl.waitFor(f => f.includes('FAKE REVIEW PANEL'), 'the takeover panel')
    expect(PROMPT_READY.test(frame)).toBe(false)
    expect(probe.ctx).toBeNull()
  }, TIMEOUT)
})

// ── a local-jsx command as a centered modal ────────────────────────────────

describe('<REPL> a local-jsx command in fullscreen', () => {
  test('floats as a modal and, when done, leaves only a notification behind', async () => {
    let done: ((result?: string) => void) | undefined
    const command = {
      type: 'local-jsx',
      name: 'fakemodal',
      description: 'modal test',
      load: async () => ({
        call: async (onDone: (result?: string) => void) => {
          done = onDone
          return <Text>FAKE MODAL BODY</Text>
        },
      }),
    } as unknown as Command
    const repl = await mountLiveRepl({ commands: [command] }, { fullscreen: true })
    await waitIdle(repl)
    await submitPrompt(repl, '/fakemodal')
    await repl.waitFor(f => f.includes('FAKE MODAL BODY'), 'the modal')
    done?.('modal dismissed')
    await repl.waitFor(f => !f.includes('FAKE MODAL BODY'), 'the modal gone')
    await waitIdle(repl)
  }, TIMEOUT)
})

// ── the transcript pager ────────────────────────────────────────────────────

describe('<REPL> ctrl+o transcript in fullscreen (less keys)', () => {
  let editorDir: string
  const savedTmp = process.env.TMPDIR
  beforeAll(() => {
    // `v` writes the rendered transcript to os.tmpdir(); keep it out of /tmp.
    editorDir = mkdtempSync(join(tmpdir(), 'repl-editor-'))
    process.env.TMPDIR = editorDir
  })
  afterAll(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    rmSync(editorDir, { recursive: true, force: true })
  })

  async function enterTranscript(repl: LiveRepl): Promise<void> {
    await repl.pressUntil(KEY.ctrlO, f => f.includes(TRANSCRIPT), 'the transcript')
  }

  test('/ searches, n and N step through matches, and a resize drops the search', async () => {
    const repl = await mountLiveRepl({}, { fullscreen: true, columns: WIDE })
    await answeredTurn(repl, 'where is the needle', 'the needle is here, and another needle there')
    await enterTranscript(repl)

    await repl.pressUntil('/', f => SEARCH_BAR.test(f) && !f.includes('↑↓ scroll'), 'the search bar')
    await repl.type('needle')
    // Enter keeps a query only once its count has arrived, and the count
    // waits on the index warm-up: on a loaded runner Enter came first and
    // dropped the search.
    await repl.waitFor(f => SEARCH_BAR_COUNTED.test(f), 'the matches counted')
    await repl.pressUntil(KEY.enter, f => f.includes('n/N to navigate'), 'the search badge')
    const badge = SEARCH_BADGE.exec(repl.frame())
    expect(badge).not.toBeNull()
    const total = Number(badge![2])
    expect(total).toBeGreaterThanOrEqual(2)
    const first = Number(badge![1])
    await repl.pressUntil('n', f => Number(SEARCH_BADGE.exec(f)?.[1]) !== first, 'the next match')
    const second = Number(SEARCH_BADGE.exec(repl.frame())![1])
    await repl.pressUntil('N', f => Number(SEARCH_BADGE.exec(f)?.[1]) !== second, 'the previous match')

    repl.resize(120)
    await repl.waitFor(f => f.includes(TRANSCRIPT) && !f.includes('n/N to navigate'), 'the search dropped')
    await repl.pressUntil(KEY.escape, f => PROMPT_READY.test(f) && !f.includes(TRANSCRIPT), 'back to the prompt')
  }, TIMEOUT)

  test('[ dumps to scrollback and v renders the transcript to a file for the editor', async () => {
    const opened: string[] = []
    spies.push(
      spyOn(editor, 'openFileInExternalEditor').mockImplementation((path: string) => {
        opened.push(path)
        return false
      }),
    )
    const repl = await mountLiveRepl({}, { fullscreen: true, columns: WIDE })
    await answeredTurn(repl, 'export me', 'the transcript worth exporting')
    await enterTranscript(repl)

    repl.write('[')
    await repl.waitUntil(() => repl.raw().includes('the transcript worth exporting'), 'the dump')
    await repl.pressUntil('v', () => opened.length > 0, 'the editor hand-off')
    const path = opened[0]!
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toContain('the transcript worth exporting')
    // An earlier suite in a full run can pin os.tmpdir(), so the file may not
    // land in editorDir: remove it here rather than assert where it went.
    rmSync(path, { force: true })
    await repl.waitUntil(() => repl.raw().includes('no $VISUAL/$EDITOR set'), 'the editor status')
    await repl.pressUntil(KEY.escape, f => PROMPT_READY.test(f) && !f.includes(TRANSCRIPT), 'back to the prompt')
  }, TIMEOUT)

  test('v reports a render failure in the footer', async () => {
    spies.push(
      spyOn(editor, 'openFileInExternalEditor').mockImplementation(() => {
        throw new Error('editor exploded')
      }),
    )
    const repl = await mountLiveRepl({}, { fullscreen: true, columns: WIDE })
    await answeredTurn(repl, 'try the editor', 'an answer to export')
    await enterTranscript(repl)
    await repl.pressUntil('v', f => f.includes('render failed: editor exploded'), 'the failure status')
    await repl.pressUntil('q', () => true, 'q')
  }, TIMEOUT)
})
