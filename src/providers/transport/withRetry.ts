import { feature } from 'bun:bundle'
import type Anthropic from '@anthropic-ai/sdk'
import { type APIError, APIUserAbortError } from '@anthropic-ai/sdk'
import type { QuerySource } from 'src/agent/prompts/querySource.js'
import type { SystemAPIErrorMessage } from 'src/shared/types/message.js'
import { isAwsCredentialsProviderError } from 'src/providers/oauth/aws.js'
import { logForDebugging } from 'src/shared/debug.js'
import { logError } from 'src/shared/log.js'
import { createSystemAPIErrorMessage } from 'src/agent/messages/messages.js'
import { getAPIProviderForStatsig } from 'src/providers/model/providers.js'
import {
  clearApiKeyHelperCache,
  clearAwsCredentialsCache,
  clearGcpCredentialsCache,
  handleOAuth401Error,
  isClaudeAISubscriber,
  isEnterpriseSubscriber,
} from 'src/providers/auth/auth.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { parseWholeNumberEnvVar } from 'src/shared/envValidation.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { invalidateClientCache } from 'src/providers/transport/clientCache.js'
import { refreshGithubModelsTokenIfNeeded } from 'src/providers/oauth/githubModelsCredentials.js'
import { refreshCodexAccessTokenIfNeeded } from 'src/providers/oauth/codexCredentials.js'
import { forceRefreshOAuthWebTokenOn401 } from 'src/providers/shims/openaiShim/oauthProviderAuth.js'
import { isCodexReplayRejected } from 'src/providers/shims/codex/backend.js'
import {
  errorMessage,
  isSdkApiConnectionError,
  isSdkApiError,
} from 'src/shared/errors.js'
import {
  type CooldownReason,
  handleFastModeOverageRejection,
  handleFastModeRejectedByAPI,
  isFastModeCooldown,
  isFastModeEnabled,
  triggerFastModeCooldown,
} from 'src/providers/fastMode.js'
import { extractOpenAICategoryMarker } from 'src/providers/shims/openaiErrorClassification.js'
import { isNonCustomOpusModel } from 'src/providers/model/model.js'
import { sleep } from 'src/shared/sleep.js'
import type { ThinkingConfig } from 'src/agent/context/thinking.js'
import { REPEATED_529_ERROR_MESSAGE } from 'src/providers/transport/errors.js'
import {
  extractConnectionErrorDetails,
  hasOverloadedErrorType,
} from 'src/providers/transport/errorUtils.js'
import {
  ADOPTED_BETAS,
  adoptedBetaFromRejection,
  isAdoptedBetaRejected,
  markAdoptedBetaRejected,
} from 'src/providers/transport/adoptedBetas.js'
import {
  extractRateLimitInfo,
  getRateLimitResetDelayMs,
  getRetryAfterMs,
  isLongRateLimit,
  isQuotaExhaustedError,
  parseOpenAIDuration,
  parseRetryAfterValue,
} from 'src/providers/rateLimitInfo.js'
import {
  clearProviderRateLimitForModel,
  publishProviderRateLimit,
} from 'src/providers/rateLimitState.js'
import { getActiveProviderLabel } from 'src/providers/providerLabel.js'

// Reset/Retry-After parsing moved to the provider-agnostic reader table in
// rateLimitInfo.ts. Re-exported from here because this module has been their
// home since upstream and several tests import them by this path.
export {
  getRateLimitResetDelayMs,
  getRetryAfterMs,
  parseOpenAIDuration,
  parseRetryAfterValue,
}

const abortError = () => new APIUserAbortError()

const DEFAULT_MAX_RETRIES = 10
const FLOOR_OUTPUT_TOKENS = 3000
const MAX_529_RETRIES = 3
export const BASE_DELAY_MS = 500
// OpenAI-compat providers can return transient 404s (model loading, routing blip).
// Retry these a limited number of times before treating as permanent.
const MAX_OPENAI_COMPAT_404_RETRIES = 2

