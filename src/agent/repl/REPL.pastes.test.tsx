/**
 * What is pasted keeps its own `#N` through a live <REPL> (replLiveHarness.tsx)
 * and the real tool execution: an image in a question's note, from the dialog
 * to the model and the transcript, and a text in a prompt that is not new. The
 * dialog alone is in AskUserQuestionPermissionRequest.images.test.tsx.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAssistantMessage } from 'src/agent/messages/messages.js'
import {
  type FakeTurn,
  type Gate,
  gate,
  KEY,
  mountLiveRepl,
  PROMPT_READY,
  type QueryEvent,
  submitPrompt,
  useLiveReplEnv,
  waitIdle,
} from 'src/agent/repl/__testutils__/replLiveHarness.js'
import { runToolUse } from 'src/agent/tools/toolExecution.js'
import {
  BLUE,
  paste,
  RED,
  settleHighlighter,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/__testutils__/askDialogHarness.js'
import type { UserMessage } from 'src/shared/types/message.js'
import { clearStoredImagePaths, getStoredImagePath } from 'src/terminal/image/imageStore.js'
import { AskUserQuestionTool } from 'src/tools/AskUserQuestionTool/AskUserQuestionTool.js'

const env = useLiveReplEnv()

const dir = mkdtempSync(join(tmpdir(), 'repl-dialog-images-'))
writeFileSync(join(dir, 'red.png'), Buffer.from(RED, 'base64'))
writeFileSync(join(dir, 'blue.png'), Buffer.from(BLUE, 'base64'))

const drop = (name: string): string => paste(join(dir, name))
/** A paste long enough to be folded into a `[Pasted text #N]`. */
const pasteLong = (word: string): string => paste(`${word} `.repeat(300))

const ASK = {
  type: 'tool_use',
  id: 'toolu_ask',
  name: AskUserQuestionTool.name,
  input: {
    questions: [
      {
        question: 'Which one?',
        header: 'Pick',
        multiSelect: false,
        options: [
          { label: 'Alpha', description: 'first choice' },
          { label: 'Beta', description: 'second choice' },
        ],
      },
    ],
  },
} as const

/** A turn that asks the question, runs it once `start` opens, and answers. */
function askingTurn(options: { start?: Gate; landed?: Gate; results?: UserMessage[]; answer: string }): FakeTurn {
  return async function* (params) {
    await options.start?.promise
    const asked = createAssistantMessage({ content: [ASK] as never })
    yield asked
    for await (const { message } of runToolUse(ASK as never, asked, params.canUseTool, params.toolUseContext)) {
      await options.landed?.promise
      if (message.type === 'user') options.results?.push(message)
      yield message as QueryEvent
    }
    yield createAssistantMessage({ content: options.answer })
  }
}

/** How many times the last request to the model says `word`. */
const timesSent = (word: string): number =>
  JSON.stringify(env.model.calls.at(-1)!.messages).split(word).length - 1

afterAll(() => {
  clearStoredImagePaths()
  rmSync(dir, { recursive: true, force: true })
})

