/**
 * openaiContextWindows.ts
 * Context window sizes for OpenAI-compatible models used via the shim.
 * Fixes: auto-compact and warnings using wrong 200k default for OpenAI models.
 *
 * Without per-model context windows, getContextWindowForModel() falls through
 * to MODEL_CONTEXT_WINDOW_DEFAULT (200k). This causes the warning and blocking
 * thresholds to be set at 200k even for models like gpt-4o (128k) or llama3 (8k),
 * meaning users get no warning before hitting a hard API error.
 *
 * Prices in tokens as of April 2026 — update as needed.
 */
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import {
  CODEX_CONTEXT_WINDOWS,
  CODEX_MAX_OUTPUT_TOKENS,
  getCodexAccountLimits,
} from 'src/providers/model/codexModelCatalog.js'
import { activeSessionOnCodexBackend } from 'src/providers/shims/codex/backend.js'
import { geminiFamilyLimits } from 'src/providers/shims/gemini/endpoints.js'

// Exported for copilotModels.consistency.test.ts. Production code should
// prefer getOpenAIContextWindow() / getOpenAIMaxOutputTokens() — those handle
// provider-qualified keys and prefix matching.
export const OPENAI_CONTEXT_WINDOWS: Record<string, number> = {
  // GitHub Copilot — sourced from GET https://api.githubcopilot.com/models.
  // Namespaced so they don't collide with bare model names from other providers.
  // Keep in sync with `copilotModels.ts` — covered by copilotModels.consistency.test.ts.
  'github:copilot':                           128_000,
  // Claude
  'github:copilot:claude-haiku-4.5':          144_000,
  'github:copilot:claude-sonnet-4.6':         200_000,
  'github:copilot:claude-opus-4.7':           200_000,
  // GPT
  'github:copilot:gpt-4.1':                   128_000,
  'github:copilot:gpt-4o':                    128_000,
  'github:copilot:gpt-5-mini':                264_000,
  'github:copilot:gpt-5.2-codex':             400_000,
  'github:copilot:gpt-5.4':                   400_000,
  'github:copilot:gpt-5.5':                   400_000,
  // Gemini
  'github:copilot:gemini-3.1-pro-preview':    200_000,
  // Grok
  'github:copilot:grok-code-fast-1':          256_000,

  // LiteLLM format — when Claudin talks to a LiteLLM proxy, Copilot models
  // keep their "<provider>/<model>" naming convention (standard LiteLLM routing)
  // instead of the "github:copilot:<model>" namespaced form used by /provider.
  // Mirrors the namespaced entries above; values are sourced from
  // copilotModels.ts to stay consistent with the /provider GitHub Copilot path.
  'github_copilot/claude-haiku-4.5':          144_000,
  'github_copilot/claude-sonnet-4.6':         200_000,
  'github_copilot/claude-opus-4.7':           200_000,
  'github_copilot/gpt-4.1':                   128_000,
  'github_copilot/gpt-4o':                    128_000,
  'github_copilot/gpt-5-mini':                264_000,
  'github_copilot/gpt-5.2-codex':             400_000,
  'github_copilot/gpt-5.4':                   400_000,
  'github_copilot/gpt-5.5':                   400_000,
  'github_copilot/gemini-3.1-pro-preview':    200_000,
  'github_copilot/grok-code-fast-1':          256_000,

  // NOTE: bare Claude model names (e.g. 'claude-sonnet-4') are intentionally
  // omitted. Different OpenAI-compatible providers may impose different context
  // limits for the same model name, so we cannot safely hardcode values here.

  // OpenAI — Codex model context windows are derived from the shared catalog
  // (codexModelCatalog.ts) so the picker and these budgets never drift.
  ...CODEX_CONTEXT_WINDOWS,
  'gpt-5.5-nano':            400_000,
  'gpt-5.4-nano':            400_000,
  'gpt-4o':                   128_000,
  'gpt-4o-mini':              128_000,
  'gpt-4.1':                  1_047_576,
  'gpt-4.1-mini':             1_047_576,
  'gpt-4.1-nano':             1_047_576,
  'gpt-4-turbo':              128_000,
  'gpt-4':                     8_192,
  'o1':                       200_000,
  'o1-mini':                  128_000,
  'o1-preview':               128_000,
  'o1-pro':                   200_000,
  'o3':                       200_000,
  'o3-mini':                  200_000,
  'o4-mini':                  200_000,

  // DeepSeek V4 coding-agent models. DeepSeek's official coding-agent guide
  // publishes V4 Pro at 1,048,576 context / 262,144 output; Flash is treated
  // as the same family for local budgeting until a dedicated public model card
  // lands.
  'deepseek-v4-flash':      1_048_576,
  'deepseek-v4-pro':        1_048_576,
  // Legacy DeepSeek API aliases documented in the public pricing/model pages.
  'deepseek-chat':            128_000,
  'deepseek-reasoner':        128_000,

  // Groq (fast inference)
  'llama-3.3-70b-versatile':  128_000,
  'llama-3.1-8b-instant':     128_000,
  'mixtral-8x7b-32768':        32_768,

  // Mistral
  'mistral-large-latest':     256_000,
  'mistral-small-latest':     256_000,
  'devstral-latest':          256_000,
  'ministral-3b-latest':      256_000,

  // NVIDIA NIM - popular models
  'nvidia/llama-3.1-nemotron-70b-instruct': 128_000,
  'nvidia/llama-3.1-nemotron-ultra-253b-v1': 128_000,
  'nvidia/nemotron-mini-4b-instruct': 32_768,
  'meta/llama-3.1-405b-instruct': 128_000,
  'meta/llama-3.1-70b-instruct': 128_000,
  'meta/llama-3.1-8b-instruct': 128_000,
  'meta/llama-3.2-90b-instruct': 128_000,
  'meta/llama-3.2-1b-instruct': 128_000,
  'meta/llama-3.2-3b-instruct': 128_000,
  'meta/llama-3.3-70b-instruct': 128_000,
  // Google Gemma via NVIDIA NIM
  'google/gemma-2-27b-it': 8_192,
  'google/gemma-2-9b-it': 8_192,
  'google/gemma-3-27b-it': 131_072,
  'google/gemma-3-12b-it': 131_072,
  'google/gemma-3-4b-it': 131_072,
  // DeepSeek via NVIDIA NIM
  'deepseek-ai/deepseek-r1': 128_000,
  'deepseek-ai/deepseek-v3': 128_000,
  'deepseek-ai/deepseek-v3.2': 128_000,
  // Qwen via NVIDIA NIM
  'qwen/qwen3-32b': 128_000,
  'qwen/qwen3-8b': 128_000,
  'qwen/qwen2.5-7b-instruct': 32_768,
  // Mistral via NVIDIA NIM
  'mistralai/mistral-large-3-675b-instruct-2512': 256_000,
  'mistralai/mistral-large-2-instruct': 256_000,
  'mistralai/mistral-small-3.1-24b-instruct-2503': 32_768,
  'mistralai/mixtral-8x7b-instruct-v0.1': 32_768,
  // Microsoft Phi via NVIDIA NIM
  'microsoft/phi-4-mini-instruct': 16_384,
  'microsoft/phi-3.5-mini-instruct': 16_384,
  'microsoft/phi-3-mini-128k-instruct': 128_000,
  // IBM Granite via NVIDIA NIM
  'ibm/granite-3.3-8b-instruct': 8_192,
  'ibm/granite-8b-code-instruct': 8_192,
  // GLM models via NVIDIA NIM
  'z-ai/glm5': 200_000,
  'z-ai/glm4.7': 128_000,
  // Kimi models via NVIDIA NIM
  'moonshotai/kimi-k2.5': 200_000,
  'moonshotai/kimi-k2-instruct': 128_000,
  // DBRX via NVIDIA NIM
  'databricks/dbrx-instruct': 131_072,
  // Jamba via NVIDIA NIM
  'ai21labs/jamba-1.5-large-instruct': 256_000,
  'ai21labs/jamba-1.5-mini-instruct': 256_000,
  // Yi via NVIDIA NIM
  '01-ai/yi-large': 32_768,

  // MiniMax (all M2.x variants share 204,800 context, 131,072 max output)
  'MiniMax-M2.7':             204_800,
  'MiniMax-M2.7-highspeed':   204_800,
  'MiniMax-M2.5':             204_800,
  'MiniMax-M2.5-highspeed':   204_800,
  'MiniMax-M2.1':             204_800,
  'MiniMax-M2.1-highspeed':   204_800,
  'minimax-m2.7':             204_800,
  'minimax-m2.7-highspeed':   204_800,
  'minimax-m2.5':             204_800,
  'minimax-m2.5-highspeed':   204_800,
  'minimax-m2.1':             204_800,
  'minimax-m2.1-highspeed':   204_800,

  // MiniMax new models
  'MiniMax-Text-01':          524_288,
  'MiniMax-Text-01-Preview':  262_144,
  'MiniMax-Vision-01':        32_768,
  'MiniMax-Vision-01-Fast':   16_384,
  'MiniMax-M2':               204_800,

  // Google (via OpenRouter)
  'google/gemini-2.0-flash':1_048_576,
  'google/gemini-2.5-pro':  1_048_576,

  // Google (native via CLAUDIN_USE_GEMINI)
  'gemini-2.0-flash':              1_048_576,
  'gemini-2.5-pro':                1_048_576,
  'gemini-2.5-flash':              1_048_576,
  'gemini-3.1-pro':                1_048_576,
  'gemini-3.1-flash-lite-preview': 1_048_576,

  // Ollama local models
  // Llama 3.1+ models support 128k context natively (Meta official specs).
  // Ollama defaults to num_ctx=8192 but users can configure higher values.
  'llama3.3:70b':             128_000,
  'llama3.1:8b':              128_000,
  'llama3.2:3b':              128_000,
  'qwen2.5-coder:32b':        32_768,
  'qwen2.5-coder:7b':         32_768,
  'deepseek-coder-v2:16b':    163_840,
  'deepseek-r1:14b':           65_536,
  'mistral:7b':                32_768,
  'phi4:14b':                  16_384,
  'gemma2:27b':                 8_192,
  'codellama:13b':              16_384,
  'llama3.2:1b':              128_000,
  'qwen3:8b':                 128_000,
  'codestral':                 32_768,

  // Alibaba DashScope (Coding Plan)
  // Model context windows from DashScope API /models endpoint (April 2026).
  // Values sourced from: qwen3.5-plus/qwen3-coder-plus (1M), qwen3-coder-next/max (256K),
  // kimi-k2.5 (256K), glm-5/glm-4.7 (198K).
  // Max output tokens: Qwen variants (64K/32K), GLM (16K).
  'qwen3.6-plus':           1_000_000,
  'qwen3.5-plus':           1_000_000,
  'qwen3-coder-plus':       1_000_000,
  'qwen3-coder-next':         262_144,
  'qwen3-max':                262_144,
  'qwen3-max-2026-01-23':     262_144,
  'kimi-k2.5':                262_144,
  'glm-5':                    202_752,
  'glm-4.7':                  202_752,

  // Moonshot AI direct API (api.moonshot.ai/v1). Values from Moonshot's
  // published model card — all K2 tier share 256K context. Prefix matching
  // in lookupByKey catches variants like "kimi-k2.6-preview".
  'k3':                     1_048_576,
  // The Moonshot API id for the same model. Prefix matching in lookupByKey
  // tests the KEY as the prefix, so 'k3' above does not cover 'kimi-k3' — and
  // without this row the preset's default model took the 128k fallback.
  'kimi-k3':                1_048_576,
  'kimi-for-coding':          262_144,
  'kimi-for-coding-highspeed': 262_144,
  'kimi-k2.6':                262_144,
  'kimi-k2':                  131_072,
  'kimi-k2-instruct':         131_072,
  'kimi-k2-thinking':         262_144,
  'moonshot-v1-8k':             8_192,
  'moonshot-v1-32k':           32_768,
  'moonshot-v1-128k':         131_072,

  // Z.AI GLM Coding Plan (api.z.ai/api/coding/paas/v4). Values from models.dev
  // (November 2026). Without its own row glm-5.4 prefix-matches DashScope's
  // 'glm-5' above and gets 198K.
  'glm-5.4':                1_000_000,

  // xAI Grok over the OpenAI-compatible endpoint (api.grok.com/v1). From
  // docs.grok.com/developers/models: the 4.5–4.7 generation serves 500K and the
  // 4.3 / 4.20 ids 1M. No row at all before, so every Grok session compacted
  // against the conservative 128K fallback and logged the "not in context
  // window table" warning.
  'grok-4.7':                 500_000,
  'grok-4.6':                 500_000,
  'grok-4.5':                 500_000,
  'grok-4.3':               1_000_000,
  'grok-4.20':              1_000_000,
}

