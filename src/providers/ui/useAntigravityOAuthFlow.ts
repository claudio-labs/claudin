import * as React from 'react'

import { AntigravityOAuthService } from 'src/providers/oauth/antigravityOAuth.js'
import {
  replaceAntigravityLogin,
  type AntigravityTokens,
} from 'src/providers/oauth/antigravityCredentials.js'
import type { AntigravityOAuthClient } from 'src/providers/oauth/antigravityOAuthShared.js'
import { loadAntigravityLogin, type AntigravityAccount } from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import { openBrowser } from 'src/shared/browser.js'
import { isBareMode } from 'src/shared/envUtils.js'

export type AntigravityOAuthFlowStatus =
  | { state: 'starting' }
  | { state: 'waiting'; authUrl: string; browserOpened: boolean | null }
  | { state: 'checking' }
  | { state: 'error'; message: string }

/** The new login, its account, and the model the account's list starts a profile on. */
export type AntigravityLogin = AntigravityTokens & AntigravityAccount & { defaultModel?: string }

export type PersistAntigravityLogin = (login: { profileId: string }) => void

type AntigravityOAuthServiceLike = Pick<AntigravityOAuthService, 'startOAuthFlow' | 'cleanup'>

export type AntigravityOAuthFlowDependencies = {
  createOAuthService?: () => AntigravityOAuthServiceLike
  saveCredentials?: typeof replaceAntigravityLogin
  loadAccount?: (credentials: AntigravityTokens) => Promise<AntigravityAccount & { defaultModel?: string }>
  openBrowser?: typeof openBrowser
  isBareMode?: typeof isBareMode
}

function createDefaultOAuthService(): AntigravityOAuthServiceLike {
  return new AntigravityOAuthService()
}

function loadDefaultAccount(credentials: AntigravityTokens): Promise<AntigravityAccount & { defaultModel?: string }> {
  return loadAntigravityLogin(credentials)
}

/**
 * The browser sign-in with `client`, then `loadCodeAssist` and the model list
 * read with the new tokens, so an account Antigravity has not set up fails
 * here rather than on the first prompt. Only then is the login handed over, with
 * the callback that stores it under a profile: a sign-in that fails leaves the
 * login that worked as it was.
 */
export function useAntigravityOAuthFlow(options: {
  client: AntigravityOAuthClient
  onAuthenticated: (login: AntigravityLogin, persistLogin: PersistAntigravityLogin) => void | Promise<void>
  deps?: AntigravityOAuthFlowDependencies
}): AntigravityOAuthFlowStatus {
  const { client, onAuthenticated, deps } = options
  const createOAuthService = deps?.createOAuthService ?? createDefaultOAuthService
  const saveCredentials = deps?.saveCredentials ?? replaceAntigravityLogin
  const loadAccount = deps?.loadAccount ?? loadDefaultAccount
  const openBrowserFn = deps?.openBrowser ?? openBrowser
  const isBareModeFn = deps?.isBareMode ?? isBareMode
  const [status, setStatus] = React.useState<AntigravityOAuthFlowStatus>({ state: 'starting' })
  // ProviderManager passes an inline callback, a new one on each of its
  // renders. Read through a ref so a re-render does not restart the sign-in
  // (a new loopback listener and a new browser tab each time).
  const onAuthenticatedRef = React.useRef(onAuthenticated)
  onAuthenticatedRef.current = onAuthenticated
  // The client is fixed for the screen's life (the step above hands it over
  // once); read through a ref so an equal pair in a new object is no restart.
  const clientRef = React.useRef(client)

  React.useEffect(() => {
    if (isBareModeFn()) {
      setStatus({ state: 'error', message: 'Antigravity sign-in is unavailable in --bare because secure storage is disabled.' })
      return
    }
    let cancelled = false
    const service = createOAuthService()
    void service
      .startOAuthFlow(async authUrl => {
        if (cancelled) return
        setStatus({ state: 'waiting', authUrl, browserOpened: null })
        const browserOpened = await openBrowserFn(authUrl)
        if (!cancelled) setStatus({ state: 'waiting', authUrl, browserOpened })
      }, clientRef.current)
      .then(async credentials => {
        if (cancelled) return
        setStatus({ state: 'checking' })
        const { defaultModel, ...account } = await loadAccount(credentials)
        if (cancelled) return
        const persistLogin: PersistAntigravityLogin = ({ profileId }) => {
          const saved = saveCredentials({ ...credentials, ...account, profileId })
          if (!saved.success) {
            throw new Error(saved.warning ?? 'Antigravity sign-in succeeded, but the login could not be saved securely.')
          }
        }
        await onAuthenticatedRef.current(
          { ...credentials, ...account, ...(defaultModel && { defaultModel }) },
          persistLogin,
        )
      })
      .catch(error => {
        if (cancelled) return
        setStatus({ state: 'error', message: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
      service.cleanup()
    }
  }, [createOAuthService, isBareModeFn, loadAccount, openBrowserFn, saveCredentials])

  return status
}
