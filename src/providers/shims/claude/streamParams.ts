// The per-attempt request knobs paramsFromContext derives (betas, output config, thinking, context management, speed, diagnostics, temperature) — moved from streaming.ts.
import { feature } from "bun:bundle";
import type {
  BetaJSONOutputFormat,
  BetaMessageStreamParams,
  BetaOutputConfig,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs";
import { getAPIProvider } from "src/providers/model/providers.js";
import type { Tools } from "src/tools/Tool.js";
import {
  getBedrockExtraBodyParamsBetas,
  modelSupportsStructuredOutputs,
  shouldIncludeFirstPartyOnlyBetas,
} from "src/providers/transport/betas.js";
import {
  getThinkingBudgetForEffort,
  type EffortValue,
} from "src/providers/effort/effort.js";
import { isEnvTruthy } from "src/shared/envUtils.js";
import {
  clearableToolNamesFromPool,
  getAPIContextManagement,
} from "src/agent/cache/anthropic/apiMicrocompact.js";
import { getIsNonInteractiveSession } from "src/platform/bootstrap/state.js";
import {
  AFK_MODE_BETA_HEADER,
  CACHE_DIAGNOSIS_BETA_HEADER,
  CONTEXT_1M_BETA_HEADER,
  EXTENDED_CACHE_TTL_BETA_HEADER,
  FAST_MODE_BETA_HEADER,
  REDACT_THINKING_BETA_HEADER,
  STRUCTURED_OUTPUTS_BETA_HEADER,
  THINKING_BINDING_CONTROLS_BETA_HEADER,
  THINKING_DISPLAY_UPDATES_BETA_HEADER,
} from "src/shared/constants/betas.js";
import {
  isAdoptedBetaEnabled,
  isAdoptedBetaRejected,
  isRealFirstPartyEndpoint,
  withoutRejectedBetas,
} from "src/providers/transport/adoptedBetas.js";
import {
  modelDefaultsToOmittedThinking,
  selectThinkingDisplay,
} from "src/providers/shims/claude/thinkingDisplay.js";
import { getInitialSettings } from "src/platform/settings/settings.js";
import {
  isFastModeAvailable,
  isFastModeCooldown,
  isFastModeEnabled,
  isFastModeSupportedByModel,
} from "src/providers/fastMode.js";
import {
  isAdaptiveThinkingEnabled,
  modelRequiresAdaptiveThinking,
  modelSupportsAdaptiveThinking,
  modelSupportsThinking,
  type ThinkingConfig,
} from "src/agent/context/thinking.js";
import type { RetryContext } from "src/providers/transport/withRetry.js";
import { should1hCacheTTL } from "src/providers/shims/claude/cacheControl.js";
import {
  configureEffortParams,
  configureTaskBudgetParams,
  getExtraBodyParams,
  getMaxOutputTokensForModel,
  getPromptCachingEnabled,
} from "src/providers/shims/claude/paramBuilders.js";
import type { Options, TaskBudgetParam } from "src/providers/shims/claude/types.js";

type AttemptParamsDeps = {
  betas: string[];
  sonnet1mExpLatched: boolean;
  options: Options;
  toolSearchHeader: string | null;
  effort: EffortValue | undefined;
  thinkingConfig: ThinkingConfig;
  thinkingClearLatched: boolean;
  tools: Tools;
  fastModeHeaderLatched: boolean;
  afkHeaderLatched: boolean;
  isAgenticQuery: boolean;
  useBetas: boolean;
  previousMessageId: string | undefined;
};

export function buildAttemptParams(
  retryContext: RetryContext,
  deps: AttemptParamsDeps,
) {
  const {
    betas,
    sonnet1mExpLatched,
    options,
    toolSearchHeader,
    effort,
    thinkingConfig,
    thinkingClearLatched,
    tools,
    fastModeHeaderLatched,
    afkHeaderLatched,
    isAgenticQuery,
    useBetas,
    previousMessageId,
  } = deps;

  // Minus any adopted beta the API rejected earlier in this process
  // (adoptedBetas.ts) — `betas` was built before a retry could learn that.
  const betasParams = withoutRejectedBetas(betas);

  // Append 1M beta from the latched experiment state (computed once before
  // the closure to avoid mid-retry GB flips changing the cache key).
  if (!betasParams.includes(CONTEXT_1M_BETA_HEADER) && sonnet1mExpLatched) {
    betasParams.push(CONTEXT_1M_BETA_HEADER);
  }

  // When the request emits cache_control ttl:'1h' (large-prompt path, see
  // getCacheControl), the API only honors it with this beta header — without
  // it the TTL silently downgrades to 5m and the ~47K cached prefix gets
  // re-written on any pause >5m. The decision rides the session-stable
  // large-prompt latch, so the header stays put across retries/turns.
  // Bedrock carries its 1h opt-in via extraBodyParams, not the betas array.
  if (
    should1hCacheTTL(options.querySource) &&
    getAPIProvider() !== "bedrock" &&
    !betasParams.includes(EXTENDED_CACHE_TTL_BETA_HEADER)
  ) {
    betasParams.push(EXTENDED_CACHE_TTL_BETA_HEADER);
  }

  // For Bedrock, include both model-based betas and dynamically-added tool search header
  const bedrockBetas =
    getAPIProvider() === "bedrock"
      ? [
          ...getBedrockExtraBodyParamsBetas(retryContext.model),
          ...(toolSearchHeader ? [toolSearchHeader] : []),
        ]
      : [];
  const extraBodyParams = getExtraBodyParams(bedrockBetas);

  const outputConfig: BetaOutputConfig = {
    ...((extraBodyParams.output_config as BetaOutputConfig) ?? {}),
  };

  configureEffortParams(
    effort,
    outputConfig,
    extraBodyParams,
    betasParams,
    options.model,
  );

  configureTaskBudgetParams(
    options.taskBudget,
    outputConfig as BetaOutputConfig & { task_budget?: TaskBudgetParam },
    betasParams,
  );

  // Merge outputFormat into extraBodyParams.output_config alongside effort
  // Requires structured-outputs beta header per SDK (see parse() in messages.mjs)
  if (options.outputFormat && !("format" in outputConfig)) {
    outputConfig.format = options.outputFormat as BetaJSONOutputFormat;
    // Add beta header if not already present and provider supports it
    if (
      modelSupportsStructuredOutputs(options.model) &&
      !betasParams.includes(STRUCTURED_OUTPUTS_BETA_HEADER)
    ) {
      betasParams.push(STRUCTURED_OUTPUTS_BETA_HEADER);
    }
  }

  // Retry context gets preference because it tries to course correct if we exceed the context window limit
  const maxOutputTokens =
    retryContext?.maxTokensOverride ||
    options.maxOutputTokensOverride ||
    getMaxOutputTokensForModel(options.model);

  const hasThinking =
    thinkingConfig.type !== "disabled" &&
    !isEnvTruthy(process.env.CLAUDIN_DISABLE_THINKING);
  let thinking: BetaMessageStreamParams["thinking"] | undefined = undefined;

  // On the real endpoint the display is chosen explicitly (thinkingDisplay.ts
  // has the rules). Off it, the legacy redact-thinking path still resolves
  // to "omitted" — set explicitly so the thinking-token-count beta keeps its
  // precondition and the live counter moves during a redacted phase.
  const thinkingDisplay =
    selectThinkingDisplay({
      realFirstParty: isRealFirstPartyEndpoint(),
      defaultsToOmitted: modelDefaultsToOmittedThinking(options.model),
      interactive: !getIsNonInteractiveSession(),
      showThinkingSummaries:
        getInitialSettings().showThinkingSummaries === true,
      override: process.env.CLAUDIN_THINKING_DISPLAY,
      updatesAvailable: isAdoptedBetaEnabled("thinkingDisplayUpdates"),
    }) ??
    (betasParams.includes(REDACT_THINKING_BETA_HEADER) ? "omitted" : undefined);

  // IMPORTANT: Do not change the adaptive-vs-budget thinking selection below
  // without notifying the model launch DRI and research. This is a sensitive
  // setting that can greatly affect model quality and bashing.
  if (hasThinking && modelSupportsThinking(options.model)) {
    if (
      // Fable-class models reject budget-mode thinking (400) — adaptive is
      // the only accepted configuration, so it wins over the opt-out too.
      modelRequiresAdaptiveThinking(options.model) ||
      // Adaptive is the default for models that support it; opt out with
      // CLAUDIN_ENABLE_ADAPTIVE_THINKING=0 to use /effort budget mode.
      (isAdaptiveThinkingEnabled() &&
        modelSupportsAdaptiveThinking(options.model))
    ) {
      // For models that support adaptive thinking, always use adaptive
      // thinking without a budget.
      thinking = {
        type: "adaptive",
        // Preserved thinking (Opus 5.5): tell the API to DROP a thinking
        // block whose signature no longer matches the prefix instead of
        // failing the request. Claudin rewrites its own prefix by design —
        // applyStableStubs restubs already-sent tool_results above, and
        // stripOldThinkingBlocks removes thinking from the middle of the
        // history — so the default (400) would end a long session on an
        // error the user cannot act on. Only emitted when the paired beta
        // header is going out, since the field is unknown without it.
        ...(betasParams.includes(THINKING_BINDING_CONTROLS_BETA_HEADER)
          ? { block_binding: { prefix_mismatch_behavior: "drop_block" } }
          : {}),
        ...(thinkingDisplay ? { display: thinkingDisplay } : {}),
      } satisfies BetaMessageStreamParams["thinking"];
    } else {
      // Derive the thinking budget from /effort so the user has direct
      // control over first-token latency. Explicit budgetTokens (set via
      // settings or MAX_THINKING_TOKENS) still wins.
      let thinkingBudget = getThinkingBudgetForEffort(options.effortValue);
      if (
        thinkingConfig.type === "enabled" &&
        thinkingConfig.budgetTokens !== undefined
      ) {
        thinkingBudget = thinkingConfig.budgetTokens;
      }
      thinkingBudget = Math.min(maxOutputTokens - 1, thinkingBudget);
      thinking = {
        budget_tokens: thinkingBudget,
        type: "enabled",
        ...(thinkingDisplay ? { display: thinkingDisplay } : {}),
      } satisfies BetaMessageStreamParams["thinking"];
    }
  }
  // "updates" is a 400 without its beta; the two go out together or not at all.
  if (
    thinking &&
    thinkingDisplay === "updates" &&
    !betasParams.includes(THINKING_DISPLAY_UPDATES_BETA_HEADER)
  ) {
    betasParams.push(THINKING_DISPLAY_UPDATES_BETA_HEADER);
  }

  // Get API context management strategies if enabled
  const contextManagement = getAPIContextManagement({
    hasThinking,
    isRedactThinkingActive: betasParams.includes(REDACT_THINKING_BETA_HEADER),
    clearAllThinking: thinkingClearLatched,
    // `clear_tool_inputs` derived from the pool: tools opt in with
    // `clearableResult: true` (Tool.ts) instead of a hand-kept constant.
    clearableToolNames: clearableToolNamesFromPool(tools),
    // Claudin's own server-side edits stay behind the experimental switch;
    // the adopted beta alone sends only `keep: "all"`.
    serverEdits: shouldIncludeFirstPartyOnlyBetas(),
  });

  const enablePromptCaching =
    options.enablePromptCaching ??
    getPromptCachingEnabled(retryContext.model);

  // Fast mode: header is latched session-stable (cache-safe), but
  // `speed='fast'` stays dynamic so cooldown still suppresses the actual
  // fast-mode request without changing the cache key.
  let speed: BetaMessageStreamParams["speed"];
  const isFastModeForRetry =
    isFastModeEnabled() &&
    isFastModeAvailable() &&
    !isFastModeCooldown() &&
    isFastModeSupportedByModel(options.model) &&
    !!retryContext.fastMode;
  if (isFastModeForRetry) {
    speed = "fast";
  }
  if (fastModeHeaderLatched && !betasParams.includes(FAST_MODE_BETA_HEADER)) {
    betasParams.push(FAST_MODE_BETA_HEADER);
  }

  // AFK mode beta: latched once auto mode is first activated. Still gated
  // by isAgenticQuery per-call so classifiers/compaction don't get it.
  if (feature("TRANSCRIPT_CLASSIFIER")) {
    if (
      afkHeaderLatched &&
      // Pushed after withoutRejectedBetas, so it checks the latch itself.
      !isAdoptedBetaRejected("afkMode") &&
      (shouldIncludeFirstPartyOnlyBetas() || isAdoptedBetaEnabled("afkMode")) &&
      isAgenticQuery &&
      !betasParams.includes(AFK_MODE_BETA_HEADER)
    ) {
      betasParams.push(AFK_MODE_BETA_HEADER);
    }
  }

  // Cache diagnosis: name the previous response so the server can say why
  // this request missed the cache (read back from message_start and
  // message_delta). Agentic queries only, as Claude Code sends it — a side
  // query has no previous response of its own to name.
  const diagnostics =
    useBetas && isAgenticQuery && isAdoptedBetaEnabled("cacheDiagnosis")
      ? { previous_message_id: previousMessageId ?? null }
      : undefined;
  if (diagnostics && !betasParams.includes(CACHE_DIAGNOSIS_BETA_HEADER)) {
    betasParams.push(CACHE_DIAGNOSIS_BETA_HEADER);
  }

  // Only send temperature when thinking is disabled — the API requires
  // temperature: 1 when thinking is enabled, which is already the default.
  // Fable-class models reject the temperature param outright (400), even
  // with thinking off — never send it there.
  const temperature =
    !hasThinking && !modelRequiresAdaptiveThinking(options.model)
      ? (options.temperatureOverride ?? 1)
      : undefined;

  return {
    betasParams,
    extraBodyParams,
    outputConfig,
    maxOutputTokens,
    thinking,
    contextManagement,
    enablePromptCaching,
    diagnostics,
    speed,
    temperature,
  };
}