/**
 * Max output (completion) tokens per model.
 * This is separate from the context window (input limit).
 * Fixes: 400 error "max_tokens is too large" when default 32k exceeds model limit.
 */
export const OPENAI_MAX_OUTPUT_TOKENS: Record<string, number> = {
  // GitHub Copilot — sourced from GET https://api.githubcopilot.com/models.
  // Keep in sync with `copilotModels.ts` — covered by copilotModels.consistency.test.ts.
  'github:copilot':                            16_384,
  // Claude
  'github:copilot:claude-haiku-4.5':           32_768,
  'github:copilot:claude-sonnet-4.6':          32_000,
  'github:copilot:claude-opus-4.7':            32_000,
  // GPT
  'github:copilot:gpt-4.1':                    16_384,
  'github:copilot:gpt-4o':                     16_384,
  'github:copilot:gpt-5-mini':                 64_000,
  'github:copilot:gpt-5.2-codex':             128_000,
  'github:copilot:gpt-5.4':                   128_000,
  'github:copilot:gpt-5.5':                   128_000,
  // Gemini
  'github:copilot:gemini-3.1-pro-preview':     64_000,
  // Grok
  'github:copilot:grok-code-fast-1':           64_000,

  // LiteLLM format — see note on context windows above.
  'github_copilot/claude-haiku-4.5':           32_768,
  'github_copilot/claude-sonnet-4.6':          32_000,
  'github_copilot/claude-opus-4.7':            32_000,
  'github_copilot/gpt-4.1':                    16_384,
  'github_copilot/gpt-4o':                     16_384,
  'github_copilot/gpt-5-mini':                 64_000,
  'github_copilot/gpt-5.2-codex':             128_000,
  'github_copilot/gpt-5.4':                   128_000,
  'github_copilot/gpt-5.5':                   128_000,
  'github_copilot/gemini-3.1-pro-preview':     64_000,
  'github_copilot/grok-code-fast-1':           64_000,

  // NOTE: bare Claude model names omitted — see context windows comment above.

  // OpenAI — Codex max-output tokens derived from the shared catalog.
  ...CODEX_MAX_OUTPUT_TOKENS,
  'gpt-5.5-nano':            128_000,
  'gpt-5.4-nano':            128_000,
  'gpt-4o':                   16_384,
  'gpt-4o-mini':              16_384,
  'gpt-4.1':                  32_768,
  'gpt-4.1-mini':             32_768,
  'gpt-4.1-nano':             32_768,
  'gpt-4-turbo':               4_096,
  'gpt-4':                     4_096,
  'o1':                       100_000,
  'o1-mini':                   65_536,
  'o1-preview':                32_768,
  'o1-pro':                   100_000,
  'o3':                       100_000,
  'o3-mini':                  100_000,
  'o4-mini':                  100_000,

  // DeepSeek V4 coding-agent models. See context-window note above.
  'deepseek-v4-flash':        262_144,
  'deepseek-v4-pro':          262_144,
  // Legacy DeepSeek API aliases documented in the public pricing/model pages.
  'deepseek-chat':              8_192,
  'deepseek-reasoner':         65_536,

  // Groq
  'llama-3.3-70b-versatile':  32_768,
  'llama-3.1-8b-instant':      8_192,
  'mixtral-8x7b-32768':       32_768,

  // Mistral
  'mistral-large-latest':     32_768,
  'mistral-small-latest':     32_768,

  // MiniMax (all M2.x variants share 131,072 max output)
  'MiniMax-M2.7':            131_072,
  'MiniMax-M2.7-highspeed':  131_072,
  'MiniMax-M2.5':            131_072,
  'MiniMax-M2.5-highspeed':  131_072,
  'MiniMax-M2.1':            131_072,
  'MiniMax-M2.1-highspeed':  131_072,
  'minimax-m2.7':            131_072,
  'minimax-m2.7-highspeed':  131_072,
  'minimax-m2.5':            131_072,
  'minimax-m2.5-highspeed':  131_072,
  'minimax-m2.1':            131_072,
  'minimax-m2.1-highspeed':  131_072,
  // New MiniMax models
  'MiniMax-M2':              131_072,
  'MiniMax-Text-01':          65_536,
  'MiniMax-Text-01-Preview':  65_536,
  'MiniMax-Vision-01':        16_384,
  'MiniMax-Vision-01-Fast':    16_384,

  // Google (via OpenRouter)
  'google/gemini-2.0-flash':   8_192,
  'google/gemini-2.5-pro':    65_536,

  // Google (native via CLAUDIN_USE_GEMINI)
  'gemini-2.0-flash':              8_192,
  'gemini-2.5-pro':                65_536,
  'gemini-2.5-flash':              65_536,
  'gemini-3.1-pro':                65_536,
  'gemini-3.1-flash-lite-preview': 65_536,

  // Ollama local models (conservative safe defaults)
  'llama3.3:70b':               4_096,
  'llama3.1:8b':                4_096,
  'llama3.2:3b':                4_096,
  'qwen2.5-coder:32b':         8_192,
  'qwen2.5-coder:7b':          8_192,
  'deepseek-coder-v2:16b':     8_192,
  'deepseek-r1:14b':            8_192,
  'mistral:7b':                 4_096,
  'phi4:14b':                   4_096,
  'gemma2:27b':                 4_096,
  'codellama:13b':              4_096,
  'llama3.2:1b':                4_096,
  'qwen3:8b':                   8_192,
  'codestral':                   8_192,

  // NVIDIA NIM models
  'nvidia/llama-3.1-nemotron-70b-instruct': 32_768,
  'nvidia/nemotron-mini-4b-instruct': 8_192,
  'meta/llama-3.1-405b-instruct': 32_768,
  'meta/llama-3.1-70b-instruct': 32_768,
  'meta/llama-3.2-90b-instruct': 32_768,
  'meta/llama-3.3-70b-instruct': 32_768,
  'google/gemma-2-27b-it': 4_096,
  'google/gemma-3-27b-it': 16_384,
  'google/gemma-3-12b-it': 16_384,
  'deepseek-ai/deepseek-r1': 32_768,
  'deepseek-ai/deepseek-v3': 32_768,
  'deepseek-ai/deepseek-v3.2': 32_768,
  'qwen/qwen3-32b': 32_768,
  'qwen/qwen2.5-7b-instruct': 8_192,
  'mistralai/mistral-large-3-675b-instruct-2512': 32_768,
  'mistralai/mixtral-8x7b-instruct-v0.1': 8_192,
  'microsoft/phi-4-mini-instruct': 4_096,
  'microsoft/phi-3.5-mini-instruct': 4_096,
  'ibm/granite-3.3-8b-instruct': 4_096,
  'z-ai/glm5': 32_768,
  'moonshotai/kimi-k2.5': 32_768,
  'databricks/dbrx-instruct': 32_768,
  'ai21labs/jamba-1.5-large-instruct': 32_768,
  '01-ai/yi-large': 8_192,

  // Alibaba DashScope (Coding Plan)
  'qwen3.6-plus':              65_536,
  'qwen3.5-plus':              65_536,
  'qwen3-coder-plus':          65_536,
  'qwen3-coder-next':          65_536,
  'qwen3-max':                 32_768,
  'qwen3-max-2026-01-23':      32_768,
  'kimi-k2.5':                 32_768,
  'glm-5':                     16_384,
  'glm-4.7':                   16_384,

  // Moonshot AI direct API
  'k3':                        32_768,
  'kimi-k3':                   32_768,
  'kimi-for-coding':           32_768,
  'kimi-for-coding-highspeed': 32_768,
  'kimi-k2.6':                 32_768,
  'kimi-k2':                   32_768,
  'kimi-k2-instruct':          32_768,
  'kimi-k2-thinking':          32_768,
  'moonshot-v1-8k':             4_096,
  'moonshot-v1-32k':           16_384,
  'moonshot-v1-128k':          32_768,

  // Z.AI GLM Coding Plan
  'glm-5.4':                  131_072,
}