// Foreground query sources where the user IS blocking on the result — these
// retry on 529. Everything else (summaries, titles, suggestions, classifiers)
// bails immediately: during a capacity cascade each retry is 3-10× gateway
// amplification, and the user never sees those fail anyway. New sources
// default to no-retry — add here only if the user is waiting on the result.
const FOREGROUND_529_RETRY_SOURCES = new Set<QuerySource>([
  'repl_main_thread',
  'repl_main_thread:outputStyle:custom',
  'repl_main_thread:outputStyle:Explanatory',
  'repl_main_thread:outputStyle:Learning',
  'sdk',
  'agent:custom',
  'agent:default',
  'agent:builtin',
  'compact',
  'hook_agent',
  'hook_prompt',
  'side_question',
  // Security classifiers — must complete for auto-mode correctness.
  // yoloClassifier.ts uses 'auto_mode' (not 'yolo_classifier' — that's
  // type-only). bash_classifier is internal-only; feature-gate so the string
  // tree-shakes out of external builds (excluded-strings.txt).
  'auto_mode',
  ...(feature('BASH_CLASSIFIER') ? (['bash_classifier'] as const) : []),
])

function shouldRetry529(querySource: QuerySource | undefined): boolean {
  // undefined → retry (conservative for untagged call paths)
  return (
    querySource === undefined || FOREGROUND_529_RETRY_SOURCES.has(querySource)
  )
}

/**
 * Record the limit for the session so the REPL can render the countdown and
 * resume when it clears. The user-facing wording is built later, from the same
 * error, by getAssistantMessageFromError.
 */
function noteRateLimit(error: unknown, model: string, profileId: string | undefined): void {
  const info = extractRateLimitInfo(error)
  if (!info) return
  publishProviderRateLimit({
    ...info,
    providerLabel: getActiveProviderLabel(),
    profileId,
    model,
    observedAtMs: Date.now(),
  })
}

function isStaleConnectionError(error: unknown): boolean {
  if (!isSdkApiConnectionError(error)) {
    return false
  }
  const details = extractConnectionErrorDetails(error)
  return details?.code === 'ECONNRESET' || details?.code === 'EPIPE'
}

export interface RetryContext {
  maxTokensOverride?: number
  model: string
  thinkingConfig: ThinkingConfig
  fastMode?: boolean
  /**
   * Set when the API rejects a request because the latest assistant message's
   * thinking blocks were "modified" — this happens when the user changes the
   * thinking config (e.g. adaptive ↔ budget via /effort) mid-session. The
   * streaming layer reads this flag and strips all thinking blocks from history
   * before retrying. One-shot: once set, we don't try a second strip.
   */
  stripThinkingFromHistory?: boolean
}

export function isThinkingBlockMismatchError(error: unknown): boolean {
  if (!isSdkApiError(error) || error.status !== 400 || !error.message) {
    return false
  }
  // The Codex backend refusing a replayed reasoning item it can no longer
  // decrypt: the same recovery, since those items ride as thinking blocks.
  if (isCodexReplayRejected(error)) {
    return true
  }
  // Two shapes of the same recoverable problem — a prior assistant thinking
  // block is incompatible with the current request:
  //   1. "cannot be modified" — thinking config changed mid-session
  //      (adaptive ↔ budget via /effort).
  //   2. "Invalid `signature` in `thinking` block" — the history carries a
  //      thinking block signed by a DIFFERENT provider (e.g. switching from
  //      Moonshot/Kimi back to Anthropic); Anthropic can't validate a foreign
  //      signature. Both recover by stripping thinking from history and retrying.
  if (!error.message.includes('thinking')) {
    return false
  }
  return (
    error.message.includes('cannot be modified') ||
    error.message.includes('signature')
  )
}

interface RetryOptions {
  maxRetries?: number
  model: string
  fallbackModel?: string
  thinkingConfig: ThinkingConfig
  fastMode?: boolean
  signal?: AbortSignal
  querySource?: QuerySource
  /**
   * Pre-seed the consecutive 529 counter. Used when this retry loop is a
   * non-streaming fallback after a streaming 529 — the streaming 529 should
   * count toward MAX_529_RETRIES so total 529s-before-fallback is consistent
   * regardless of which request mode hit the overload.
   */
  initialConsecutive529Errors?: number
}

