/**
 * useExecuteQueuedInput: what the queue processor hands a dequeued prompt to.
 *
 * SessionStart hook messages are resolved after the REPL renders and land at
 * the HEAD of the message array (useDeferredHookMessages). onSubmit and the
 * initial message wait for them before the first request; a queued prompt —
 * a missed cron fire at startup is one — must too, or its request goes out
 * without them and the next one has a new message 0.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as React from 'react'

import * as handlePromptSubmitModule from 'src/agent/handlePromptSubmit.js'
import { QueryGuard } from 'src/agent/QueryGuard.js'
import { useExecuteQueuedInput } from 'src/agent/repl/controllers/useExecuteQueuedInput.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'
import { renderToString } from 'src/terminal/render/staticRender.js'

type Deps = Parameters<typeof useExecuteQueuedInput>[0]
type Execute = ReturnType<typeof useExecuteQueuedInput>

let submitted: Array<Record<string, unknown>>
let order: string[]
let spy: { mockRestore: () => void }

beforeEach(() => {
  submitted = []
  order = []
  spy = spyOn(handlePromptSubmitModule, 'handlePromptSubmit').mockImplementation(async params => {
    order.push('submit')
    submitted.push(params as unknown as Record<string, unknown>)
  })
})

afterEach(() => {
  spy.mockRestore()
})

function deps(awaitPendingHooks: () => Promise<void>): Deps {
  const noop = (): void => {}
  return {
    queryGuard: new QueryGuard(),
    commands: [],
    setToolJSX: noop,
    getToolUseContext: noop,
    messages: [],
    mainLoopModel: 'test-model',
    ideSelection: undefined,
    setUserInputOnProcessing: noop,
    setAbortController: noop,
    onQuery: async () => {},
    setAppState: noop,
    onBeforeQuery: undefined,
    canUseTool: noop,
    addNotification: noop,
    setMessages: noop,
    awaitPendingHooks,
  } as unknown as Deps
}

async function mount(d: Deps): Promise<Execute> {
  let captured: Execute | undefined
  function Capture(): null {
    captured = useExecuteQueuedInput(d)
    return null
  }
  await renderToString(<Capture />)
  if (!captured) throw new Error('useExecuteQueuedInput did not run')
  return captured
}

const QUEUED: QueuedCommand[] = [{ value: 'the cron prompt', mode: 'prompt' } as QueuedCommand]

describe('useExecuteQueuedInput', () => {
  test('hands the dequeued commands to handlePromptSubmit with the REPL query source', async () => {
    const execute = await mount(deps(async () => {}))
    await execute(QUEUED)
    expect(submitted).toHaveLength(1)
    expect(submitted[0]!.queuedCommands).toBe(QUEUED)
    expect(typeof submitted[0]!.querySource).toBe('string')
  })

  test('waits for the SessionStart hook messages before the prompt is submitted', async () => {
    let release!: () => void
    const hooks = new Promise<void>(resolve => {
      release = resolve
    })
    const execute = await mount(
      deps(async () => {
        await hooks
        order.push('hooks')
      }),
    )
    const done = execute(QUEUED)
    await Bun.sleep(10)
    expect(order).toEqual([])
    release()
    await done
    expect(order).toEqual(['hooks', 'submit'])
  })
})