// External context-window overrides loaded once at startup.
// Set CLAUDIN_OPENAI_CONTEXT_WINDOWS to a JSON object mapping model name
// → context-window token count to add or override entries without editing
// this file.  Example:
//   CLAUDIN_OPENAI_CONTEXT_WINDOWS='{"my-corp/llm-v2":200000}'
const OPENAI_EXTERNAL_CONTEXT_WINDOWS: Record<string, number> = (() => {
  try {
    const raw = process.env.CLAUDIN_OPENAI_CONTEXT_WINDOWS
    if (raw) {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, number>
    }
  } catch { /* ignore malformed JSON */ }
  return {}
})()

// External max-output-token overrides.
// Set CLAUDIN_OPENAI_MAX_OUTPUT_TOKENS to a JSON object mapping model name
// → max output token count.
const OPENAI_EXTERNAL_MAX_OUTPUT_TOKENS: Record<string, number> = (() => {
  try {
    const raw = process.env.CLAUDIN_OPENAI_MAX_OUTPUT_TOKENS
    if (raw) {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, number>
    }
  } catch { /* ignore malformed JSON */ }
  return {}
})()

function lookupByModel<T>(table: Record<string, T>, externalTable: Record<string, T>, model: string): T | undefined {
  // Try provider-qualified key first: "{profile-model}:{model}" so that
  // e.g. "github:copilot:claude-haiku-4.5" can have different limits than
  // a bare "claude-haiku-4.5" served by another provider. Use direct key
  // lookup (not lookupByKey) for the qualified probe — prefix matching here
  // would let an entry like "gpt-4o" silently absorb every "gpt-4o:foo"
  // request from a different model.
  const providerModel = tryGetActiveProvider()?.model?.trim()
  if (providerModel && providerModel !== model) {
    const qualified = `${providerModel}:${model}`
    if (externalTable[qualified] !== undefined) return externalTable[qualified]
    if (table[qualified] !== undefined) return table[qualified]
  }
  const externalResult = lookupByKey(externalTable, model)
  if (externalResult !== undefined) return externalResult
  return lookupByKey(table, model)
}

