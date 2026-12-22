import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import type { ClientOptions as BedrockClientOptions } from '@anthropic-ai/bedrock-sdk'
import { randomUUID } from 'crypto'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getAnthropicApiKey,
  getApiKeyFromApiKeyHelper,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
  refreshAndGetAwsCredentials,
  refreshGcpCredentialsIfNeeded,
} from 'src/providers/auth/auth.js'
import { getUserAgent } from 'src/shared/http.js'
import { parseWholeNumberEnvVar } from 'src/shared/envValidation.js'
import { getSmallFastModel } from 'src/providers/model/model.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  isGithubNativeAnthropicMode,
} from 'src/providers/model/providers.js'
import { getProxyFetchOptions } from 'src/providers/transport/proxy.js'
import { withH2Fallback } from 'src/providers/transport/h2Fallback.js'
import { pickFetch } from 'src/providers/transport/pickFetch.js'
import { buildIdentityHeaders } from 'src/providers/transport/identityHeaders.js'
import { getClaudinUserAgent } from 'src/providers/transport/userAgent.js'
import {
  getIsNonInteractiveSession,
  getSessionId,
} from 'src/platform/bootstrap/state.js'
import { isDebugToStdErr, logForDebugging } from 'src/shared/debug.js'
import {
  getAWSRegion,
  getVertexRegionForModel,
  isEnvTruthy,
} from 'src/shared/envUtils.js'
import { requestModelFor, tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { clientDefersTools } from 'src/providers/shims/clientToolSearch/capability.js'
import { resolveCompatWire } from 'src/providers/presets/compatWires.js'
import { usesConverse } from 'src/providers/shims/bedrockConverse/models.js'

const importRuntimeModule = new Function(
  'specifier',
  'return import(specifier)',
) as (specifier: string) => Promise<any>

/**
 * Environment variables for different client types:
 *
 * Direct API:
 * - ANTHROPIC_API_KEY: Required for direct API access
 *
 * AWS Bedrock:
 * - AWS credentials configured via aws-sdk defaults
 * - AWS_REGION or AWS_DEFAULT_REGION: Sets the AWS region for all models (default: us-east-1)
 * - ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: Optional. Override AWS region specifically for the small fast model (Haiku)
 *
 * Foundry (Azure):
 * - ANTHROPIC_FOUNDRY_RESOURCE: Your Azure resource name (e.g., 'my-resource')
 *   For the full endpoint: https://{resource}.services.ai.azure.com/anthropic/v1/messages
 * - ANTHROPIC_FOUNDRY_BASE_URL: Optional. Alternative to resource - provide full base URL directly
 *   (e.g., 'https://my-resource.services.ai.azure.com')
 *
 * Authentication (one of the following):
 * - ANTHROPIC_FOUNDRY_API_KEY: Your Microsoft Foundry API key (if using API key auth)
 * - Azure AD authentication: If no API key is provided, uses DefaultAzureCredential
 *   which supports multiple auth methods (environment variables, managed identity,
 *   Azure CLI, etc.). See: https://docs.microsoft.com/en-us/javascript/api/@azure/identity
 *
 * Vertex AI:
 * - Model-specific region variables (highest priority):
 *   - VERTEX_REGION_CLAUDE_3_5_HAIKU: Region for Claude 3.5 Haiku model
 *   - VERTEX_REGION_CLAUDE_HAIKU_4_5: Region for Claude Haiku 4.5 model
 *   - VERTEX_REGION_CLAUDE_3_5_SONNET: Region for Claude 3.5 Sonnet model
 *   - VERTEX_REGION_CLAUDE_3_7_SONNET: Region for Claude 3.7 Sonnet model
 * - CLOUD_ML_REGION: Optional. The default GCP region to use for all models
 *   If specific model region not specified above
 * - ANTHROPIC_VERTEX_PROJECT_ID: Required. Your GCP project ID
 * - Standard GCP credentials configured via google-auth-library
 *
 * Priority for determining region:
 * 1. Hardcoded model-specific environment variables
 * 2. Global CLOUD_ML_REGION variable
 * 3. Default region from config
 * 4. Fallback region (us-east5)
 */

function createStderrLogger(): ClientOptions['logger'] {
  return {
    error: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK ERROR]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    warn: (msg, ...args) => console.error('[Anthropic SDK WARN]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    info: (msg, ...args) => console.error('[Anthropic SDK INFO]', msg, ...args),
    debug: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK DEBUG]', msg, ...args),
  }
}

