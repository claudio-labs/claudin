// useAntigravityOAuthFlow — the Google browser sign-in behind the Antigravity
// provider: the callback flow, the save, then `loadCodeAssist` for the project.
//
// Everything goes through the hook's `deps`; no module is mocked and nothing
// opens a port or a browser. Statuses are captured out of the component rather
// than parsed from the frame: the hook's contract is the status it returns.

import { describe, expect, mock, test } from 'bun:test'
import * as React from 'react'

import type { AntigravityTokens } from 'src/providers/oauth/antigravityCredentials.js'
import type { AntigravityAccount } from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import {
  useAntigravityOAuthFlow,
  type AntigravityLogin,
  type AntigravityOAuthFlowDependencies,
  type AntigravityOAuthFlowStatus,
  type PersistAntigravityLogin,
} from 'src/providers/ui/useAntigravityOAuthFlow.js'
import { Text } from 'src/terminal/ink.js'

const AUTH_URL = 'https://accounts.google.test/o/oauth2/auth?state=s'

const CREDS: AntigravityTokens = {
  accessToken: 'ya29.access',
  refreshToken: '1//refresh',
  expiresAt: 1_900_000_000_000,
  email: 'dev@example.test',
}

const ACCOUNT: AntigravityAccount = { project: 'aicode-consumers', tierId: 'free-tier', tierName: 'Antigravity Free' }
const CLIENT = { clientId: 'test-client.apps.googleusercontent.com', clientSecret: 'test-secret' }

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type ServiceControl = {
  /** Resolves once startOAuthFlow was called, with the openUrl it got. */
  started: Promise<(url: string) => Promise<void>>
  finish: Deferred<AntigravityTokens>
  startOAuthFlow: ReturnType<typeof mock>
  cleanup: ReturnType<typeof mock>
}

function fakeService(): ServiceControl {
  const finish = deferred<AntigravityTokens>()
  const started = deferred<(url: string) => Promise<void>>()
  const startOAuthFlow = mock(async (openUrl: (url: string) => Promise<void>) => {
    started.resolve(openUrl)
    return finish.promise
  })
  const cleanup = mock(() => {})
  return { started: started.promise, finish, startOAuthFlow, cleanup }
}

type Calls = { events: string[] }

function makeDeps(
  service: ServiceControl,
  overrides: Partial<AntigravityOAuthFlowDependencies> = {},
): { deps: AntigravityOAuthFlowDependencies; calls: Calls; createOAuthService: ReturnType<typeof mock> } {
  const calls: Calls = { events: [] }
  const createOAuthService = mock(() => ({
    startOAuthFlow: service.startOAuthFlow as never,
    cleanup: service.cleanup as never,
  }))
  const deps: AntigravityOAuthFlowDependencies = {
    createOAuthService,
    saveCredentials: mock((blob: AntigravityTokens) => {
      calls.events.push(`save:${blob.project ?? '-'}`)
      return { success: true }
    }),
    loadAccount: mock(async () => {
      calls.events.push('loadAccount')
      return ACCOUNT
    }),
    openBrowser: mock(async () => true),
    isBareMode: () => false,
    ...overrides,
  }
  return { deps, calls, createOAuthService }
}

async function mountFlow(
  deps: AntigravityOAuthFlowDependencies,
  onAuthenticated: (login: AntigravityLogin, persistLogin: PersistAntigravityLogin) => void | Promise<void> = () => {},
): Promise<{
  statuses: AntigravityOAuthFlowStatus[]
  latest: () => AntigravityOAuthFlowStatus | undefined
  until: (predicate: (status: AntigravityOAuthFlowStatus) => boolean, label: string) => Promise<void>
  cleanup: () => Promise<void>
}> {
  const statuses: AntigravityOAuthFlowStatus[] = []
  function Harness(): React.ReactNode {
    const status = useAntigravityOAuthFlow({ client: CLIENT, onAuthenticated, deps })
    statuses.push(status)
    return <Text>{status.state}</Text>
  }
  const mounted = await mountHook(<Harness />)
  const latest = () => statuses.at(-1)
  return {
    statuses,
    latest,
    until: (predicate, label) =>
      waitForCondition(() => {
        const current = latest()
        return current !== undefined && predicate(current)
      }, { label }),
    cleanup: mounted.cleanup,
  }
}