function lookupByKey<T>(table: Record<string, T>, model: string): T | undefined {
  if (table[model] !== undefined) return table[model]
  // Sort keys by length descending so the most specific prefix wins.
  // Without this, 'gpt-4-turbo-preview' could match 'gpt-4' (8k) instead
  // of 'gpt-4-turbo' (128k) depending on V8's key iteration order.
  const sortedKeys = Object.keys(table).sort((a, b) => b.length - a.length)
  for (const key of sortedKeys) {
    if (model.startsWith(key)) return table[key]
  }
  return undefined
}

function codexAccountLimitsFor(model: string) {
  return activeSessionOnCodexBackend() ? getCodexAccountLimits(model) : undefined
}

// The Antigravity account's list, while an Antigravity profile is active.
// Lazy, like the discovery and Copilot lookups below, for the module-init
// cycle (the catalog's module reaches the provider presets).
function antigravityLimits(model: string) {
  try {
    const { antigravityModelLimits } = require('src/providers/shims/gemini/antigravity/catalog.js') as typeof import('src/providers/shims/gemini/antigravity/catalog.js')
    return antigravityModelLimits(model)
  } catch {
    return undefined
  }
}

/**
 * Look up the context window for an OpenAI-compatible model.
 * Returns undefined if the model is not in the table.
 *
 * Falls back to prefix matching so dated variants like
 * "gpt-4o-2024-11-20" resolve to the base "gpt-4o" entry.
 */