function getApiTimeoutMs(): number {
  return parseWholeNumberEnvVar('API_TIMEOUT_MS', process.env.API_TIMEOUT_MS, 600 * 1000, 1)
}

// `@anthropic-ai/sdk` 1.x sends `anthropic-version: 2026-10-21` and the API
// key as `Authorization: Bearer`. Every lane keeps what 0.x sent, as Claude
// Code 2.1.311 still does: Bedrock takes 2026-10-21 only from Claude 4.7 on, and
// bedrock-sdk and vertex-sdk 1.x copy this header into the body's
// `anthropic_version`, where 0.x wrote the platform's own version.
const ANTHROPIC_VERSION = '2023-06-01'
const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31'
const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16'

/** Sends the API key as `X-Api-Key`, which gateways that speak the Messages API read. */
class AnthropicWithApiKeyHeader extends Anthropic {
  protected override async apiKeyAuth(...args: Parameters<Anthropic['apiKeyAuth']>) {
    const headers = await super.apiKeyAuth(...args)
    if (headers && this.apiKey != null) {
      headers.values.delete('authorization')
      headers.values.set('x-api-key', this.apiKey)
    }
    return headers
  }

  // SDK 1.3 marks a beta endpoint with an internal `__qualifiers` field where
  // 1.2 put `?beta=true` in its path; Claude Code 2.1.316 still sends the query.
  // A query rather than a path suffix, because this runs again on every retry.
  protected override async prepareOptions(...args: Parameters<Anthropic['prepareOptions']>) {
    await super.prepareOptions(...args)
    const [options] = args
    if ((options as { __qualifiers?: { beta?: string } }).__qualifiers?.beta === 'true') {
      options.query = { ...options.query, beta: 'true' }
    }
  }
}

type AnthropicClientOptions = {
  apiKey?: string
  maxRetries: number
  model?: string
  fetchOverride?: ClientOptions['fetch']
  source?: string
}

export async function getAnthropicClient(options: AnthropicClientOptions): Promise<Anthropic> {
  const client = await buildAnthropicClient(options)
  // A wire without server-side tool search gets the client-side half in
  // front of whatever client it uses; first-party and the other native
  // Anthropic lanes come back untouched.
  if (!clientDefersTools(options.model)) return client
  const { withClientToolSearch } = await import('src/providers/shims/clientToolSearch/wrapClient.js')
  return withClientToolSearch(client)
}

