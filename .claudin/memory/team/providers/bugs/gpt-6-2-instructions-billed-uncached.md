---
name: gpt-6-2-instructions-billed-uncached
description: "GPT-6.2+ bills top-level `instructions` uncached each request; the system prompt goes there. Open"
type: project
paths:
  - "src/providers/shims/codexShim.ts"
  - "src/providers/presets/compatWires.ts"
---

**Symptom:** on api.openai.com with GPT-6.2 or later, the whole system prompt is paid at the uncached input rate on every
request, even on a cache hit: 20 times a cached read on `gpt-6.2-sol` ($2 against $0.10 per Mtok).

**Where:** `performCodexRequest` in `codexShim.ts` sets `body.instructions` from the system prompt. The `openai` row of
`compatWires.ts` sends GPT-5 and later there, and `gpt-6.2-sol` is the OpenAI preset's default. The Copilot fallback in
`openaiShim/messagesClient.ts` does the same.

**Repro:** read, not run (no OpenAI key here). https://developers.openai.com/api/docs/guides/prompt-caching says: "models
starting with GPT-6.2 append top-level instructions after input and bill those tokens at the uncached input rate, even on a
cache hit. Put reusable instructions in the first developer message in input." Codex CLI has sent no top-level
`instructions` since 0.171 ([[codex-0.162-wire-diff]]).

**Status:** open, 2027-01-01. Two more gaps from the same page: since GPT-5.6 a cache write costs 1.25x the input (2.5x for
the 12h lifetime), where `modelCost.ts` has 1x; and `prompt_cache_options.ttl` takes the place of `prompt_cache_retention`,
which Claudin still sends.

**Why not fixed:** left out of #459, since a provider change here is tested on the real provider and there was no OpenAI key.
Moving the system prompt changes the prefix, so check the cache hit on a real key, and the Codex backend apart.
