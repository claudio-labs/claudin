/**
 * Characterization of useMessageActionsController: the rewind that a
 * cancelled prompt's auto-restore and the message selector run (slice, new
 * conversation id, the clip registry, permission mode, prompt suggestion),
 * the restore that puts the prompt and its pasted images back in the input,
 * and the copy/edit caps the message-actions keybindings dispatch into.
 *
 * Mounted once per case in a throwaway component (useOnSubmit.cover's
 * idiom); the rewind is reached the way onQuery's auto-restore reaches it,
 * through restoreMessageSyncRef. Everything REPL passes is a recording fake.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { UUID } from 'crypto'
import * as React from 'react'

import {
  _resetAllClippedIdsForTesting,
  addClippedIds,
  getClippedIds,
} from 'src/agent/compact/stableStubState.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import {
  type UseMessageActionsControllerDeps,
  type UseMessageActionsControllerResult,
  useMessageActionsController,
} from 'src/agent/repl/controllers/useMessageActionsController.js'
import type { PastedContent } from 'src/platform/config/config.js'
import type { Message, UserMessage } from 'src/shared/types/message.js'
import * as sessionStorage from 'src/sessions/sessionStorage.js'
import * as osc from 'src/terminal/ink/termio/osc.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

type Harness = {
  deps: UseMessageActionsControllerDeps
  messagesRef: { current: Message[] }
  appState: AppState
  conversationIds: UUID[]
  input: string[]
  modes: string[]
  pasted: Array<Record<number, PastedContent>>
  preselect: Array<UserMessage | undefined>
  selectorVisible: boolean[]
  notifications: Array<{ key: string; text?: string }>
  cancels: number
}

function makeHarness(messages: Message[]): Harness {
  const h = {
    messagesRef: { current: messages },
    appState: getDefaultAppState(),
    conversationIds: [],
    input: [],
    modes: [],
    pasted: [],
    preselect: [],
    selectorVisible: [],
    notifications: [],
    cancels: 0,
  } as unknown as Harness
  h.deps = {
    messages,
    messagesRef: h.messagesRef as UseMessageActionsControllerDeps['messagesRef'],
    restoreMessageSyncRef: { current: () => {} },
    fileHistory: { snapshots: [], trackedFiles: new Set(), snapshotSequence: 0 },
    setMessages: action => {
      h.messagesRef.current = typeof action === 'function' ? action(h.messagesRef.current) : action
    },
    setAppState: (update => {
      h.appState = update(h.appState)
    }) as UseMessageActionsControllerDeps['setAppState'],
    setConversationId: (id => {
      h.conversationIds.push(id as UUID)
    }) as UseMessageActionsControllerDeps['setConversationId'],
    setInputValue: value => {
      h.input.push(value)
    },
    setInputMode: (mode => {
      h.modes.push(mode as string)
    }) as UseMessageActionsControllerDeps['setInputMode'],
    setPastedContents: (contents => {
      h.pasted.push(contents as Record<number, PastedContent>)
    }) as UseMessageActionsControllerDeps['setPastedContents'],
    setMessageSelectorPreselect: (message => {
      h.preselect.push(message as UserMessage | undefined)
    }) as UseMessageActionsControllerDeps['setMessageSelectorPreselect'],
    setIsMessageSelectorVisible: (visible => {
      h.selectorVisible.push(visible as boolean)
    }) as UseMessageActionsControllerDeps['setIsMessageSelectorVisible'],
    addNotification: (notification => {
      h.notifications.push(notification as { key: string; text?: string })
    }) as UseMessageActionsControllerDeps['addNotification'],
    onCancel: () => {
      h.cancels++
    },
  }
  return h
}

async function mount(h: Harness): Promise<UseMessageActionsControllerResult> {
  let captured: UseMessageActionsControllerResult | undefined
  function Capture(): null {
    captured = useMessageActionsController(h.deps)
    return null
  }
  await renderToString(<Capture />)
  if (!captured) throw new Error('useMessageActionsController did not run')
  return captured
}

/** What onQuery's auto-restore calls: the ref the hook assigns while rendering. */
function restore(h: Harness, message: UserMessage): void {
  h.deps.restoreMessageSyncRef.current!(message)
}

