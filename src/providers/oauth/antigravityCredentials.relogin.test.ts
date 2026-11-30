// A new sign-in replaces the stored login whole: the previous account's
// project, tier and e-mail must not survive next to the new tokens. Only the
// profile the login belongs to carries over, so a re-login updates that
// profile. Replacing or clearing the login also moves the login epoch, which
// tells the cached Code Assist account (codeAssist.ts) to load again.
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { createMemorySecureStorage } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  _resetAntigravityRefreshStateForTesting,
  ANTIGRAVITY_STORAGE_KEY,
  clearAntigravityCredentials,
  credentialsFromTokenResponse,
  getAntigravityLoginEpoch,
  readAntigravityCredentials,
  replaceAntigravityLogin,
  saveAntigravityCredentials,
} from 'src/providers/oauth/antigravityCredentials.js'

const originalSimple = process.env.CLAUDIN_SIMPLE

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
  _resetAntigravityRefreshStateForTesting()
  _setSecureStorageForTesting(createMemorySecureStorage({ [ANTIGRAVITY_STORAGE_KEY]: OLD }))
})

afterEach(() => {
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
  _setSecureStorageForTesting(null)
  _resetAntigravityRefreshStateForTesting()
})

test('a fresh login replaces the old account: no project, tier or e-mail carried over; the profile id kept', () => {
  const fresh = credentialsFromTokenResponse({ access_token: 'ya29.new', refresh_token: '1//new', expires_in: 3600 })
  expect(replaceAntigravityLogin({ ...fresh, project: 'project-b' }).success).toBe(true)

  const stored = readAntigravityCredentials()!
  expect(stored.accessToken).toBe('ya29.new')
  expect(stored.project).toBe('project-b')
  expect({ tierName: stored.tierName, tierId: stored.tierId, email: stored.email }).toEqual({
    tierName: undefined,
    tierId: undefined,
    email: undefined,
  })
  expect(stored.profileId).toBe('profile-old')
})

test('a refresh-style save still merges over the stored login', () => {
  saveAntigravityCredentials({ accessToken: 'ya29.refreshed', expiresAt: 1 })
  expect(readAntigravityCredentials()).toMatchObject({ ...OLD, accessToken: 'ya29.refreshed' })
})

test('replacing or clearing the login moves the epoch; a merge does not', () => {
  const start = getAntigravityLoginEpoch()
  saveAntigravityCredentials({ accessToken: 'ya29.refreshed' })
  expect(getAntigravityLoginEpoch()).toBe(start)
  replaceAntigravityLogin({ accessToken: 'ya29.new', refreshToken: '1//new' })
  expect(getAntigravityLoginEpoch()).toBe(start + 1)
  clearAntigravityCredentials()
  expect(getAntigravityLoginEpoch()).toBe(start + 2)
})
