// The Chat Completions URL, Azure's deployment path included. The Azure arm
// moved here from messagesClient.ts with no suite reaching it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { buildChatCompletionsUrl } from 'src/providers/shims/openaiShim/chatUrl.js'

const savedApiVersion = process.env.AZURE_OPENAI_API_VERSION

beforeEach(() => {
  delete process.env.AZURE_OPENAI_API_VERSION
})

afterEach(() => {
  if (savedApiVersion === undefined) delete process.env.AZURE_OPENAI_API_VERSION
  else process.env.AZURE_OPENAI_API_VERSION = savedApiVersion
})

const NOT_AZURE = { isAzure: false, request: { resolvedModel: 'gpt-5.5' }, profileForKey: null }

function azure(resolvedModel: string | undefined, profileModel?: string) {
  return {
    isAzure: true,
    request: { resolvedModel } as { resolvedModel: string },
    profileForKey: profileModel === undefined ? null : { model: profileModel },
  }
}

describe('buildChatCompletionsUrl', () => {
  test('a non-Azure base URL gets /chat/completions appended as it is', () => {
    expect(buildChatCompletionsUrl('https://api.openai.com/v1', NOT_AZURE)).toBe(
      'https://api.openai.com/v1/chat/completions',
    )
  })

  test('Azure builds the deployment path from the resolved model, with the default api-version', () => {
    expect(buildChatCompletionsUrl('https://acme.openai.azure.com', azure('gpt-5.5'))).toBe(
      'https://acme.openai.azure.com/openai/deployments/gpt-5.5/chat/completions?api-version=2024-12-01-preview',
    )
  })

  test('Azure strips a trailing /v1, /openai/v1 and slashes before adding the path', () => {
    const want = 'https://acme.openai.azure.com/openai/deployments/m/chat/completions?api-version=2024-12-01-preview'
    expect(buildChatCompletionsUrl('https://acme.openai.azure.com/v1/', azure('m'))).toBe(want)
    expect(buildChatCompletionsUrl('https://acme.openai.azure.com/openai/v1', azure('m'))).toBe(want)
    expect(buildChatCompletionsUrl('https://acme.openai.azure.com//', azure('m'))).toBe(want)
  })

  test('a base URL that already names a deployment is kept, trailing slashes dropped', () => {
    expect(
      buildChatCompletionsUrl('https://acme.openai.azure.com/openai/Deployments/mine/', azure('ignored')),
    ).toBe('https://acme.openai.azure.com/openai/Deployments/mine/chat/completions?api-version=2024-12-01-preview')
  })

  test('the deployment falls back to the profile model, then to gpt-4o', () => {
    expect(buildChatCompletionsUrl('https://a.azure.com', azure(undefined, 'from-profile'))).toBe(
      'https://a.azure.com/openai/deployments/from-profile/chat/completions?api-version=2024-12-01-preview',
    )
    expect(buildChatCompletionsUrl('https://a.azure.com', azure(undefined))).toBe(
      'https://a.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-12-01-preview',
    )
  })

  test('AZURE_OPENAI_API_VERSION picks the api-version on both Azure paths', () => {
    process.env.AZURE_OPENAI_API_VERSION = '2025-04-01'
    expect(buildChatCompletionsUrl('https://a.azure.com', azure('m'))).toBe(
      'https://a.azure.com/openai/deployments/m/chat/completions?api-version=2025-04-01',
    )
    expect(buildChatCompletionsUrl('https://a.azure.com/openai/deployments/m', azure('m'))).toBe(
      'https://a.azure.com/openai/deployments/m/chat/completions?api-version=2025-04-01',
    )
  })
})