export class CannotRetryError extends Error {
  constructor(
    public readonly originalError: unknown,
    public readonly retryContext: RetryContext,
  ) {
    const message = errorMessage(originalError)
    super(message)
    this.name = 'RetryError'

    // Preserve the original stack trace if available
    if (originalError instanceof Error && originalError.stack) {
      this.stack = originalError.stack
    }
  }
}

/** What made the primary model give way: the warning the loop prints names it. */
export type FallbackReason =
  | 'overloaded'
  | 'server_error'
  | 'unreachable'
  | 'rate_limited'

export class FallbackTriggeredError extends Error {
  constructor(
    public readonly originalModel: string,
    public readonly fallbackModel: string,
    public readonly reason: FallbackReason,
  ) {
    super(`Model fallback triggered: ${originalModel} -> ${fallbackModel}`)
    this.name = 'FallbackTriggeredError'
  }
}

/**
 * Why a configured fallback model should take over from `error` where the
 * loop gives up on it — `exhausted` when the retries are spent, otherwise the
 * error was not worth retrying. Overload, server errors and an unreachable
 * endpoint qualify, and a rate limit that is long or outlasted every retry
 * (limits are per model). Auth, bad requests, billing exhaustion and aborts
 * never do: another model behind the same key would fail the same way.
 */
export function fallbackReasonFor(
  error: unknown,
  exhausted: boolean,
): FallbackReason | null {
  if (is529Error(error)) return 'overloaded'
  if (isSdkApiConnectionError(error)) return 'unreachable'
  if (!isSdkApiError(error)) return null
  if (error.status === 429) {
    return exhausted || isLongRateLimit(error) ? 'rate_limited' : null
  }
  return error.status !== undefined && error.status >= 500
    ? 'server_error'
    : null
}

/** The switch to the configured fallback for `error`, or null when there is none or it does not qualify. */
function fallbackSwitchFor(
  error: unknown,
  options: RetryOptions,
  exhausted: boolean,
): FallbackTriggeredError | null {
  const fallback = options.fallbackModel
  const reason = fallback ? fallbackReasonFor(error, exhausted) : null
  return fallback && reason
    ? new FallbackTriggeredError(options.model, fallback, reason)
    : null
}

// Thrown internally when a 401 force-refresh for an OAuth-web provider
// (xAI / Kimi Code) comes back failed — the stored refresh token is dead, so
// retrying would just resend the same invalid access token. Caught in the
// loop's catch block below and converted straight to a CannotRetryError,
// skipping shouldRetry()'s blanket "401 is always retryable" path.
class OAuthWebSessionExpiredError extends Error {
  constructor(public readonly providerBaseUrl: string | undefined) {
    super(
      'OAuth session expired and the automatic token refresh failed. Run /provider to reauthenticate.',
    )
    this.name = 'OAuthWebSessionExpiredError'
  }
}

