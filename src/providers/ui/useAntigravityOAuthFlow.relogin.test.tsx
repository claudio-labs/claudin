// A re-login whose loadCodeAssist fails (the new account has no Antigravity
// project) must leave the login that worked as it was: the real store, the
// real save, a failing account lookup.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as React from 'react'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  _resetAntigravityRefreshStateForTesting,
  readAntigravityCredentials,
  type AntigravityTokens,
} from 'src/providers/oauth/antigravityCredentials.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useAntigravityOAuthFlow, type AntigravityOAuthFlowStatus } from 'src/providers/ui/useAntigravityOAuthFlow.js'
import { Text } from 'src/terminal/ink.js'

const originalSimple = process.env.CLAUDIN_SIMPLE
const originalBrowser = process.env.BROWSER

const OLD = {
  accessToken: 'ya29.old',
  refreshToken: '1//old',
  email: 'old@example.test',
  project: 'paid-project-of-old-account',
  tierId: 'standard-tier',
  tierName: 'Antigravity Pro',
  profileId: 'profile-old',
}

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  process.env.BROWSER = 'true'
  _resetAntigravityRefreshStateForTesting()
  _setSecureStorageForTesting(createMemorySecureStorage(storedLogins({ antigravity: OLD  })))
})

afterEach(() => {
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
  if (originalBrowser === undefined) delete process.env.BROWSER
  else process.env.BROWSER = originalBrowser
  _setSecureStorageForTesting(null)
  _resetAntigravityRefreshStateForTesting()
})

test('a failed re-login leaves the previous login intact', async () => {
  const fresh: AntigravityTokens = { accessToken: 'ya29.new', refreshToken: '1//new', expiresAt: 1_900_000_000_000 }
  const deps = {
    createOAuthService: () => ({ startOAuthFlow: async () => fresh, cleanup: () => {} }),
    // real saveAntigravityCredentials (the default)
    loadAccount: async () => {
      throw new Error('This Google account has no Antigravity project yet.')
    },
    openBrowser: async () => true,
    isBareMode: () => false,
  }
  const statuses: AntigravityOAuthFlowStatus[] = []
  function Harness(): React.ReactNode {
    const status = useAntigravityOAuthFlow({
      client: { clientId: 'test-client.apps.googleusercontent.com', clientSecret: 'test-secret' },
      onAuthenticated: (_login, persistLogin) => persistLogin({ profileId: OLD.profileId }),
      deps,
    })
    statuses.push(status)
    return <Text>{status.state}</Text>
  }
  const mounted = await mountHook(<Harness />)
  try {
    await waitForCondition(() => statuses.at(-1)?.state === 'error', { label: 'error' })
  } finally {
    await mounted.cleanup()
  }

  const stored = readAntigravityCredentials()!
  expect(stored).toMatchObject(OLD)
})