describe('useAntigravityOAuthFlow', () => {
  test('the sign-in runs with the client it was given', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service)
    const flow = await mountFlow(deps)
    try {
      await service.started
      expect(service.startOAuthFlow).toHaveBeenCalledTimes(1)
      expect(service.startOAuthFlow.mock.calls[0]?.[1]).toEqual(CLIENT)
    } finally {
      await flow.cleanup()
    }
  })

  test('bare mode is an error before any service is created', async () => {
    const service = fakeService()
    const { deps, createOAuthService } = makeDeps(service, { isBareMode: () => true })
    const flow = await mountFlow(deps)
    try {
      await flow.until(s => s.state === 'error', 'bare-mode error')
      expect(flow.latest()).toEqual({
        state: 'error',
        message: 'Antigravity sign-in is unavailable in --bare because secure storage is disabled.',
      })
      expect(flow.statuses[0]).toEqual({ state: 'starting' })
    } finally {
      await flow.cleanup()
    }
    expect(createOAuthService).not.toHaveBeenCalled()
    // No service, so the unmount has nothing to clean up.
    expect(service.cleanup).not.toHaveBeenCalled()
  })

  test('waiting carries the auth URL, browserOpened null until the launch answers', async () => {
    const service = fakeService()
    const launch = deferred<boolean>()
    const openBrowser = mock(() => launch.promise)
    const { deps } = makeDeps(service, { openBrowser })
    const flow = await mountFlow(deps)
    try {
      const openUrl = await service.started
      const opened = openUrl(AUTH_URL)
      await flow.until(s => s.state === 'waiting', 'waiting')
      expect(flow.latest()).toEqual({ state: 'waiting', authUrl: AUTH_URL, browserOpened: null })
      expect(openBrowser).toHaveBeenCalledWith(AUTH_URL)

      launch.resolve(true)
      await opened
      await flow.until(s => s.state === 'waiting' && s.browserOpened === true, 'browser opened')
      expect(flow.latest()).toEqual({ state: 'waiting', authUrl: AUTH_URL, browserOpened: true })
    } finally {
      await flow.cleanup()
    }
  })

  test('a browser that does not open is reported as browserOpened false', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service, { openBrowser: mock(async () => false) })
    const flow = await mountFlow(deps)
    try {
      await (await service.started)(AUTH_URL)
      await flow.until(s => s.state === 'waiting' && s.browserOpened === false, 'browser not opened')
      expect(flow.latest()).toEqual({ state: 'waiting', authUrl: AUTH_URL, browserOpened: false })
    } finally {
      await flow.cleanup()
    }
  })

  test('checking: the account is read with the new tokens, then the login is handed over, and saved under the profile the caller names', async () => {
    const service = fakeService()
    const account = deferred<AntigravityAccount & { defaultModel?: string }>()
    const events: string[] = []
    const saveCredentials = mock((blob: AntigravityTokens & { profileId: string }) => {
      events.push(`save:${blob.project ?? '-'}`)
      return { success: true }
    })
    const loadAccount = mock((_credentials: AntigravityTokens) => {
      events.push('loadAccount')
      return account.promise
    })
    const onAuthenticated = mock(async (_login: AntigravityLogin, persistLogin: PersistAntigravityLogin) => {
      events.push('onAuthenticated')
      persistLogin({ profileId: 'profile-ag' })
    })
    const { deps } = makeDeps(service, { saveCredentials, loadAccount })
    const flow = await mountFlow(deps, onAuthenticated)
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'checking', 'checking')
      expect(flow.latest()).toEqual({ state: 'checking' })
      await waitForCondition(() => loadAccount.mock.calls.length > 0, { label: 'loadAccount' })
      // Nothing is stored until the account answers.
      expect(events).toEqual(['loadAccount'])
      expect(loadAccount.mock.calls[0]?.[0]).toEqual(CREDS)
      expect(onAuthenticated).not.toHaveBeenCalled()

      account.resolve({ ...ACCOUNT, defaultModel: 'gemini-3.8-flash' })
      await waitForCondition(() => onAuthenticated.mock.calls.length > 0, { label: 'onAuthenticated' })
    } finally {
      await flow.cleanup()
    }
    expect(events).toEqual(['loadAccount', 'onAuthenticated', `save:${ACCOUNT.project}`])
    // The list's default goes to the caller, not into the stored login.
    expect(saveCredentials.mock.calls).toEqual([[{ ...CREDS, ...ACCOUNT, profileId: 'profile-ag' }]])
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
    expect(onAuthenticated.mock.calls[0]?.[0]).toEqual({ ...CREDS, ...ACCOUNT, defaultModel: 'gemini-3.8-flash' })
    // A success leaves the checking screen up; the caller navigates away.
    expect(flow.latest()).toEqual({ state: 'checking' })
  })

  test('a refused save shows the store warning', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service, {
      saveCredentials: mock(() => ({ success: false, warning: 'keyring locked' })),
    })
    const flow = await mountFlow(deps, (_login, persistLogin) => persistLogin({ profileId: 'p1' }))
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'error', 'save error')
      expect(flow.latest()).toEqual({ state: 'error', message: 'keyring locked' })
    } finally {
      await flow.cleanup()
    }
  })

  test('a refused save without a warning gets the fallback message', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service, { saveCredentials: mock(() => ({ success: false })) })
    const flow = await mountFlow(deps, (_login, persistLogin) => persistLogin({ profileId: 'p1' }))
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'error', 'save error')
      expect(flow.latest()).toEqual({
        state: 'error',
        message: 'Antigravity sign-in succeeded, but the login could not be saved securely.',
      })
    } finally {
      await flow.cleanup()
    }
  })

  test('a loadAccount error (no project) is the error state, and onAuthenticated is not called', async () => {
    const service = fakeService()
    const onAuthenticated = mock(() => {})
    const saveCredentials = mock(() => ({ success: true }))
    const { deps } = makeDeps(service, {
      saveCredentials,
      loadAccount: mock(async () => {
        throw new Error('This Google account has no Antigravity project yet.')
      }),
    })
    const flow = await mountFlow(deps, onAuthenticated)
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'error', 'account error')
      expect(flow.latest()).toEqual({
        state: 'error',
        message: 'This Google account has no Antigravity project yet.',
      })
    } finally {
      await flow.cleanup()
    }
    expect(onAuthenticated).not.toHaveBeenCalled()
    // Nothing was saved: the login that worked before stays as it was.
    expect(saveCredentials).not.toHaveBeenCalled()
  })

  test('a non-Error rejection is shown through String()', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service, { loadAccount: () => Promise.reject('plain failure') })
    const flow = await mountFlow(deps)
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'error', 'string error')
      expect(flow.latest()).toEqual({ state: 'error', message: 'plain failure' })
    } finally {
      await flow.cleanup()
    }
  })

  test('a failed browser sign-in is the error state', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service)
    const flow = await mountFlow(deps)
    try {
      await service.started
      service.finish.reject(new Error('Antigravity sign-in failed (400): invalid_grant'))
      await flow.until(s => s.state === 'error', 'flow error')
      expect(flow.latest()).toEqual({ state: 'error', message: 'Antigravity sign-in failed (400): invalid_grant' })
    } finally {
      await flow.cleanup()
    }
    expect(deps.saveCredentials).not.toHaveBeenCalled()
  })

  test('a rejection from onAuthenticated lands on the error state', async () => {
    const service = fakeService()
    const { deps } = makeDeps(service)
    const flow = await mountFlow(deps, async () => {
      throw new Error('profile could not be saved')
    })
    try {
      await service.started
      service.finish.resolve(CREDS)
      await flow.until(s => s.state === 'error', 'callback error')
      expect(flow.latest()).toEqual({ state: 'error', message: 'profile could not be saved' })
    } finally {
      await flow.cleanup()
    }
  })

  test('a re-render with a new onAuthenticated keeps the same sign-in, and the latest callback gets the login', async () => {
    // ProviderManager passes an inline arrow, so every re-render of it hands
    // the hook a new function; that must not restart the browser sign-in.
    const service = fakeService()
    const { deps, createOAuthService } = makeDeps(service)
    const seen: string[] = []
    let rerender: (() => void) | undefined
    function Harness(): React.ReactNode {
      const [round, setRound] = React.useState(0)
      rerender = () => setRound(r => r + 1)
      const status = useAntigravityOAuthFlow({
        client: CLIENT,
        onAuthenticated: login => {
          seen.push(`round${round}:${login.project}`)
        },
        deps,
      })
      return <Text>{`${status.state}:${round}`}</Text>
    }
    const mounted = await mountHook(<Harness />)
    try {
      await service.started
      rerender?.()
      await Bun.sleep(30)
      rerender?.()
      await Bun.sleep(30)
      expect(createOAuthService).toHaveBeenCalledTimes(1)
      expect(service.startOAuthFlow).toHaveBeenCalledTimes(1)
      expect(service.cleanup).not.toHaveBeenCalled()
      service.finish.resolve(CREDS)
      await waitForCondition(() => seen.length > 0, { label: 'onAuthenticated' })
    } finally {
      await mounted.cleanup()
    }
    expect(seen).toEqual([`round2:${ACCOUNT.project}`])
  })

  test('unmounting cleans the service up and ignores a late sign-in', async () => {
    const service = fakeService()
    const onAuthenticated = mock(() => {})
    const { deps } = makeDeps(service)
    const flow = await mountFlow(deps, onAuthenticated)
    const openUrl = await service.started
    await flow.cleanup()
    expect(service.cleanup).toHaveBeenCalledTimes(1)
    const seen = flow.statuses.length

    // A browser callback after the unmount opens nothing.
    await openUrl(AUTH_URL)
    expect(deps.openBrowser).not.toHaveBeenCalled()
    service.finish.resolve(CREDS)
    await Bun.sleep(30)
    expect(deps.saveCredentials).not.toHaveBeenCalled()
    expect(deps.loadAccount).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(flow.statuses.length).toBe(seen)
  })

  test('an account that loads after the unmount is neither saved nor handed on', async () => {
    const service = fakeService()
    const account = deferred<AntigravityAccount>()
    const onAuthenticated = mock(() => {})
    const saveCredentials = mock((_blob: AntigravityTokens) => ({ success: true }))
    const loadAccount = mock(() => account.promise)
    const { deps } = makeDeps(service, { saveCredentials, loadAccount })
    const flow = await mountFlow(deps, onAuthenticated)
    await service.started
    service.finish.resolve(CREDS)
    await waitForCondition(() => loadAccount.mock.calls.length > 0, { label: 'loadAccount' })
    await flow.cleanup()
    account.resolve(ACCOUNT)
    await Bun.sleep(20)
    expect(saveCredentials).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
  })
})