export async function* withRetry<T>(
  getClient: () => Promise<Anthropic>,
  operation: (
    client: Anthropic,
    attempt: number,
    context: RetryContext,
  ) => Promise<T>,
  options: RetryOptions,
): AsyncGenerator<SystemAPIErrorMessage, T> {
  const maxRetries = getMaxRetries(options)
  // Resolve provider/transport once — they don't change during a retry loop.
  const transport = tryGetActiveProvider()?.transport
  const retryContext: RetryContext = {
    model: options.model,
    thinkingConfig: options.thinkingConfig,
    ...(isFastModeEnabled() && { fastMode: options.fastMode }),
  }
  let client: Anthropic | null = null
  // The claude.ai token `client` signs its requests with, null when it signs
  // with anything else. Kept from the client, which a loop can hold for hours:
  // the stored login may be a newer one by the time the API refuses this.
  let loginToken: string | null = null
  // Whose credentials the last request went out with: a 401 is that account's to
  // refresh, also when the user switched to another one while it was in flight.
  let requestProvider = tryGetActiveProvider()
  let consecutive529Errors = options.initialConsecutive529Errors ?? 0
  let lastError: unknown
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    if (options.signal?.aborted) {
      throw new APIUserAbortError()
    }

    // Capture whether fast mode is active before this attempt
    // (fallback may change the state mid-loop)
    const wasFastModeActive = isFastModeEnabled()
      ? retryContext.fastMode && !isFastModeCooldown()
      : false

    try {

      // Get a fresh client instance on first attempt or after authentication errors
      // - 401 for first-party API authentication failures
      // - 403 "OAuth token has been revoked" (another process refreshed the token)
      // - Bedrock-specific auth errors (403 or CredentialsProviderError)
      // - Vertex-specific auth errors (credential refresh failures, 401)
      // - ECONNRESET/EPIPE: stale keep-alive socket; reconnect
      const isStaleConnection = isStaleConnectionError(lastError)

      if (
        client === null ||
        (isSdkApiError(lastError) && lastError.status === 401) ||
        isOAuthTokenRevokedError(lastError) ||
        isBedrockAuthError(lastError, transport) ||
        isVertexAuthError(lastError, transport) ||
        isStaleConnection
      ) {
        // On 401 "token expired" or 403 "token revoked", force a token refresh.
        // A claude.ai login has been through it by now: see the catch below.
        if (
          (isSdkApiError(lastError) && lastError.status === 401) ||
          isOAuthTokenRevokedError(lastError)
        ) {
          // For GitHub Copilot, refresh the short-lived Copilot token using the
          // stored OAuth token so the next getClient() picks up the fresh token.
          if (requestProvider?.transport === 'github_copilot') {
            await refreshGithubModelsTokenIfNeeded(requestProvider)
          }
          // For Codex OAuth, force-refresh on 401 even if the JWT clock says the
          // token is still valid — server-side revocation won't match the clock.
          if (requestProvider?.transport === 'codex_responses') {
            await refreshCodexAccessTokenIfNeeded({ force: true, profile: requestProvider }).catch(e => {
              logForDebugging(
                `[codex] force-refresh on 401 failed: ${e instanceof Error ? e.message : String(e)}`,
                { level: 'warn' },
              )
            })
          }
          // xAI / Grok and Kimi Code OAuth both use the openai_compat transport;
          // dispatch by the profile's baseUrl via the OAuth-web registry.
          if (requestProvider?.transport === 'openai_compat') {
            const refreshResult =
              await forceRefreshOAuthWebTokenOn401(requestProvider)
            if (refreshResult === 'failed') {
              throw new OAuthWebSessionExpiredError(requestProvider?.baseUrl)
            }
          }
        }
        // Invalidate the client cache before getClient() so it creates a fresh
        // client with the refreshed credentials, not a stale cached one.
        invalidateClientCache()
        client = await getClient()
        loginToken = isClaudeAISubscriber() ? client.authToken : null
      }

      requestProvider = tryGetActiveProvider()
      const result = await operation(client, attempt, retryContext)
      // A limit can lift before the reset the provider reported. Drop the
      // recorded one on the first request of that model that gets through, so
      // the countdown and the pending resume don't outlive it.
      clearProviderRateLimitForModel(options.model, requestProvider?.profileId)
      return result
    } catch (error) {
      lastError = error
      logForDebugging(
        `API error (attempt ${attempt}/${maxRetries + 1}): ${isSdkApiError(error) ? `${error.status} ${error.message}` : errorMessage(error)}`,
        { level: 'error' },
      )
        if (error instanceof OAuthWebSessionExpiredError) {
          throw new CannotRetryError(error, retryContext)
        }
        if (isSdkApiError(error) && error.status === 429) {
          noteRateLimit(error, options.model, requestProvider?.profileId)
          // Billing exhaustion has no reset to wait for, so it never reaches
          // the retry logic below. The original error is what propagates —
          // wrapping it in a bare Error would drop the 429 that
          // getAssistantMessageFromError keys on, and the message would come
          // back as an unrouted "API Error: …" instead.
          if (isQuotaExhaustedError(error)) {
            throw new CannotRetryError(error, retryContext)
          }
        }
      // Fast mode fallback: on 429/529, either wait and retry (short delays)
      // or fall back to standard speed (long delays) to avoid cache thrashing.
      if (
        wasFastModeActive &&
        isSdkApiError(error) &&
        (error.status === 429 || is529Error(error))
      ) {
        // If the 429 is specifically because extra usage (overage) is not
        // available, permanently disable fast mode with a specific message.
        const overageReason = error.headers?.get(
          'anthropic-ratelimit-unified-overage-disabled-reason',
        )
        if (overageReason !== null && overageReason !== undefined) {
          handleFastModeOverageRejection(overageReason)
          retryContext.fastMode = false
          continue
        }

        const retryAfterMs = getRetryAfterMs(error)
        if (retryAfterMs !== null && retryAfterMs < SHORT_RETRY_THRESHOLD_MS) {
          // Short retry-after: wait and retry with fast mode still active
          // to preserve prompt cache (same model name on retry).
          await sleep(retryAfterMs, options.signal, { abortError })
          continue
        }
        // Long or unknown retry-after: enter cooldown (switches to standard
        // speed model), with a minimum floor to avoid flip-flopping.
        const cooldownMs = Math.max(
          retryAfterMs ?? DEFAULT_FAST_MODE_FALLBACK_HOLD_MS,
          MIN_COOLDOWN_MS,
        )
        const cooldownReason: CooldownReason = is529Error(error)
          ? 'overloaded'
          : 'rate_limit'
        triggerFastModeCooldown(Date.now() + cooldownMs, cooldownReason)
        if (isFastModeEnabled()) {
          retryContext.fastMode = false
        }
        continue
      }

      // Fast mode fallback: if the API rejects the fast mode parameter
      // (e.g., org doesn't have fast mode enabled), permanently disable fast
      // mode and retry at standard speed.
      if (wasFastModeActive && isFastModeNotEnabledError(error)) {
        handleFastModeRejectedByAPI()
        retryContext.fastMode = false
        continue
      }

      // Non-foreground sources bail immediately on 529 — no retry amplification
      // during capacity cascades. User never sees these fail.
      if (is529Error(error) && !shouldRetry529(options.querySource)) {
        throw new CannotRetryError(error, retryContext)
      }

      // Track consecutive 529 errors
      if (
        is529Error(error) &&
        // A configured fallback counts the streak for any model. Without one,
        // only when FALLBACK_FOR_ALL_PRIMARY_MODELS is set or the primary model
        // is a non-custom Opus model (the REPEATED_529 stop below).
        // TODO: Revisit if the isNonCustomOpusModel check should still exist, or if isNonCustomOpusModel is a stale artifact of when Claude Code was hardcoded on Opus.
        (options.fallbackModel ||
          process.env.FALLBACK_FOR_ALL_PRIMARY_MODELS ||
          (!isClaudeAISubscriber() && isNonCustomOpusModel(options.model)))
      ) {
        consecutive529Errors++
        if (consecutive529Errors >= MAX_529_RETRIES) {
          // Check if fallback model is specified
          if (options.fallbackModel) {

            // Throw special error to indicate fallback was triggered
            throw new FallbackTriggeredError(
              options.model,
              options.fallbackModel,
              'overloaded',
            )
          }

          if (!process.env.IS_SANDBOX) {
            throw new CannotRetryError(
              new Error(REPEATED_529_ERROR_MESSAGE),
              retryContext,
            )
          }
        }
      }

      // Only retry if the error indicates we should
      if (attempt > maxRetries) {
        const fallback = fallbackSwitchFor(error, options, true)
        if (fallback) throw fallback
        throw new CannotRetryError(error, retryContext)
      }

      // The API sends `x-should-retry: false` with a refused login, which holds
      // for the token it refused and not for the next one. So renew it before
      // that header is read: a loop that outlives its token (a laptop asleep
      // between two attempts) ended in "Please run /login" with a good login.
      if (
        loginToken &&
        isSdkApiError(error) &&
        (error.status === 401 || isOAuthTokenRevokedError(error)) &&
        (await handleOAuth401Error(loginToken, requestProvider?.profileId))
      ) {
        // A refused token gets the next attempt a client of its own, above.
        logForDebugging('[API:auth] the token was refused, trying again with the renewed one')
        continue
      }

      // AWS/GCP errors aren't always APIError, but can be retried
      const handledCloudAuthError =
        handleAwsCredentialError(error) || handleGcpCredentialError(error)
      if (
        !handledCloudAuthError &&
        (!isSdkApiError(error) || !shouldRetry(error, attempt))
      ) {
        const fallback = fallbackSwitchFor(error, options, false)
        if (fallback) throw fallback
        throw new CannotRetryError(error, retryContext)
      }

      // Handle thinking-block mismatch (400) by stripping thinking from history
      // and retrying once. Happens when thinking config changes mid-session
      // (adaptive ↔ budget via /effort) — the prior assistant message's
      // thinking blocks become incompatible with the new request shape.
      //
      // An adopted beta the API turned down (adoptedBetas.ts) goes first: it
      // is dropped for the rest of the process and the request is sent again
      // without it — the streaming layer filters the rejected header and the
      // field it pairs with.
      const rejectedBeta = isSdkApiError(error)
        ? adoptedBetaFromRejection(error.status, error.message)
        : null
      if (rejectedBeta && !isAdoptedBetaRejected(rejectedBeta)) {
        logForDebugging(
          `[betas] ${ADOPTED_BETAS[rejectedBeta].header} rejected, retrying without it: ${errorMessage(error).slice(0, 300)}`,
          { level: 'warn' },
        )
        markAdoptedBetaRejected(rejectedBeta)
        continue
      }
      if (
        isThinkingBlockMismatchError(error) &&
        !retryContext.stripThinkingFromHistory
      ) {
        retryContext.stripThinkingFromHistory = true
        continue
      }

      // Handle max tokens context overflow errors by adjusting max_tokens for the next attempt
      // NOTE: With extended-context-window beta, this 400 error should not occur.
      // The API now returns 'model_context_window_exceeded' stop_reason instead.
      // Keeping for backward compatibility.
      if (isSdkApiError(error)) {
        const overflowData = parseMaxTokensContextOverflowError(error)
        if (overflowData) {
          const { inputTokens, contextLimit } = overflowData

          const safetyBuffer = 1000
          const availableContext = Math.max(
            0,
            contextLimit - inputTokens - safetyBuffer,
          )
          if (availableContext < FLOOR_OUTPUT_TOKENS) {
            logError(
              new Error(
                `availableContext ${availableContext} is less than FLOOR_OUTPUT_TOKENS ${FLOOR_OUTPUT_TOKENS}`,
              ),
            )
            throw error
          }
          // Ensure we have enough tokens for thinking + at least 1 output token
          const minRequired =
            (retryContext.thinkingConfig.type === 'enabled'
              ? retryContext.thinkingConfig.budgetTokens
              : 0) + 1
          const adjustedMaxTokens = Math.max(
            FLOOR_OUTPUT_TOKENS,
            availableContext,
            minRequired,
          )
          retryContext.maxTokensOverride = adjustedMaxTokens


          continue
        }
      }

      // For other errors, proceed with normal retry logic
      // Get retry-after hint (ms) if available
      const retryAfterMs = getRetryAfterMs(error)
      const delayMs = getRetryDelay(attempt, retryAfterMs)

      if (isSdkApiError(error)) {
        yield createSystemAPIErrorMessage(error, delayMs, attempt, maxRetries)
      }
      await sleep(delayMs, options.signal, { abortError })
    }
  }

  throw new CannotRetryError(lastError, retryContext)
}