/** One Read and its result. */
function exchange(id: string): Message[] {
  return [
    createAssistantMessage({ content: [{ type: 'tool_use', id, name: 'Read', input: {} }] }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: id, content: `output of ${id}` } as never] }),
  ]
}

/** Two finished turns, each with a Read, and a third prompt nothing answered yet. */
function conversation(): { messages: Message[]; prompt2: UserMessage; prompt3: UserMessage } {
  const prompt2 = createUserMessage({ content: 'and the second file' })
  const prompt3 = createUserMessage({ content: 'now compare them', permissionMode: 'plan' })
  const messages: Message[] = [
    createUserMessage({ content: 'read the first file' }),
    ...exchange('r1'),
    createAssistantMessage({ content: [{ type: 'text', text: 'read it' } as never] }),
    prompt2,
    ...exchange('r2'),
    createAssistantMessage({ content: [{ type: 'text', text: 'read that too' } as never] }),
    prompt3,
  ]
  return { messages, prompt2, prompt3 }
}

beforeEach(() => {
  _resetAllClippedIdsForTesting()
})

afterEach(() => {
  _resetAllClippedIdsForTesting()
})

describe('useMessageActionsController — the rewind behind a restore', () => {
  test('cuts the array before the message, starts a new conversation id and puts the prompt back', async () => {
    const { messages, prompt3 } = conversation()
    const h = makeHarness(messages)
    await mount(h)
    restore(h, prompt3)

    expect(h.messagesRef.current).toEqual(messages.slice(0, -1))
    expect(h.conversationIds).toHaveLength(1)
    expect(h.input).toEqual(['now compare them'])
    expect(h.modes).toEqual(['prompt'])
    expect(h.pasted).toEqual([])
  })

  test('takes the permission mode the message was sent in, and clears the prompt suggestion', async () => {
    const { messages, prompt3 } = conversation()
    const h = makeHarness(messages)
    h.appState = {
      ...h.appState,
      promptSuggestion: { text: 'stale', promptId: 'p1', shownAt: 5, acceptedAt: 6, generationRequestId: 'g1' },
    } as unknown as AppState
    await mount(h)
    restore(h, prompt3)

    expect(h.appState.toolPermissionContext.mode).toBe('plan')
    expect(h.appState.promptSuggestion).toEqual({
      text: null,
      promptId: null,
      shownAt: 0,
      acceptedAt: 0,
      generationRequestId: null,
    })
  })

  test('keeps the permission context as it is when the message carries the same mode or none', async () => {
    const { messages, prompt2 } = conversation()
    const h = makeHarness(messages)
    const before = h.appState.toolPermissionContext
    await mount(h)
    restore(h, prompt2)
    expect(h.appState.toolPermissionContext).toBe(before)
  })

  test('a message that is not in the array changes nothing', async () => {
    const { messages } = conversation()
    const h = makeHarness(messages)
    await mount(h)
    restore(h, createUserMessage({ content: 'never sent' }))

    expect(h.messagesRef.current).toBe(messages)
    expect(h.conversationIds).toEqual([])
    expect(h.input).toEqual(['never sent'])
  })

  test('drops the clipped ids of the results it cuts', async () => {
    const { messages, prompt2 } = conversation()
    addClippedIds(['r2'])
    const h = makeHarness(messages)
    await mount(h)
    restore(h, prompt2)
    expect([...getClippedIds()]).toEqual([])
  })

  test('keeps the clipped ids of the results it keeps: they went out as stubs and stay stubs', async () => {
    // Esc right after a submit: the auto-restore cuts only the prompt. A wiped
    // set sent every stub of the session back in full (Mac 71b4a902, 12-16:
    // 282 stubs, 376,950 tokens re-written).
    const { messages, prompt3 } = conversation()
    addClippedIds(['r1', 'r2'])
    const h = makeHarness(messages)
    await mount(h)
    restore(h, prompt3)
    expect([...getClippedIds()].sort()).toEqual(['r1', 'r2'])
  })

  test('a deeper rewind keeps the ids before the cut and drops those after it', async () => {
    const { messages, prompt2 } = conversation()
    addClippedIds(['r1', 'r2'])
    const h = makeHarness(messages)
    await mount(h)
    restore(h, prompt2)
    expect([...getClippedIds()]).toEqual(['r1'])
  })

  test('records the clip set it kept, so a resume restores the same stubs', async () => {
    const recorded: string[][] = []
    const save = spyOn(sessionStorage, 'saveClipState').mockImplementation(() => {
      recorded.push([...getClippedIds()].sort())
    })
    try {
      const { messages, prompt2 } = conversation()
      addClippedIds(['r1', 'r2'])
      const h = makeHarness(messages)
      await mount(h)
      restore(h, prompt2)
      expect(recorded).toEqual([['r1']])
    } finally {
      save.mockRestore()
    }
  })

  test('a bash prompt goes back into bash mode', async () => {
    const bash = createUserMessage({ content: '<bash-input>ls -la</bash-input>' })
    const h = makeHarness([createUserMessage({ content: 'hi' }), bash])
    await mount(h)
    restore(h, bash)
    expect(h.input).toEqual(['ls -la'])
    expect(h.modes).toEqual(['bash'])
  })

  test('pasted images come back under their paste ids', async () => {
    const withImages = createUserMessage({
      content: [
        { type: 'text', text: 'look at these' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
      ] as never,
      imagePasteIds: [4, 9],
    })
    const h = makeHarness([withImages])
    await mount(h)
    restore(h, withImages)
    expect(h.pasted).toEqual([
      {
        4: { id: 4, type: 'image', content: 'AAAA', mediaType: 'image/png' },
        9: { id: 9, type: 'image', content: 'BBBB', mediaType: 'image/jpeg' },
      },
    ])
  })

  test('handleRestoreMessage defers the rewind to the next tick', async () => {
    const { messages, prompt3 } = conversation()
    const h = makeHarness(messages)
    const { handleRestoreMessage } = await mount(h)
    await handleRestoreMessage(prompt3)
    expect(h.messagesRef.current).toBe(messages)
    await new Promise(resolve => setImmediate(resolve))
    expect(h.messagesRef.current).toEqual(messages.slice(0, -1))
  })
})

describe('useMessageActionsController — the message-action caps', () => {
  test('edit on a prompt with only synthetic messages after it cancels the turn and restores at once', async () => {
    const { messages, prompt3 } = conversation()
    const h = makeHarness(messages)
    const { messageActionCaps } = await mount(h)
    await messageActionCaps.edit(prompt3 as never)
    expect(h.cancels).toBe(1)
    await new Promise(resolve => setImmediate(resolve))
    expect(h.messagesRef.current).toEqual(messages.slice(0, -1))
    expect(h.selectorVisible).toEqual([])
  })

  test('edit on an earlier prompt opens the message selector on it instead', async () => {
    const { messages, prompt2 } = conversation()
    const h = makeHarness(messages)
    const { messageActionCaps } = await mount(h)
    await messageActionCaps.edit(prompt2 as never)
    expect(h.cancels).toBe(0)
    expect(h.preselect).toEqual([prompt2])
    expect(h.selectorVisible).toEqual([true])
  })

  test('edit on a message that is not a selectable prompt does nothing', async () => {
    const { messages } = conversation()
    const h = makeHarness(messages)
    const { messageActionCaps } = await mount(h)
    await messageActionCaps.edit(messages[2] as never)
    await messageActionCaps.edit(createUserMessage({ content: 'not in the array' }) as never)
    expect(h.cancels).toBe(0)
    expect(h.preselect).toEqual([])
  })

  test('copy writes what setClipboard returns and shows the copied toast', async () => {
    const copy = spyOn(osc, 'setClipboard').mockResolvedValue('')
    try {
      const h = makeHarness([])
      const { messageActionCaps } = await mount(h)
      messageActionCaps.copy('some text')
      await new Promise(resolve => setImmediate(resolve))
      expect(copy).toHaveBeenCalledWith('some text')
      expect(h.notifications).toEqual([
        expect.objectContaining({ key: 'selection-copied', text: 'copied', priority: 'immediate' }),
      ])
    } finally {
      copy.mockRestore()
    }
  })
})
