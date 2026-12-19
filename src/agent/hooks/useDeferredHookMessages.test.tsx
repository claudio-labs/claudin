/**
 * useDeferredHookMessages: the SessionStart hook messages land at the head of
 * the message array whenever they resolve, so the REPL renders at once, and
 * whoever sends the first request — onSubmit, the initial message, the queue
 * (useExecuteQueuedInput) — waits for them through the callback it returns.
 *
 * Mounted once per case in a throwaway component, the idiom of the
 * controllers' suites; the static render unmounts right after its first frame.
 */
import { describe, expect, test } from 'bun:test'
import * as React from 'react'

import { useDeferredHookMessages } from 'src/agent/hooks/useDeferredHookMessages.js'
import type { HookResultMessage, Message } from 'src/shared/types/message.js'
import { renderToString } from 'src/terminal/render/staticRender.js'

type Update = React.SetStateAction<Message[]>

const HOOK = { type: 'attachment', uuid: 'hook-1' } as unknown as HookResultMessage
const PROMPT = { type: 'user', uuid: 'prompt-1' } as unknown as Message

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function mount(pending: Promise<HookResultMessage[]> | undefined) {
  const updates: Update[] = []
  const setMessages = (update: Update) => {
    updates.push(update)
  }
  let awaitPendingHooks: (() => Promise<void>) | undefined
  function Capture(): null {
    awaitPendingHooks = useDeferredHookMessages(pending, setMessages)
    return null
  }
  await renderToString(<Capture />)
  if (!awaitPendingHooks) throw new Error('useDeferredHookMessages did not run')
  const applied = () => updates.map(update => (typeof update === 'function' ? update([PROMPT]) : update))
  return { awaitPendingHooks, updates, applied }
}

describe('useDeferredHookMessages', () => {
  test('messages that resolve while mounted go to the head of the array', async () => {
    const { updates, applied, awaitPendingHooks } = await mount(Promise.resolve([HOOK]))
    expect(updates).toHaveLength(1)
    expect(applied()).toEqual([[HOOK, PROMPT]])
    // Already in: the callback adds them no second time.
    await awaitPendingHooks()
    expect(updates).toHaveLength(1)
  })

  test('the callback waits for messages still on their way, and adds them once', async () => {
    const hooks = deferred<HookResultMessage[]>()
    const { awaitPendingHooks, updates, applied } = await mount(hooks.promise)
    expect(updates).toEqual([])
    const waiting = awaitPendingHooks()
    hooks.resolve([HOOK])
    await waiting
    expect(applied()).toEqual([[HOOK, PROMPT]])
    await awaitPendingHooks()
    expect(updates).toHaveLength(1)
  })

  test('with no hook messages pending the callback returns at once and adds nothing', async () => {
    const { awaitPendingHooks, updates } = await mount(undefined)
    await awaitPendingHooks()
    expect(updates).toEqual([])
  })

  test('hooks that produced nothing add nothing, mounted or awaited', async () => {
    const resolved = await mount(Promise.resolve([]))
    await resolved.awaitPendingHooks()
    expect(resolved.updates).toEqual([])
    const hooks = deferred<HookResultMessage[]>()
    const later = await mount(hooks.promise)
    const waiting = later.awaitPendingHooks()
    hooks.resolve([])
    await waiting
    expect(later.updates).toEqual([])
  })
})