export function getRetryDelay(
  attempt: number,
  retryAfterMs?: number | null,
  maxDelayMs = 32000,
): number {
  if (retryAfterMs != null && retryAfterMs >= 0) {
    return retryAfterMs
  }

  const baseDelay = Math.min(
    BASE_DELAY_MS * Math.pow(2, attempt - 1),
    maxDelayMs,
  )
  const jitter = Math.random() * 0.25 * baseDelay
  return baseDelay + jitter
}

export function parseMaxTokensContextOverflowError(error: APIError):
  | {
      inputTokens: number
      maxTokens: number
      contextLimit: number
    }
  | undefined {
  if (error.status !== 400 || !error.message) {
    return undefined
  }

  if (
    !error.message.includes(
      'input length and `max_tokens` exceed context limit',
    )
  ) {
    return undefined
  }

  // Example format: "input length and `max_tokens` exceed context limit: 188059 + 20000 > 200000"
  const regex =
    /input length and `max_tokens` exceed context limit: (\d+) \+ (\d+) > (\d+)/
  const match = error.message.match(regex)

  if (!match || match.length !== 4) {
    return undefined
  }

  if (!match[1] || !match[2] || !match[3]) {
    logError(
      new Error(
        'Unable to parse max_tokens from max_tokens exceed context limit error message',
      ),
    )
    return undefined
  }
  const inputTokens = parseInt(match[1], 10)
  const maxTokens = parseInt(match[2], 10)
  const contextLimit = parseInt(match[3], 10)

  if (isNaN(inputTokens) || isNaN(maxTokens) || isNaN(contextLimit)) {
    return undefined
  }

  return { inputTokens, maxTokens, contextLimit }
}