async function buildAnthropicClient({
  apiKey,
  maxRetries,
  model,
  fetchOverride,
  source,
}: AnthropicClientOptions): Promise<Anthropic> {
  const containerId = process.env.CLAUDE_CODE_CONTAINER_ID
  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  const clientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  const customHeaders = getCustomHeaders()
  const defaultHeaders: { [key: string]: string } = {
    'anthropic-version': ANTHROPIC_VERSION,
    // Who we tell the endpoint we are. Upstream's identity only on the
    // first-party lane — this object also reaches the OpenAI-compat shim,
    // Copilot and bedrock/vertex/foundry. See identityHeaders.ts.
    ...buildIdentityHeaders({
      firstParty: isFirstPartyAnthropicBaseUrl(),
      sessionId: getSessionId(),
      firstPartyUserAgent: getUserAgent(),
      claudinUserAgent: getClaudinUserAgent(),
    }),
    ...customHeaders,
    ...(containerId ? { 'x-claude-remote-container-id': containerId } : {}),
    ...(remoteSessionId
      ? { 'x-claude-remote-session-id': remoteSessionId }
      : {}),
    // SDK consumers can identify their app/library for backend analytics
    ...(clientApp ? { 'x-client-app': clientApp } : {}),
  }

  // Log API client configuration for HFI debugging
  logForDebugging(
    `[API:request] Creating client, customHeaders present: ${Object.keys(customHeaders).length > 0}, has Authorization header: ${!!customHeaders['Authorization']}`,
  )

  // Add additional protection header if enabled via env var
  const additionalProtectionEnabled = isEnvTruthy(
    process.env.CLAUDIN_ADDITIONAL_PROTECTION,
  )
  if (additionalProtectionEnabled) {
    defaultHeaders['x-anthropic-additional-protection'] = 'true'
  }

  logForDebugging('[API:auth] OAuth token check starting')
  await checkAndRefreshOAuthTokenIfNeeded()
  logForDebugging('[API:auth] OAuth token check complete')

  if (!isClaudeAISubscriber()) {
    await configureApiKeyHeaders(defaultHeaders, getIsNonInteractiveSession())
  }

  const resolvedFetch = buildFetch(fetchOverride, source)

  const ARGS = {
    defaultHeaders,
    maxRetries,
    timeout: getApiTimeoutMs(),
    // SDK 1.19 ends a stream after 5 minutes without data. The idle watchdog in
    // streaming.ts owns that call, so CLAUDIN_STREAM_IDLE_TIMEOUT_MS above 5
    // minutes and CLAUDIN_ENABLE_STREAM_WATCHDOG=0 keep meaning what they say.
    streamIdleTimeout: null,
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({
      forAnthropicAPI: true,
      provider: getAPIProvider(),
    }) as ClientOptions['fetchOptions'],
    ...(resolvedFetch && {
      fetch: resolvedFetch,
    }),
  }
  const activeProvider = tryGetActiveProvider()
  const transport = activeProvider?.transport

  // GitHub provider in native Anthropic API mode: send requests in Anthropic
  // format so cache_control blocks are honoured and prompt caching works.
  // Requires the GitHub endpoint to support Anthropic's messages API for the
  // model (Claude models on api.githubcopilot.com do).
  if (isGithubNativeAnthropicMode(model)) {
    const githubBaseUrl =
      activeProvider?.baseUrl?.replace(/\/$/, '') ??
      'https://api.githubcopilot.com'
    const githubToken = activeProvider?.extras?.githubToken ?? activeProvider?.apiKey ?? ''
    const [{ COPILOT_HEADERS }, { wrapFetchWithCopilotHeaders }] =
      await Promise.all([
        import('src/providers/shims/openaiShim/constants.js'),
        import('src/providers/oauth/copilotHeaders.js'),
      ])
    const nativeArgs: ConstructorParameters<typeof Anthropic>[0] = {
      ...ARGS,
      baseURL: githubBaseUrl,
      authToken: githubToken,
      // No apiKey — we authenticate via Bearer token (authToken)
      apiKey: null,
      defaultHeaders: {
        ...defaultHeaders,
        ...COPILOT_HEADERS,
      },
      // x-initiator / Copilot-Vision-Request depend on the outbound message
      // list, which the SDK only exposes at the fetch layer.
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      fetch: wrapFetchWithCopilotHeaders(resolvedFetch ?? globalThis.fetch),
    }
    return new Anthropic(nativeArgs)
  }
  // A vendor's own Anthropic endpoint for an openai_compat profile (compatWires.ts).
  const wireModel = requestModelFor(activeProvider, model)
  const vendorWire =
    transport === 'openai_compat'
      ? resolveCompatWire(activeProvider?.baseUrl, wireModel)
      : undefined
  if (vendorWire?.wire === 'anthropic' && activeProvider) {
    const [{ createVendorAnthropicClient }, { withOAuthWebAuth }] = await Promise.all([
      import('src/providers/shims/vendorAnthropic/client.js'),
      import('src/providers/shims/openaiShim/oauthProviderAuth.js'),
    ])
    // A login on the vendor's host (a Z.ai session) sets its token and headers on
    // each request, so a keyless profile builds its client without one.
    const shimOptions = { defaultHeaders, maxRetries, timeout: getApiTimeoutMs() }
    return createVendorAnthropicClient({
      sdkOptions: { ...ARGS, fetch: withOAuthWebAuth(ARGS.fetch, activeProvider) },
      baseUrl: vendorWire.baseUrl,
      apiKey: activeProvider.apiKey ?? '',
      row: vendorWire.row,
      compatBaseUrl: activeProvider.baseUrl ?? '',
      model: wireModel,
      fallback: async () => {
        const { createOpenAIShimClient } = await import('src/providers/shims/openaiShim.js')
        return createOpenAIShimClient(shimOptions) as never
      },
    })
  }
  if (
    transport === 'openai_compat' ||
    transport === 'gemini' ||
    transport === 'mistral' ||
    transport === 'github_copilot' ||
    transport === 'codex_responses'
  ) {
    const { createOpenAIShimClient } = await import('src/providers/shims/openaiShim.js')
    return createOpenAIShimClient({
      defaultHeaders,
      maxRetries,
      timeout: getApiTimeoutMs(),
    }) as unknown as Anthropic
  }
  if (transport === 'bedrock') {
    // Use region override for small fast model if specified
    const awsRegion =
      model === getSmallFastModel() &&
      process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        ? process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        : (activeProvider?.extras?.awsRegion ?? getAWSRegion())
    // Every model on Bedrock but Claude speaks only Converse (bedrockConverse/models.ts).
    if (usesConverse(wireModel)) {
      const { createConverseClient } = await import('src/providers/shims/bedrockConverse/client.js')
      return createConverseClient({ region: awsRegion }) as unknown as Anthropic
    }
    const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')

    // ConstructorParameters<typeof AnthropicBedrock>[0] resolves to the LAST
    // overload (the deprecated "SecretOnly" one, requiring awsSecretKey and
    // forbidding awsAccessKey) — not the general shape this object is built
    // up as (aws creds populated incrementally below, or left unset to use
    // the default credential chain). Use the SDK's own ClientOptions, which
    // declares all three aws* fields as plain optional string|null.
    const bedrockArgs: BedrockClientOptions = {
      ...ARGS,
      defaultHeaders: { ...defaultHeaders, 'anthropic-version': BEDROCK_ANTHROPIC_VERSION },
      awsRegion,
      ...(isEnvTruthy(process.env.CLAUDIN_SKIP_BEDROCK_AUTH) && {
        skipAuth: true,
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }

    // Add API key authentication if available
    if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
      bedrockArgs.skipAuth = true
      // Add the Bearer token for Bedrock API key authentication
      bedrockArgs.defaultHeaders = {
        ...bedrockArgs.defaultHeaders,
        Authorization: `Bearer ${process.env.AWS_BEARER_TOKEN_BEDROCK}`,
      }
    } else if (!isEnvTruthy(process.env.CLAUDIN_SKIP_BEDROCK_AUTH)) {
      // Refresh auth and get credentials with cache clearing
      const cachedCredentials = await refreshAndGetAwsCredentials()
      if (cachedCredentials) {
        bedrockArgs.awsAccessKey = cachedCredentials.accessKeyId
        bedrockArgs.awsSecretKey = cachedCredentials.secretAccessKey
        bedrockArgs.awsSessionToken = cachedCredentials.sessionToken
      }
    }
    // we have always been lying about the return type - this doesn't support batching or models
    // bedrockArgs is always either "no creds" (default chain) or "both
    // creds" here — both valid overloads — but that invariant isn't
    // expressible as bedrockArgs's static type, so assert to the SDK's own
    // constructor parameter type.
    return new AnthropicBedrock(
      bedrockArgs as ConstructorParameters<typeof AnthropicBedrock>[0],
    ) as unknown as Anthropic
  }
  if (transport === 'foundry') {
    const { AnthropicFoundry } = await importRuntimeModule(
      '@anthropic-ai/foundry-sdk',
    )
    // Determine Azure AD token provider based on configuration.
    // The Foundry SDK still reads ANTHROPIC_FOUNDRY_API_KEY when present —
    // that env is Azure-provided (set by their tooling), not ours, so we
    // leave it alone. Profile-driven `azureResource` is consumed by the SDK
    // through ANTHROPIC_FOUNDRY_BASE_URL when the user wires it up; we pass
    // it through as-is.
    const foundryApiKey = activeProvider?.apiKey || process.env.ANTHROPIC_FOUNDRY_API_KEY
    let azureADTokenProvider: (() => Promise<string>) | undefined
    if (!foundryApiKey) {
      if (isEnvTruthy(process.env.CLAUDIN_SKIP_FOUNDRY_AUTH)) {
        // Mock token provider for testing/proxy scenarios (similar to Vertex mock GoogleAuth)
        azureADTokenProvider = () => Promise.resolve('')
      } else {
        // Use real Azure AD authentication with DefaultAzureCredential
        const {
          DefaultAzureCredential: AzureCredential,
          getBearerTokenProvider,
        } = await importRuntimeModule('@azure/identity')
        azureADTokenProvider = getBearerTokenProvider(
          new AzureCredential(),
          'https://cognitiveservices.azure.com/.default',
        )
      }
    }

    const foundryArgs = {
      ...ARGS,
      ...(azureADTokenProvider && { azureADTokenProvider }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicFoundry(foundryArgs) as unknown as Anthropic
  }
  if (transport === 'vertex') {
    // Refresh GCP credentials if gcpAuthRefresh is configured and credentials are expired
    // This is similar to how we handle AWS credential refresh for Bedrock
    if (!isEnvTruthy(process.env.CLAUDIN_SKIP_VERTEX_AUTH)) {
      await refreshGcpCredentialsIfNeeded()
    }

    const [{ AnthropicVertex }, { GoogleAuth }] = await Promise.all([
      importRuntimeModule('@anthropic-ai/vertex-sdk'),
      importRuntimeModule('google-auth-library'),
    ])
    // TODO: Cache either GoogleAuth instance or AuthClient to improve performance
    // Currently we create a new GoogleAuth instance for every getAnthropicClient() call
    // This could cause repeated authentication flows and metadata server checks
    // However, caching needs careful handling of:
    // - Credential refresh/expiration
    // - Environment variable changes (GOOGLE_APPLICATION_CREDENTIALS, project vars)
    // - Cross-request auth state management
    // See: https://github.com/googleapis/google-auth-library-nodejs/issues/390 for caching challenges

    // Prevent metadata server timeout by providing projectId as fallback
    // google-auth-library checks project ID in this order:
    // 1. Environment variables (GCLOUD_PROJECT, GOOGLE_CLOUD_PROJECT, etc.)
    // 2. Credential files (service account JSON, ADC file)
    // 3. gcloud config
    // 4. GCE metadata server (causes 12s timeout outside GCP)
    //
    // We only set projectId if user hasn't configured other discovery methods
    // to avoid interfering with their existing auth setup

    // Check project environment variables in same order as google-auth-library
    // See: https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/googleauth.ts
    const hasProjectEnvVar =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']

    // Check for credential file paths (service account or ADC)
    // Note: We're checking both standard and lowercase variants to be safe,
    // though we should verify what google-auth-library actually checks
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']

    const profileGcpProject = activeProvider?.extras?.gcpProject
    const googleAuth = isEnvTruthy(process.env.CLAUDIN_SKIP_VERTEX_AUTH)
      ? ({
          // Mock GoogleAuth for testing/proxy scenarios. `getClient` MUST
          // return a Promise, as the real one does — @anthropic-ai/vertex-sdk
          // 1.2.2 chains `.catch()` on it in its constructor, so a plain object
          // throws "this._authClientPromise.catch is not a function" before
          // any request. `getRequestHeaders` MUST return a `Headers` — the SDK
          // calls `.get()` on the result and feeds it to `buildHeaders()`, so a
          // plain object throws "googleAuthHeaders.get is not a function" on
          // every request.
          getClient: async () => ({
            getRequestHeaders: () => new Headers(),
          }),
        } as {
          getClient: () => Promise<{
            getRequestHeaders: () => Headers
          }>
        })
      : new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
          // Last-resort fallback to prevent the 12-second metadata server
          // timeout when:
          // - No project env vars are set AND
          // - No credential keyfile is specified AND
          // - ADC file exists but lacks project_id field
          //
          // Risk: If auth project != API target project, this could cause
          // billing/audit issues. Mitigation: users can set GOOGLE_CLOUD_PROJECT
          // to override (GCP-native env, intentionally still respected).
          ...(hasProjectEnvVar || hasKeyFile
            ? {}
            : profileGcpProject
              ? { projectId: profileGcpProject }
              : {}),
        })

    // Region resolution: getVertexRegionForModel honours model-specific
    // VERTEX_REGION_* envs and CLOUD_ML_REGION (both GCP-flavoured), falling
    // back to 'us-east5'. When none of those are set, prefer the profile's
    // configured region over the hard-coded default.
    const profileGcpRegion = activeProvider?.extras?.gcpRegion
    const helperRegion = getVertexRegionForModel(model)
    const region =
      !process.env.CLOUD_ML_REGION && helperRegion === 'us-east5' && profileGcpRegion
        ? profileGcpRegion
        : helperRegion
    const vertexArgs = {
      ...ARGS,
      defaultHeaders: { ...defaultHeaders, 'anthropic-version': VERTEX_ANTHROPIC_VERSION },
      region,
      googleAuth,
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicVertex(vertexArgs) as unknown as Anthropic
  }

  // Determine authentication method based on available tokens
  const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: isClaudeAISubscriber() ? null : apiKey || getAnthropicApiKey(),
    authToken: isClaudeAISubscriber()
      ? getClaudeAIOAuthTokens()?.accessToken
      : undefined,
    ...ARGS,
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  }

  return new AnthropicWithApiKeyHeader(clientConfig)
}

async function configureApiKeyHeaders(
  headers: Record<string, string>,
  isNonInteractiveSession: boolean,
): Promise<void> {
  const token =
    process.env.ANTHROPIC_AUTH_TOKEN ||
    (await getApiKeyFromApiKeyHelper(isNonInteractiveSession))
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
}

function getCustomHeaders(): Record<string, string> {
  // Sourced from `profile.extras.customHeaders` (replaces ANTHROPIC_CUSTOM_HEADERS):
  // per-profile so the user can configure headers for one provider without
  // bleeding into another (e.g. corp-proxy auth on Anthropic but not on Bedrock).
  const provider = tryGetActiveProvider()
  return { ...(provider?.extras?.customHeaders ?? {}) }
}

export const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

function buildFetch(
  fetchOverride: ClientOptions['fetch'],
  source: string | undefined,
): ClientOptions['fetch'] {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const inner = fetchOverride ?? globalThis.fetch
  // Only send to the first-party API — Bedrock/Vertex/Foundry don't log it
  // and unknown headers risk rejection by strict proxies (inc-4029 class).
  const injectClientRequestId =
    getAPIProvider() === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  return (input, init) => {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    // Generate a client-side request ID so timeouts (which return no server
    // request ID) can still be correlated with server logs by the API team.
    // Callers that want to track the ID themselves can pre-set the header.
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }
    try {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const url = input instanceof Request ? input.url : String(input)
      const id = headers.get(CLIENT_REQUEST_ID_HEADER)
      logForDebugging(
        `[API REQUEST] ${new URL(url).pathname}${id ? ` ${CLIENT_REQUEST_ID_HEADER}=${id}` : ''} source=${source ?? 'unknown'}`,
      )
    } catch {
      // never let logging crash the fetch
    }
    // Wrap with withH2Fallback so the Anthropic SDK fetch path also gets the
    // optimistic-h2 + sticky h1 fallback. fetchWithProxyRetry handles its own
    // wrap; the SDK does not go through that helper.
    const initWithDispatcher = init as
      | (RequestInit & { dispatcher?: unknown })
      | undefined
    return withH2Fallback(getAPIProvider(), () =>
      pickFetch(initWithDispatcher, inner)(input, { ...init, headers }),
    )
  }
}
