// `/provider <name>`: which profiles the text means, and what is answered when
// there is nothing to switch. The switch itself is ProviderManager.accounts.test.tsx.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as React from 'react'

import { call } from 'src/commands/provider/provider.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

let saved: Pick<ReturnType<typeof getGlobalConfig>, 'providerProfiles' | 'activeProviderProfileId'>

beforeEach(() => {
  const { providerProfiles, activeProviderProfileId } = getGlobalConfig()
  saved = { providerProfiles, activeProviderProfileId }
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: ['Codex · work', 'Codex · home', 'Grok · work'].map(name => ({
      id: name,
      name,
      provider: 'openai' as const,
      baseUrl: 'https://api.example.test/v1',
      model: 'm',
    })),
    activeProviderProfileId: 'Codex · work',
  }))
  invalidateActiveProviderCache()
})

afterEach(() => {
  saveGlobalConfig(current => ({ ...current, ...saved }))
  invalidateActiveProviderCache()
})

async function run(args: string): Promise<{ message?: string; switchTo?: string[] }> {
  let message: string | undefined
  const node = await call(result => (message = result), {} as never, args)
  const props = React.isValidElement(node) ? (node.props as { switchTo?: string[] }) : undefined
  return { message, switchTo: props?.switchTo }
}

test('a nickname or the whole name goes to that account', async () => {
  expect(await run('home')).toEqual({ message: undefined, switchTo: ['Codex · home'] })
  expect(await run('Grok · work')).toEqual({ message: undefined, switchTo: ['Grok · work'] })
})

test('a nickname two providers share offers both', async () => {
  expect((await run('WORK')).switchTo).toEqual(['Codex · work', 'Grok · work'])
})

test('the account in use says so, and an unknown name lists what there is', async () => {
  expect(await run('codex · work')).toEqual({ message: 'Already using Codex · work.', switchTo: undefined })
  expect((await run('claude')).message).toBe(
    'No provider matches "claude". You have: Codex · work, Codex · home, Grok · work. Run /provider to add one.',
  )
})

test('no text opens the manager with nothing to switch to', async () => {
  expect(await run('')).toEqual({ message: undefined, switchTo: [] })
})