// TODO: Replace with a response header check once the API adds a dedicated
// header for fast-mode rejection (e.g., x-fast-mode-rejected). String-matching
// the error message is fragile and will break if the API wording changes.
function isFastModeNotEnabledError(error: unknown): boolean {
  if (!isSdkApiError(error)) {
    return false
  }
  return (
    error.status === 400 &&
    (error.message?.includes('Fast mode is not enabled') ?? false)
  )
}

export function is529Error(error: unknown): boolean {
  if (!isSdkApiError(error)) {
    return false
  }

  // Check for 529 status code or overloaded error in message
  return (
    error.status === 529 ||
    // See below: the SDK sometimes fails to properly pass the 529 status code during streaming
    hasOverloadedErrorType(error)
  )
}

function isOAuthTokenRevokedError(error: unknown): boolean {
  return (
    isSdkApiError(error) &&
    error.status === 403 &&
    (error.message?.includes('OAuth token has been revoked') ?? false)
  )
}

function isBedrockAuthError(error: unknown, transport?: string): boolean {
  if ((transport ?? tryGetActiveProvider()?.transport) === 'bedrock') {
    // AWS libs reject without an API call if .aws holds a past Expiration value
    // otherwise, API calls that receive expired tokens give generic 403
    // "The security token included in the request is invalid"
    if (
      isAwsCredentialsProviderError(error) ||
      (isSdkApiError(error) && error.status === 403)
    ) {
      return true
    }
  }
  return false
}

