// The account (project, tier) and catalog are loaded once per login, not per
// process: a new sign-in in /provider, or a deleted login, makes the next
// request load them again.
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { createMemorySecureStorage } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  clearAntigravityCredentials,
  readAntigravityCredentialsAsync,
  replaceAntigravityLogin,
  saveAntigravityCredentials,
} from 'src/providers/oauth/antigravityCredentials.js'
import {
  _resetAntigravityAccountForTesting,
  ensureAntigravityAccount,
  type CodeAssistDeps,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'

function accountDeps(project: string, token: string): CodeAssistDeps & { methods: string[] } {
  const methods: string[] = []
  return {
    methods,
    fetch: async request => {
      const method = /:(\w+)(?:\?|$)/.exec(request.url)?.[1] ?? ''
      methods.push(method)
      if (method === 'loadCodeAssist') return Response.json({ cloudaicompanionProject: project, currentTier: { id: 'free-tier' } })
      if (method === 'fetchAvailableModels') return Response.json({ models: {} })
      return Response.json({})
    },
    refresh: async () => ({ refreshed: false, credentials: { profileId: 'p1', accessToken: token } }),
    readCredentials: readAntigravityCredentialsAsync,
    saveCredentials: saveAntigravityCredentials,
  }
}

beforeEach(() => {
  _setSecureStorageForTesting(createMemorySecureStorage())
  _resetAntigravityAccountForTesting()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  _resetAntigravityAccountForTesting()
})

test('a new sign-in in the same process is used with its own project', async () => {
  replaceAntigravityLogin({ profileId: 'p1', accessToken: 'ya29.a', refreshToken: '1//a', project: 'project-a' })
  expect((await ensureAntigravityAccount(accountDeps('project-a', 'ya29.a'))).project).toBe('project-a')

  replaceAntigravityLogin({ profileId: 'p1', accessToken: 'ya29.b', refreshToken: '1//b', project: 'project-b' })
  const second = accountDeps('project-b', 'ya29.b')
  expect((await ensureAntigravityAccount(second)).project).toBe('project-b')
  expect(second.methods.slice(0, 2)).toEqual(['loadCodeAssist', 'fetchAvailableModels'])
})

test('a deleted login is not served from the cache', async () => {
  replaceAntigravityLogin({ profileId: 'p1', accessToken: 'ya29.a', refreshToken: '1//a' })
  await ensureAntigravityAccount(accountDeps('project-a', 'ya29.a'))
  clearAntigravityCredentials('p1')

  const again = accountDeps('project-c', 'ya29.c')
  expect((await ensureAntigravityAccount(again)).project).toBe('project-c')
  expect(again.methods[0]).toBe('loadCodeAssist')
})

test('a token refresh keeps the cached account', async () => {
  replaceAntigravityLogin({ profileId: 'p1', accessToken: 'ya29.a', refreshToken: '1//a' })
  await ensureAntigravityAccount(accountDeps('project-a', 'ya29.a'))
  saveAntigravityCredentials({ profileId: 'p1', accessToken: 'ya29.a2', expiresAt: 1 })

  const after = accountDeps('project-other', 'ya29.a2')
  expect((await ensureAntigravityAccount(after)).project).toBe('project-a')
  expect(after.methods).toEqual([])
})