export function getOpenAIContextWindow(model: string): number | undefined {
  // On the Codex backend a ChatGPT account has its own limits, below the API's.
  const account = codexAccountLimitsFor(model)
  if (account) return account.contextWindow
  // An explicit CLAUDIN_OPENAI_CONTEXT_WINDOWS pin is the user's word for this
  // deployment, so it wins over what the provider reports.
  const pinned = lookupByModel({}, OPENAI_EXTERNAL_CONTEXT_WINDOWS, model)
  if (pinned !== undefined) return pinned
  const antigravity = antigravityLimits(model)?.contextWindow
  if (antigravity !== undefined) return antigravity
  // Prefer the window the provider reported for THIS deployment via its /models
  // API — it's authoritative for routers that serve a truncated- or
  // extended-context variant under a well-known model id (e.g. a 32k "gpt-4o").
  // The hardcoded table below is only a fallback for models the provider didn't
  // report. Imported lazily to avoid a module-init cycle (openaiModelDiscovery
  // imports modelOptions which imports openaiContextWindows).
  try {
    const { getDiscoveredContextWindow } = require('src/providers/model/openaiModelDiscovery.js') as typeof import('src/providers/model/openaiModelDiscovery.js')
    const discovered = getDiscoveredContextWindow(model)
    if (discovered !== undefined) return discovered
  } catch {
    // fall through to the hardcoded table
  }
  // What the live Copilot catalog says this account gets. It answers only
  // while a Copilot profile is active, and it wins over the table: a bare id
  // there carries the OpenAI API's window, larger than what Copilot serves.
  // Lazy for the same cycle reason as above.
  try {
    const { getCatalogCopilotContextWindow } = require('src/providers/model/copilotModelCatalog.js') as typeof import('src/providers/model/copilotModelCatalog.js')
    const copilot = getCatalogCopilotContextWindow(model)
    if (copilot !== undefined) return copilot
  } catch {
    // fall through to the hardcoded table
  }
  const known = lookupByModel(OPENAI_CONTEXT_WINDOWS, OPENAI_EXTERNAL_CONTEXT_WINDOWS, model)
  if (known !== undefined) return known
  const gemini = geminiFamilyLimits(model)
  return gemini?.contextWindow
}