/**
 * Clear AWS auth caches if appropriate.
 * @returns true if action was taken.
 */
function handleAwsCredentialError(error: unknown): boolean {
  if (isBedrockAuthError(error)) {
    clearAwsCredentialsCache()
    return true
  }
  return false
}

// google-auth-library throws plain Error (no typed name like AWS's
// CredentialsProviderError). Match common SDK-level credential-failure messages.
function isGoogleAuthLibraryCredentialError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message
  return (
    msg.includes('Could not load the default credentials') ||
    msg.includes('Could not refresh access token') ||
    msg.includes('invalid_grant')
  )
}

function isVertexAuthError(error: unknown, transport?: string): boolean {
  if ((transport ?? tryGetActiveProvider()?.transport) === 'vertex') {
    // SDK-level: google-auth-library fails in prepareOptions() before the HTTP call
    if (isGoogleAuthLibraryCredentialError(error)) {
      return true
    }
    // Server-side: Vertex returns 401 for expired/invalid tokens
    if (isSdkApiError(error) && error.status === 401) {
      return true
    }
  }
  return false
}

/**
 * Clear GCP auth caches if appropriate.
 * @returns true if action was taken.
 */
function handleGcpCredentialError(error: unknown): boolean {
  if (isVertexAuthError(error)) {
    clearGcpCredentialsCache()
    return true
  }
  return false
}

/**
 * The two account questions `shouldRetry` asks. Injected so the policy can be
 * exercised without reaching for the ambient credentials — and without
 * mock.module on auth.js, which leaks across the whole test run.
 */
export type RetryAccountDeps = {
  isSubscriber: () => boolean
  isEnterprise: () => boolean
}

const DEFAULT_RETRY_ACCOUNT_DEPS: RetryAccountDeps = {
  isSubscriber: isClaudeAISubscriber,
  isEnterprise: isEnterpriseSubscriber,
}