describe('<REPL> an image pasted in a question\'s note', () => {
  test('reaches the model and the transcript, and the prompt\'s next image does not take its number', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const results: UserMessage[] = []
    // A PostToolUse hook holds the result back like this, with the prompt
    // already on screen again.
    const landed = gate()
    env.model.next(askingTurn({ landed, results, answer: 'got the example' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    await waitIdle(repl)
    await submitPrompt(repl, 'ask me')
    await repl.waitFor(f => f.includes('Which one?'), 'the dialog')
    await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
    repl.write(drop('red.png'))
    await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
    // Taken out, so the one that goes is not the first: counted by its place,
    // the transcript would call it #1 and draw the file of the other.
    repl.write(KEY.backspace)
    await repl.waitFor(f => !f.includes('[Image'), 'the image taken out')
    repl.write(drop('blue.png'))
    await repl.waitFor(f => f.includes('[Image #2]'), 'another one')
    await repl.pressUntil(KEY.enter, f => !f.includes('Note on'), 'the note saved')
    await repl.pressUntil(KEY.enter, f => PROMPT_READY.test(f), 'the prompt back')

    landed.open()
    await repl.waitFor(f => f.includes('got the example'), 'the answer')
    const [result] = results
    expect(result?.imagePasteIds).toEqual([2])
    expect(result?.message.content).toEqual([
      expect.objectContaining({ type: 'tool_result', content: expect.stringMatching(/user notes: "Alpha": .*\[Image #2\]/) }),
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BLUE } },
    ])
    expect(repl.frame()).toMatch(/⎿ "Alpha": .*\[Image #2\]\n\s+⎿ \[Image #2\]/)

    await waitIdle(repl)
    repl.write(drop('red.png'))
    await repl.waitFor(f => /❯\s\[Image #\d\]/.test(f), 'the image in the prompt')
    expect(repl.frame()).toMatch(/❯\s\[Image #3\]/)
    expect(readFileSync(getStoredImagePath(2)!).toString('base64')).toBe(BLUE)

    // A long text pasted in the prompt counts on from there.
    repl.write(pasteLong('LONG'))
    await repl.waitFor(f => f.includes('[Pasted text #4]'), 'the text after the image')
  }, 30_000)
})

describe('<REPL> a text pasted in a prompt that already holds one', () => {
  test('a draft keeps its text after a dialog came and went', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const start = gate()
    env.model.next(askingTurn({ start, answer: 'got the answer' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    await waitIdle(repl)
    await submitPrompt(repl, 'ask me')
    await repl.waitUntil(() => env.model.calls.length === 1, 'the turn')
    repl.write(pasteLong('FIRST'))
    await repl.waitFor(f => f.includes('[Pasted text #1]'), 'the draft')

    start.open()
    await repl.waitFor(f => f.includes('Which one?'), 'the dialog')
    await repl.pressUntil(KEY.enter, f => f.includes('got the answer'), 'the answer')
    await waitIdle(repl)
    repl.write(pasteLong('SECOND'))
    await repl.waitFor(f => f.includes('[Pasted text #1][Pasted text #2]'), 'both texts in the prompt')
    await repl.pressUntil(KEY.enter, () => env.model.calls.length === 2, 'the submit')
    expect(timesSent('FIRST')).toBe(300)
    expect(timesSent('SECOND')).toBe(300)

    // And the next prompt counts on, though the texts sent carry no number.
    await waitIdle(repl)
    repl.write(pasteLong('THIRD'))
    await repl.waitFor(f => f.includes('[Pasted text #3]'), 'the next prompt')
  }, 30_000)

  test('a prompt recalled in a new session keeps its numbers', async () => {
    clearStoredImagePaths()
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'read it' })
    })
    const earlier = await mountLiveRepl()
    await waitIdle(earlier)
    earlier.write(drop('red.png'))
    await earlier.waitFor(f => f.includes('[Image #1]'), 'the image')
    earlier.write(pasteLong('FIRST'))
    await earlier.waitFor(f => f.includes('[Image #1][Pasted text #2]'), 'the text')
    await earlier.pressUntil(KEY.enter, f => f.includes('read it'), 'the answer')
    await waitIdle(earlier)
    await earlier.unmount()
    // The new process counts from 1, and the history kept the text but only
    // the number of the image. A text that took #1 would stand for both.
    clearStoredImagePaths()

    const repl = await mountLiveRepl()
    await waitIdle(repl)
    await repl.pressUntil(KEY.up, f => f.includes('[Image #1][Pasted text #2]'), 'the recalled prompt')
    repl.write(pasteLong('SECOND'))
    // Recalling with ↑ leaves the cursor at the start.
    await repl.waitFor(f => f.includes('[Pasted text #3][Image #1][Pasted text #2]'), 'both texts in the prompt')
    await repl.pressUntil(KEY.enter, () => env.model.calls.length === 2, 'the submit')
    expect(timesSent('FIRST')).toBe(300)
    expect(timesSent('SECOND')).toBe(300)
  }, 30_000)
})
