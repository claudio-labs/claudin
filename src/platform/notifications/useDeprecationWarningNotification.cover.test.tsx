// Cover for useDeprecationWarningNotification.tsx, written ahead of the
// remote-mode deletion, which removes the `if (getIsRemoteMode())` block at the
// top of its effect: nothing ever sets remote mode. Nothing here sets, mocks or
// asserts on remote mode, so every test passes unchanged once that block is
// gone. The file is checked-in React-Compiler output and is tested as it is.
//
// The suite pins the warning the REPL shows for the main-loop model: a model
// with a retirement date on the active provider gets "⚠ <name> will be retired
// on <date>. …" as a high-priority warning; a current model, no model, or a
// provider with no date for it say nothing; the warning is said once per
// distinct text, so a second model id carrying the same warning does not repeat
// it, while moving to a current model and back says it again.
//
// The provider is real: an Anthropic or an OpenAI profile in the in-memory test
// config, put back in afterAll. Between steps a test clears the queue itself,
// as the warning's own timeout would, so "said again" and "not repeated" are
// read off a queue the hook could add to.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
  useNotificationProviders,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useDeprecationWarningNotification } from 'src/platform/notifications/useDeprecationWarningNotification.js'

const OPUS_3 = 'claude-3-opus-20240229'
const OPUS_3_LATEST = 'claude-3-opus-latest'
const SONNET_3_7 = 'claude-3-7-sonnet-20250219'
const CURRENT = 'claude-opus-4-6'

const OPUS_3_WARNING = '⚠ Claude 3 Opus will be retired on January 5, 2026. Consider switching to a newer model.'
const SONNET_3_7_WARNING = '⚠ Claude 3.7 Sonnet will be retired on February 19, 2026. Consider switching to a newer model.'

const providers = useNotificationProviders()

type Model = string | null
let ui: MountedNotificationHook<Model, void> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
  providers.activate('anthropic')
})

async function mount(model: Model): Promise<MountedNotificationHook<Model, void>> {
  ui = await mountNotificationHook((m: Model) => useDeprecationWarningNotification(m), model)
  return ui
}

/** Take every notice down, the way the warning's timeout would. */
function clearQueue(view: MountedNotificationHook<Model, void>): void {
  view.store.setState(prev => ({ ...prev, notifications: { current: null, queue: [] } }))
}

describe('useDeprecationWarningNotification — what it says', () => {
  test('a model with a retirement date gets a high-priority warning naming it and the date', async () => {
    const view = await mount(OPUS_3)
    expect(view.shown()).toEqual([
      { key: 'model-deprecation-warning', text: OPUS_3_WARNING, color: 'warning', priority: 'high' },
    ])
  })

  test('a current model says nothing', async () => {
    const view = await mount(CURRENT)
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('no model says nothing', async () => {
    const view = await mount(null)
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('a provider with no retirement date for the model says nothing', async () => {
    providers.activate('openai')
    const view = await mount(OPUS_3)
    await drain()
    expect(view.shown()).toEqual([])
  })
})

describe('useDeprecationWarningNotification — once per warning', () => {
  test('a second model id with the same warning does not repeat it', async () => {
    const view = await mount(OPUS_3)
    expect(view.texts()).toEqual([OPUS_3_WARNING])
    clearQueue(view)
    await view.setProps(OPUS_3_LATEST)
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('moving to a current model and back says the warning again', async () => {
    const view = await mount(OPUS_3)
    clearQueue(view)
    await view.setProps(CURRENT)
    expect(view.shown()).toEqual([])
    await view.setProps(OPUS_3)
    expect(view.texts()).toEqual([OPUS_3_WARNING])
  })

  test('a different deprecated model says its own warning', async () => {
    const view = await mount(OPUS_3)
    clearQueue(view)
    await view.setProps(SONNET_3_7)
    expect(view.texts()).toEqual([SONNET_3_7_WARNING])
  })

  // A bug, pinned as it stands: a second deprecated model chosen while the
  // first warning is still on screen is never warned about. The queue drops an
  // add whose key is already showing, yet the hook records the new text as
  // said, so choosing that model again after the first warning times out says
  // nothing either.
  test('a different deprecated model while the first warning is still up is never warned about', async () => {
    const view = await mount(OPUS_3)
    await view.setProps(SONNET_3_7)
    expect(view.texts()).toEqual([OPUS_3_WARNING])
    clearQueue(view)
    await view.setProps(SONNET_3_7)
    await view.setProps('claude-3-7-sonnet-latest')
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('a re-render with the same model says nothing new', async () => {
    const view = await mount(OPUS_3)
    clearQueue(view)
    await view.setProps(OPUS_3)
    await drain()
    expect(view.shown()).toEqual([])
  })
})
