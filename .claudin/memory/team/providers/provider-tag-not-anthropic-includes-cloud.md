---
name: provider-tag-not-anthropic-includes-cloud
description: Gate OpenAI-only behavior on an exclusion set, not != 'anthropic'; cloud tags survive sanitize
type: project
---

`ProviderProfile['provider']` (src/providers/presets/providerProfiles.ts) is a wide union,
but `sanitizeProvider()` collapses it: only `anthropic`, `mistral`, `gemini`,
`bedrock`, `vertex`, `foundry` survive as-is — every other OpenAI-compat preset
(deepseek, groq, openrouter, lmstudio, together, custom, …) is stored as
`'openai'`.

**Why:** `bedrock`/`vertex`/`foundry` run Claude via cloud SDKs and have NO
OpenAI-style `/models` HTTP endpoint. They also reach the `ProviderManager`
manual form (via the `cloud-extras` screen) with `draftProvider` set to their
own tag — which is NOT `'anthropic'`.

**How to apply:** to gate "OpenAI-compatible over HTTP" behavior in the provider
form (e.g. `/models` discovery), do NOT use `draftProvider !== 'anthropic'` — it
wrongly pulls in the three cloud providers. Use an explicit exclusion set:
`MODEL_DISCOVERY_EXCLUDED_PROVIDERS = {anthropic, bedrock, vertex, foundry}`
(see ProviderManager.tsx). The bug was caught by the Bedrock/Foundry preset
tests timing out (they got routed to the OpenAI model-discovery screen).
