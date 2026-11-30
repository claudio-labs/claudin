// useZaiOAuthFlow under a parent that re-renders: ProviderManager passes an inline
// `onConfigured`, a new function each render. Restarting the login on that would
// open a second cli/init (the first URL dead) and a second browser tab, which is
// why useAntigravityOAuthFlow (#377) reads its callback through a ref.
import { expect, test } from 'bun:test'
import * as React from 'react'

import type { ZaiSession } from 'src/providers/oauth/zaiOAuth.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useZaiOAuthFlow, type ZaiOAuthFlowDependencies } from 'src/providers/ui/useZaiOAuthFlow.js'

test('a parent re-render while waiting does not restart the Z.ai login', async () => {
  let logins = 0
  const opened: string[] = []
  const deps: ZaiOAuthFlowDependencies = {
    createOAuthService: () => ({
      startLogin: async (onAuthorizeUrl: (url: string) => void | Promise<void>) => {
        logins++
        await onAuthorizeUrl(`https://chat.z.ai/api/oauth/authorize?state=${logins}`)
        return new Promise<ZaiSession>(() => {}) // the user has not finished yet
      },
      cleanup: () => {},
    }),
    openBrowser: async url => {
      opened.push(url)
      return true
    },
    isBareMode: () => false,
    saveZaiCredentials: () => ({ success: true }),
  }

  // Child = ZaiOAuthSetup (passes its prop straight to the hook); Parent = ProviderManager.
  function Child({ onConfigured }: { onConfigured: () => Promise<void> }): React.ReactNode {
    useZaiOAuthFlow({ onAuthenticated: onConfigured, deps })
    return null
  }
  let rerender!: () => void
  function Parent(): React.ReactNode {
    const [, setTick] = React.useState(0)
    rerender = () => setTick(t => t + 1)
    // Inline, like ProviderManager's onConfigured.
    return <Child onConfigured={async () => {}} />
  }

  const ui = await mountHook(<Parent />)
  try {
    await waitForCondition(() => opened.length === 1, { label: 'first browser open' })
    rerender()
    await Bun.sleep(50)
    expect({ logins, tabs: opened.length }).toEqual({ logins: 1, tabs: 1 })
  } finally {
    await ui.cleanup()
  }
})
