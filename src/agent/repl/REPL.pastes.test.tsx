/**
 * What is pasted, through a live <REPL> (replLiveHarness.tsx) and the real tool
 * execution: an image in a question's note, from the dialog to the model and
 * the transcript, and the `#N` of each paste in a prompt that is not new. The
 * dialog alone is in AskUserQuestionPermissionRequest.images.test.tsx.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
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
import { getLeaderToolUseConfirmQueue } from 'src/agent/coordinator/swarm/leaderPermissionBridge.js'
import { runToolUse } from 'src/agent/tools/toolExecution.js'
import {
  BLUE,
  paste,
  RED,
  settleHighlighter,
} from 'src/permissions/ui/AskUserQuestionPermissionRequest/__testutils__/askDialogHarness.js'
import type { UserMessage } from 'src/shared/types/message.js'
import * as imagePaste from 'src/terminal/image/imagePaste.js'
import * as imageResizer from 'src/terminal/image/imageResizer.js'
import { clearStoredImagePaths, getStoredImagePath } from 'src/terminal/image/imageStore.js'
import { AskUserQuestionTool } from 'src/tools/AskUserQuestionTool/AskUserQuestionTool.js'

const env = useLiveReplEnv()

const dir = mkdtempSync(join(tmpdir(), 'repl-dialog-images-'))
writeFileSync(join(dir, 'red.png'), Buffer.from(RED, 'base64'))
writeFileSync(join(dir, 'blue.png'), Buffer.from(BLUE, 'base64'))

const drop = (name: string): string => paste(join(dir, name))
/** A paste long enough to be folded into a `[Pasted text #N]`. */
const pasteLong = (word: string): string => paste(`${word} `.repeat(300))

const ask = (question: string, preview?: string) => ({
  type: 'tool_use',
  id: `toolu_${question}`,
  name: AskUserQuestionTool.name,
  input: {
    questions: [
      {
        question,
        header: 'Pick',
        multiSelect: false,
        options: [
          { label: 'Alpha', description: 'first choice', preview },
          { label: 'Beta', description: 'second choice', preview },
        ],
      },
    ],
  },
})

type AskingTurn = {
  asks?: ReturnType<typeof ask>[]
  start?: Gate
  landed?: Gate
  results?: UserMessage[]
  answer: string
}

/** A turn that asks, all the questions at once, when `start` opens, and answers. */
function askingTurn({ asks = [ask('Which one?')], start, landed, results, answer }: AskingTurn): FakeTurn {
  return async function* (params) {
    await start?.promise
    const asked = createAssistantMessage({ content: asks as never })
    yield asked
    const answered = asks.map(async use => {
      const messages: QueryEvent[] = []
      for await (const { message } of runToolUse(use as never, asked, params.canUseTool, params.toolUseContext)) {
        if (message.type === 'user') results?.push(message)
        messages.push(message as QueryEvent)
      }
      return messages
    })
    for (const messages of answered) {
      const landing = await messages
      await landed?.promise
      yield* landing
    }
    yield createAssistantMessage({ content: answer })
  }
}

