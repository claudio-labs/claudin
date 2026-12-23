// The Codex, xAI and Kimi sign-ins under a parent that re-renders: ProviderManager
// passes an inline `onConfigured`, a new function each render. A restart would run
// the sign-in twice, and each run that finishes adds an account.
// (Z.ai's own case is useZaiOAuthFlow.test.tsx.)
import { expect, test } from 'bun:test'
import * as React from 'react'

import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useCodexOAuthFlow } from 'src/providers/ui/useCodexOAuthFlow.js'
import { useKimiOAuthFlow } from 'src/providers/ui/useKimiOAuthFlow.js'
import { useXaiOAuthFlow } from 'src/providers/ui/useXaiOAuthFlow.js'

type OnConfigured = () => Promise<void>

let logins = 0
const never = async (): Promise<never> => {
  logins++
  return new Promise<never>(() => {}) // the user has not finished yet
}
const shared = { isBareMode: () => false, openBrowser: async () => true }
const codexDeps = { ...shared, createOAuthService: () => ({ startOAuthFlow: never, cleanup: () => {} }) }
const deviceDeps = { ...shared, createOAuthService: () => ({ startDeviceFlow: never, cleanup: () => {} }) }

// Each child is the setup screen: it passes its prop straight to the hook.
const screens: Array<[string, (props: { onConfigured: OnConfigured }) => React.ReactNode]> = [
  ['Codex', ({ onConfigured }) => (useCodexOAuthFlow({ onAuthenticated: onConfigured, deps: codexDeps }), null)],
  ['xAI', ({ onConfigured }) => (useXaiOAuthFlow({ onAuthenticated: onConfigured, deps: deviceDeps }), null)],
  ['Kimi', ({ onConfigured }) => (useKimiOAuthFlow({ onAuthenticated: onConfigured, deps: deviceDeps }), null)],
]

test.each(screens)('a parent re-render while waiting does not restart the %s sign-in', async (_name, Child) => {
  logins = 0
  let rerender!: () => void
  function Parent(): React.ReactNode {
    const [, setTick] = React.useState(0)
    rerender = () => setTick(t => t + 1)
    return <Child onConfigured={async () => {}} />
  }

  const ui = await mountHook(<Parent />)
  try {
    await waitForCondition(() => logins === 1, { label: 'first sign-in' })
    rerender()
    await Bun.sleep(50)
    expect(logins).toBe(1)
  } finally {
    await ui.cleanup()
  }
})
