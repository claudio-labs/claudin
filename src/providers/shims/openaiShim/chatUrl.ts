// The Chat Completions endpoint for a base URL, Azure's deployment path included (moved from messagesClient.ts's _doOpenAIRequest).
import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import type { ResolvedProviderRequest } from 'src/providers/presets/providerConfig.js'

type ChatCompletionsUrlDeps = {
  isAzure: boolean
  request: Pick<ResolvedProviderRequest, 'resolvedModel'>
  profileForKey: Pick<ResolvedProvider, 'model'> | null
}

export function buildChatCompletionsUrl(
  baseUrl: string,
  { isAzure, request, profileForKey }: ChatCompletionsUrlDeps,
): string {
  // Azure Cognitive Services / Azure OpenAI require a deployment-specific
  // path and an api-version query parameter.
  if (isAzure) {
    const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? '2024-12-01-preview'
    const deployment = request.resolvedModel ?? profileForKey?.model ?? 'gpt-4o'

    // If base URL already contains /deployments/, use it as-is with api-version.
    if (/\/deployments\//i.test(baseUrl)) {
      const normalizedBase = baseUrl.replace(/\/+$/, '')
      return `${normalizedBase}/chat/completions?api-version=${apiVersion}`
    }

    // Strip trailing /v1 or /openai/v1 if present, then build Azure path.
    const normalizedBase = baseUrl
      .replace(/\/(openai\/)?v1\/?$/, '')
      .replace(/\/+$/, '')

    return `${normalizedBase}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`
  }

  return `${baseUrl}/chat/completions`
}