/** Another agent's request behind the one on screen; how it ends goes in `answered`. */
function queueBehind(question: string, answered: string[]): void {
  getLeaderToolUseConfirmQueue()!(queue => [
    ...queue,
    {
      ...queue[0]!,
      toolUseID: 'toolu_teammate',
      input: ask(question).input,
      onAbort: () => void answered.push('abort'),
      onReject: () => void answered.push('reject'),
      onAllow: () => void answered.push('allow'),
    },
  ])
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
      expect.objectContaining({ type: 'tool_result', content: expect.stringMatching(/user notes: "Alpha": \[Image #2: .*blue\.png\]/) }),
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

  test('is saved by Esc in a preview question, which goes on', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const results: UserMessage[] = []
    env.model.next(askingTurn({ asks: [ask('Which one?', 'PREVIEW')], results, answer: 'got the example' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    await waitIdle(repl)
    await submitPrompt(repl, 'ask me')
    await repl.waitFor(f => f.includes('Which one?'), 'the dialog')
    await repl.pressUntil('n', f => f.includes('Add a note or an image…'), 'the note')
    repl.write(drop('red.png'))
    await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
    repl.write(KEY.escape)
    // A bare Esc is only read as the key once no sequence follows it.
    await Bun.sleep(300)
    await repl.pressUntil(KEY.enter, f => f.includes('got the example'), 'the answer')
    expect(results[0]?.imagePasteIds).toEqual([1])
  }, 30_000)

  test('does not take the next question with it when Enter is pressed twice', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const converted = gate()
    const convert = spyOn(imageResizer, 'maybeResizeAndDownsampleImageBlock').mockImplementation(async block => {
      await converted.promise
      return { block }
    })
    env.model.next(askingTurn({ asks: [ask('Which one?'), ask('Which two?')], answer: 'got both' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the first question')
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write(drop('red.png'))
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => !f.includes('Note on'), 'the note saved')
      // The arrows between them only make the two a key each, in one read.
      repl.write(KEY.enter + KEY.down + KEY.up + KEY.enter)
      await repl.waitUntil(() => convert.mock.calls.length === 2, 'both answers on their way')
      converted.open()
      await repl.waitFor(f => f.includes('Which two?'), 'the second question')
      await repl.pressUntil(KEY.enter, f => f.includes('got both'), 'the answer')
    } finally {
      convert.mockRestore()
    }
  }, 30_000)
})

describe('<REPL> the question after one whose answer was slow', () => {
  test('is not answered by the one given up with Esc', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const read = gate()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockImplementation(async () => {
      await read.promise
      return { base64: RED, mediaType: 'image/png' }
    })
    env.model.next(askingTurn({ answer: 'got the first' }))
    env.model.next(askingTurn({ asks: [ask('Which two?')], answer: 'got the second' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the first question')
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')
      repl.write(KEY.escape)
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me again')
      await repl.waitFor(f => f.includes('Which two?'), 'the second question')
      read.open()
      await repl.pressUntil(KEY.enter, f => f.includes('got the second'), 'the answer')
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test('is another agent\'s, and Esc on the first leaves it to be answered', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockReturnValue(new Promise(() => {}))
    env.model.next(askingTurn({ answer: 'never' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the question')
      const answered: string[] = []
      queueBehind('What does the teammate do?', answered)
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')
      repl.write(KEY.escape)
      await repl.waitFor(f => f.includes('What does the teammate do?'), "the teammate's question")
      await repl.pressUntil(KEY.enter, () => answered.length > 0, 'its answer')
      expect(answered).toEqual(['allow'])
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test("is another agent's, and what is typed while the first is on its way does not answer it", async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const read = gate()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockImplementation(async () => {
      await read.promise
      return { base64: RED, mediaType: 'image/png' }
    })
    env.model.next(askingTurn({ answer: 'got the example' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the question')
      const answered: string[] = []
      queueBehind('What does the teammate do?', answered)
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')

      // One more thing to say, with the image landing in the middle of it.
      repl.write('n')
      await repl.waitFor(f => f.includes('Note on "Alpha"'), 'the note again')
      read.open()
      await Bun.sleep(100)
      repl.write('2')
      await repl.waitFor(f => f.includes('[Image #1]2'), 'what was typed')
      repl.write(KEY.enter)
      await repl.waitFor(f => !f.includes('Note on'), 'the note saved')
      expect(answered).toEqual([])
      await repl.pressUntil(KEY.enter, f => f.includes('What does the teammate do?'), "the teammate's question")
      expect(answered).toEqual([])
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test("is another agent's, and stays when the first was withdrawn and its answer still lands", async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const read = gate()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockImplementation(async () => {
      await read.promise
      return { base64: RED, mediaType: 'image/png' }
    })
    const results: UserMessage[] = []
    env.model.next(askingTurn({ results, answer: 'got the example' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the question')
      const answered: string[] = []
      queueBehind('What does the teammate do?', answered)
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')
      // As a hook or the remote control does when it answers first.
      getLeaderToolUseConfirmQueue()!(queue => queue.slice(1))
      await repl.waitFor(f => f.includes('What does the teammate do?'), "the teammate's question")
      read.open()
      await repl.waitUntil(() => results.length === 1, 'the late answer')
      await Bun.sleep(50)
      expect(repl.frame()).toContain('What does the teammate do?')
      await repl.pressUntil(KEY.enter, () => answered.length > 0, 'its answer')
      expect(answered).toEqual(['allow'])
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test('can be taken back in the dialog that ctrl+o brings back', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const read = gate()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockImplementation(async () => {
      await read.promise
      return { base64: RED, mediaType: 'image/png' }
    })
    const results: UserMessage[] = []
    env.model.next(askingTurn({ results, answer: 'got the answer' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the question')
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')
      repl.write(KEY.ctrlO)
      await repl.waitFor(f => !f.includes('Which one?'), 'the transcript')
      repl.write(KEY.ctrlO)
      await repl.waitFor(f => f.includes('Reading pasted images before sending…'), 'the question, still on its way')
      repl.write(KEY.down)
      await repl.waitFor(f => !f.includes('Reading pasted images'), 'the answer taken back')
      read.open()
      await Bun.sleep(100)
      expect(results).toEqual([])
      await repl.pressUntil(KEY.enter, f => f.includes('got the answer'), 'the answer')
      expect(JSON.stringify(results[0]?.message.content)).toContain('=\\"Beta\\"')
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test('is not needed for the first to arrive when ctrl+o takes it off the screen', async () => {
    clearStoredImagePaths()
    await settleHighlighter()
    const read = gate()
    const clipboard = spyOn(imagePaste, 'getImageFromClipboard').mockImplementation(async () => {
      await read.promise
      return { base64: RED, mediaType: 'image/png' }
    })
    const results: UserMessage[] = []
    env.model.next(askingTurn({ results, answer: 'got the example' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    try {
      await waitIdle(repl)
      await submitPrompt(repl, 'ask me')
      await repl.waitFor(f => f.includes('Which one?'), 'the question')
      await repl.pressUntil('n', f => f.includes('Note on "Alpha"'), 'the note')
      repl.write('\x16')
      await repl.waitFor(f => f.includes('[Image #1]'), 'the image in the note')
      await repl.pressUntil(KEY.enter, f => f.includes('Reading pasted images before sending…'), 'the wait')
      repl.write(KEY.ctrlO)
      await repl.waitFor(f => !f.includes('Reading pasted images'), 'the transcript')
      read.open()
      await repl.waitUntil(() => results.length === 1, 'the answer')
      expect(results[0]?.imagePasteIds).toEqual([1])
      expect(JSON.stringify(results[0]?.message.content)).toContain('=\\"Alpha\\"')
    } finally {
      clipboard.mockRestore()
    }
  }, 30_000)

  test('is asked too when both calls have the same id, as some providers number them', async () => {
    await settleHighlighter()
    const first = ask('Which one?')
    env.model.next(askingTurn({ asks: [first, { ...ask('Which two?'), id: first.id }], answer: 'got both' }))

    const repl = await mountLiveRepl({ initialTools: [AskUserQuestionTool] })
    await waitIdle(repl)
    await submitPrompt(repl, 'ask me')
    await repl.waitFor(f => f.includes('Which one?'), 'the first question')
    await repl.pressUntil(KEY.enter, f => f.includes('Which two?'), 'the second question')
    await repl.pressUntil(KEY.enter, f => f.includes('got both'), 'the answer')
  }, 30_000)
})

describe('<REPL> the prompt of a resumed conversation', () => {
  for (const [what, message, next] of [
    ['the images it kept the numbers of', createUserMessage({ content: 'look', imagePasteIds: [4] }), 5],
    ['the ones only its text names', createUserMessage({ content: [{ type: 'text', text: 'look at [Image #7]' }] }), 8],
  ] as const) {
    test(`counts on from ${what}`, async () => {
      clearStoredImagePaths()
      const repl = await mountLiveRepl({ initialMessages: [message] })
      await waitIdle(repl)
      repl.write(drop('red.png'))
      await repl.waitFor(f => /❯\s\[Image #\d\]/.test(f), 'the image in the prompt')
      expect(repl.frame()).toMatch(new RegExp(`❯\\s\\[Image #${next}\\]`))
    }, 30_000)
  }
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

  test('an image that lands after the prompt was recalled does not take its number', async () => {
    clearStoredImagePaths()
    env.model.next(async function* () {
      yield createAssistantMessage({ content: 'read it' })
    })
    const earlier = await mountLiveRepl()
    await waitIdle(earlier)
    earlier.write(pasteLong('FIRST'))
    await earlier.waitFor(f => f.includes('[Pasted text #1]'), 'the text')
    await earlier.pressUntil(KEY.enter, f => f.includes('read it'), 'the answer')
    await waitIdle(earlier)
    await earlier.unmount()
    clearStoredImagePaths()

    const landed = gate()
    const read = spyOn(imagePaste, 'tryReadImageFromPath').mockImplementation(async path => {
      await landed.promise
      return { base64: RED, mediaType: 'image/png', path }
    })
    try {
      const repl = await mountLiveRepl()
      await waitIdle(repl)
      repl.write(drop('red.png'))
      await repl.waitUntil(() => read.mock.calls.length === 1, 'the image being read')
      await repl.pressUntil(KEY.up, f => f.includes('[Pasted text #1]'), 'the recalled prompt')
      landed.open()
      await repl.waitFor(f => f.includes('[Image #2]'), 'the image in the prompt')
      await repl.pressUntil(KEY.enter, () => env.model.calls.length === 2, 'the submit')
      expect(timesSent('FIRST')).toBe(300)
    } finally {
      read.mockRestore()
    }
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
