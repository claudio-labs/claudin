import * as React from 'react'

import { saveZaiCredentials } from 'src/providers/oauth/zaiCredentials.js'
import { ZaiOAuthService, type ZaiSession } from 'src/providers/oauth/zaiOAuth.js'
import { openBrowser } from 'src/shared/browser.js'
import { isBareMode } from 'src/shared/envUtils.js'

export type ZaiOAuthFlowStatus =
  | { state: 'starting' }
  | {
      state: 'waiting'
      authorizeUrl: string
      /** Unset while the browser is being opened. */
      browserOpened?: boolean
    }
  | { state: 'error'; message: string }

type PersistZaiOAuthCredentials = (options?: { profileId?: string }) => void

type ZaiOAuthServiceLike = Pick<ZaiOAuthService, 'startLogin' | 'cleanup'>

export type ZaiOAuthFlowDependencies = {
  createOAuthService?: () => ZaiOAuthServiceLike
  saveZaiCredentials?: typeof saveZaiCredentials
  isBareMode?: typeof isBareMode
  openBrowser?: typeof openBrowser
}

function createDefaultOAuthService(): ZaiOAuthServiceLike {
  return new ZaiOAuthService()
}

/**
 * Drives the Z.ai login: opens chat.z.ai in the browser once (the URL stays on
 * screen for SSH and headless sessions), waits for the sign-in, then hands the
 * session to `onAuthenticated` with a callback that stores it under a profile id.
 */
export function useZaiOAuthFlow(options: {
  onAuthenticated: (session: ZaiSession, persistCredentials: PersistZaiOAuthCredentials) => void | Promise<void>
  deps?: ZaiOAuthFlowDependencies
}): ZaiOAuthFlowStatus {
  const { onAuthenticated } = options
  const createOAuthService = options.deps?.createOAuthService ?? createDefaultOAuthService
  const saveCredentials = options.deps?.saveZaiCredentials ?? saveZaiCredentials
  const isBareModeFn = options.deps?.isBareMode ?? isBareMode
  const openBrowserFn = options.deps?.openBrowser ?? openBrowser
  const [status, setStatus] = React.useState<ZaiOAuthFlowStatus>({ state: 'starting' })
  // ProviderManager passes an inline callback, a new one on each of its renders.
  // Read through a ref so a re-render does not restart the login (a new
  // cli/init, the open URL dead, and a second browser tab).
  const onAuthenticatedRef = React.useRef(onAuthenticated)
  onAuthenticatedRef.current = onAuthenticated

  React.useEffect(() => {
    if (isBareModeFn()) {
      setStatus({
        state: 'error',
        message: 'Z.ai login is unavailable in --bare because secure storage is disabled.',
      })
      return
    }

    let cancelled = false
    const oauthService = createOAuthService()

    void oauthService
      .startLogin(async authorizeUrl => {
        if (cancelled) return
        setStatus({ state: 'waiting', authorizeUrl })
        const opened = await openBrowserFn(authorizeUrl).catch(() => false)
        if (!cancelled) setStatus({ state: 'waiting', authorizeUrl, browserOpened: opened })
      })
      .then(async session => {
        if (cancelled) return
        const persistCredentials: PersistZaiOAuthCredentials = persistOptions => {
          const saved = saveCredentials({ ...session, profileId: persistOptions?.profileId })
          if (!saved.success) {
            throw new Error(saved.warning ?? 'Z.ai login succeeded, but the session could not be saved securely.')
          }
        }
        await onAuthenticatedRef.current(session, persistCredentials)
      })
      .catch(error => {
        if (cancelled) return
        setStatus({ state: 'error', message: error instanceof Error ? error.message : String(error) })
      })

    return () => {
      cancelled = true
      oauthService.cleanup()
    }
  }, [createOAuthService, isBareModeFn, openBrowserFn, saveCredentials])

  return status
}