export function shouldRetry(
  error: APIError,
  attempt = 1,
  account: RetryAccountDeps = DEFAULT_RETRY_ACCOUNT_DEPS,
): boolean {
  // A rate limit whose reset is minutes or hours out is not worth retrying —
  // ten attempts of exponential backoff top out around a minute of waiting and
  // then fail anyway. This sits above the x-should-retry handling below on
  // purpose: that header says "true" for a Max/Pro window limit that clears in
  // several hours, which is exactly the case worth refusing. The turn ends with
  // the reset time instead, and the REPL resumes once the clock runs down.
  if (isLongRateLimit(error)) {
    return false
  }

  // CCR mode: auth is via infrastructure-provided JWTs, so a 401/403 is a
  // transient blip (auth service flap, network hiccup) rather than bad
  // credentials. Bypass x-should-retry:false — the server assumes we'd retry
  // the same bad key, but our key is fine.
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
    (error.status === 401 || error.status === 403)
  ) {
    return true
  }

  // Check for overloaded errors first by the body's error type
  // The SDK sometimes fails to properly pass the 529 status code during streaming,
  // so we need to check the type directly
  if (hasOverloadedErrorType(error)) {
    return true
  }

  // Check for max tokens context overflow errors that we can handle
  if (parseMaxTokensContextOverflowError(error)) {
    return true
  }

  // Thinking-block mismatch: we recover by stripping thinking from history.
  if (isThinkingBlockMismatchError(error)) {
    return true
  }

  // An adopted beta the API rejected: recovered by dropping it, once.
  const rejectedBeta = adoptedBetaFromRejection(error.status, error.message)
  if (rejectedBeta && !isAdoptedBetaRejected(rejectedBeta)) {
    return true
  }

  // Note this is not a standard header.
  const shouldRetryHeader = error.headers?.get('x-should-retry')

  // If the server explicitly says whether or not to retry, obey.
  // For Max and Pro users, should-retry is true, but in several hours, so we shouldn't.
  // Enterprise users can retry because they typically use PAYG instead of rate limits.
  if (
    shouldRetryHeader === 'true' &&
    (!account.isSubscriber() || account.isEnterprise())
  ) {
    return true
  }

  if (shouldRetryHeader === 'false') {
    return false
  }

  if (isSdkApiConnectionError(error)) {
    return true
  }

  if (!error.status) return false

  // Retry on request timeouts.
  if (error.status === 408) return true

  // Retry on lock timeouts.
  if (error.status === 409) return true

  // Retry on rate limits, but not for ClaudeAI Subscription users
  // Enterprise users can retry because they typically use PAYG instead of rate limits
  // A 403 the OpenAI-compatible shim marked rate_limited (a Retry-After or a
  // rate-limit code in the body, never prose) is a rate limit too.
  if (
    error.status === 429 ||
    (error.status === 403 &&
      extractOpenAICategoryMarker(error.message ?? '') === 'rate_limited')
  ) {
    if (isQuotaExhaustedError(error)) return false
    return !account.isSubscriber() || account.isEnterprise()
  }

  // Clear API key cache on 401 and allow retry.
  // OAuth token handling is done in the main retry loop via handleOAuth401Error.
  if (error.status === 401) {
    clearApiKeyHelperCache()
    return true
  }

  // Retry on 403 "token revoked" (same refresh logic as 401, see above)
  if (isOAuthTokenRevokedError(error)) {
    return true
  }

  // Retry internal errors.
  if (error.status && error.status >= 500) return true

  // OpenAI-compat providers sometimes return transient 404s (model loading,
  // routing blip). Detect via the [openai_category=...] marker embedded by
  // openaiShim.ts and retry a limited number of times before surfacing the error.
  // Exclude model_not_found: the model genuinely doesn't exist, retrying won't help.
  if (error.status === 404) {
    const category = extractOpenAICategoryMarker(error.message ?? '')
    if (category && category !== 'model_not_found' && attempt <= MAX_OPENAI_COMPAT_404_RETRIES) {
      return true
    }
  }

  return false
}

export function getDefaultMaxRetries(): number {
  return parseWholeNumberEnvVar('CLAUDIN_MAX_RETRIES', process.env.CLAUDIN_MAX_RETRIES, DEFAULT_MAX_RETRIES)
}
function getMaxRetries(options: RetryOptions): number {
  return options.maxRetries ?? getDefaultMaxRetries()
}

const DEFAULT_FAST_MODE_FALLBACK_HOLD_MS = 30 * 60 * 1000 // 30 minutes
const SHORT_RETRY_THRESHOLD_MS = 20 * 1000 // 20 seconds
const MIN_COOLDOWN_MS = 10 * 60 * 1000 // 10 minutes
