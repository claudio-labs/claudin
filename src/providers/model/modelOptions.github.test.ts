import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { mock } from 'bun:test'

import { resetModelStringsForTestingOnly } from 'src/platform/bootstrap/state.js'
import { resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'

// Plain-object copy, not the live namespace: `mock.module()` rewrites a
// namespace in place, so a bare `await import` would leave this variable
// pointing at the `getAPIProvider: () => 'github'` stub installed below — and
// the `afterAll` restore would then re-install that stub instead of undoing it.
// It pinned the whole run to the github provider, which is how
// `renderModelName` stopped mapping Claude ids and broke
// `ProviderModelIndicator.test.ts` two directories away.
const realProvidersModule = { ...(await import('src/providers/model/providers.js')) }

async function importFreshModelOptionsModule() {
  mock.module('./providers.js', () => ({
    ...realProvidersModule,
    getAPIProvider: () => 'github',
  }))
  const nonce = `${Date.now()}-${Math.random()}`
  return import(`./modelOptions.js?ts=${nonce}`)
}

const originalEnv = {
  CLAUDIN_USE_GITHUB: process.env.CLAUDIN_USE_GITHUB,
  CLAUDIN_USE_OPENAI: process.env.CLAUDIN_USE_OPENAI,
  CLAUDIN_USE_GEMINI: process.env.CLAUDIN_USE_GEMINI,
  CLAUDIN_USE_BEDROCK: process.env.CLAUDIN_USE_BEDROCK,
  CLAUDIN_USE_VERTEX: process.env.CLAUDIN_USE_VERTEX,
  CLAUDIN_USE_FOUNDRY: process.env.CLAUDIN_USE_FOUNDRY,
  OPENAI_MODEL: process.env.OPENAI_MODEL,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  ANTHROPIC_CUSTOM_MODEL_OPTION: process.env.ANTHROPIC_CUSTOM_MODEL_OPTION,
}

// `process.env.X = saved` stores the literal string "undefined" when the
// variable was unset, and every one of these is unset in a normal environment.
// OPENAI_MODEL="undefined" leaked that way for the rest of the run and put a
// model called `undefined` in the /model picker — codexModelSurface.test.ts
// fails on it whenever it runs after this file (testing.md, "Process-global
// state a test file must put back").
function restoreEnv(name: keyof typeof originalEnv): void {
  const saved = originalEnv[name]
  if (saved === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = saved
  }
}

beforeEach(() => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.CLAUDIN_USE_OPENAI
  delete process.env.CLAUDIN_USE_GEMINI
  delete process.env.CLAUDIN_USE_BEDROCK
  delete process.env.CLAUDIN_USE_VERTEX
  delete process.env.CLAUDIN_USE_FOUNDRY
  delete process.env.OPENAI_MODEL
  delete process.env.OPENAI_BASE_URL
  delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION
  resetModelStringsForTestingOnly()
})

afterEach(() => {
  for (const name of Object.keys(originalEnv) as (keyof typeof originalEnv)[]) {
    restoreEnv(name)
  }
  saveGlobalConfig(current => ({
    ...current,
    additionalModelOptionsCache: [],
    additionalModelOptionsCacheScope: undefined,
    openaiAdditionalModelOptionsCache: [],
    openaiAdditionalModelOptionsCacheByProfile: {},
    providerProfiles: [],
    activeProviderProfileId: undefined,
  }))
  resetModelStringsForTestingOnly()
})

test('GitHub provider exposes default + all Copilot models in /model options', async () => {
  process.env.CLAUDIN_USE_GITHUB = '1'
  delete process.env.CLAUDIN_USE_OPENAI
  delete process.env.CLAUDIN_USE_GEMINI
  delete process.env.CLAUDIN_USE_BEDROCK
  delete process.env.CLAUDIN_USE_VERTEX
  delete process.env.CLAUDIN_USE_FOUNDRY

  process.env.OPENAI_MODEL = 'gpt-4o'
  delete process.env.ANTHROPIC_CUSTOM_MODEL_OPTION

  const { getModelOptions } = await importFreshModelOptionsModule()
  const options = getModelOptions(false)
  const nonDefault = options.filter(
    (option: { value: unknown }) => option.value !== null,
  )

  expect(nonDefault.length).toBeGreaterThan(1)
  expect(nonDefault.some((o: { value: unknown }) => o.value === 'gpt-4o')).toBe(true)
  expect(nonDefault.some((o: { value: unknown }) => o.value === 'gpt-5.2-codex')).toBe(true)
})

afterAll(() => {
  mock.module('./providers.js', () => realProvidersModule)
  resetGlobalConfigForTests()
})