/**
 * Look up the max output tokens for an OpenAI-compatible model.
 * Returns undefined if the model is not in the table.
 */
export function getOpenAIMaxOutputTokens(model: string): number | undefined {
  const pinned = lookupByModel({}, OPENAI_EXTERNAL_MAX_OUTPUT_TOKENS, model)
  if (pinned !== undefined) return pinned
  const antigravity = antigravityLimits(model)?.maxOutputTokens
  if (antigravity !== undefined) return antigravity
  // What the provider's model list reported (the native Gemini one), lazily
  // for the same module-init cycle as in getOpenAIContextWindow.
  try {
    const { getDiscoveredMaxOutputTokens } = require('src/providers/model/openaiModelDiscovery.js') as typeof import('src/providers/model/openaiModelDiscovery.js')
    const discovered = getDiscoveredMaxOutputTokens(model)
    if (discovered !== undefined) return discovered
  } catch {
    // fall through to the hardcoded table
  }
  try {
    const { getCatalogCopilotMaxOutputTokens } = require('src/providers/model/copilotModelCatalog.js') as typeof import('src/providers/model/copilotModelCatalog.js')
    const copilot = getCatalogCopilotMaxOutputTokens(model)
    if (copilot !== undefined) return copilot
  } catch {
    // fall through to the hardcoded table
  }
  const known = lookupByModel(OPENAI_MAX_OUTPUT_TOKENS, OPENAI_EXTERNAL_MAX_OUTPUT_TOKENS, model)
  if (known !== undefined) return known
  const gemini = geminiFamilyLimits(model)
  return gemini?.maxOutputTokens
}
