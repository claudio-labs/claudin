---
name: antigravity-blocks-claude-code-prompt
description: Antigravity 429 "exhausted" is a prompt-fingerprint block, not quota; stands, claudin rewords it
type: project
scope: src/providers/shims/gemini/antigravity, src/agent/prompts
impact: functional
paths:
  - "src/providers/shims/gemini/antigravity/**"
  - "src/agent/prompts/sections/intro.ts"
  - "src/agent/prompts/sections/harness.ts"
---

**Symptom:** With a real login (free tier, 98 % weekly quota left), every main-turn request to
`v1internal:streamGenerateContent` gets `429 {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}` and claudin retries it 10× (headless `-p` takes >150 s to give up). agy on the same account answers at once, with the same `-xhigh` variant. The auto-mode classifier's small request passes because its prompt is its own.

**Where:** cause — Google's backend matches the system prompt for Claude Code's canonical sentences and refuses with a quota-looking 429. Four lines of claudin's prompt trigger it, each alone (identity line + that line, tools and contents untouched):
1. `You are an interactive agent that helps users with software engineering tasks.` — a substring match of the whole sentence: without `tasks` → 200, `…tasks, quickly.` → 429, `…software engineering work.` → 200.
2. `IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, …`
3. ` - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. …`
4. ` - Text inside <pasted_content> tags was pasted into the message by the user from somewhere else …`

Everything else in the headless prompt (groups of 6 lines, 17 groups, then the 503-hidden lines singly) passed: the Claudin identity line, `# Harness` minus the two lines, the memory section, the v2 sections. Tool descriptions and the user turn's `<system-reminder>` blocks passed too (they were kept in the passing swaps). **The list is Google's and can grow** — this is a snapshot, not a specification.

**Two 429s on this endpoint, different meanings.** The block: `Resource has been exhausted (e.g. check quota)`, no `details`. A real limit: `You have exhausted your capacity on this model. Resets in 0s.` with `details[].reason = RATE_LIMIT_EXCEEDED` (seen when the scan sent 5 replays at once). The block will never clear by waiting; claudin's retry treats it as a per-minute throttle. Also a bare `503 No capacity available for model …` comes and goes under load.

**A third kind, a hard quota (2026-12-17):** an ErrorInfo reason `NON_RETRYABLE_QUOTA_EXCEEDED` or `QUOTA_LIMITED` (the weekly window, "Resets in 165h"), or the text `third-party quota reached` with no detail. agy stopped retrying these in 1.5.28 and 1.5.32. Claudin throws an `AntigravityQuotaError` (`codeAssist.ts`), final and in Google's words, ahead of the refusal check: a bare "third-party quota reached" would otherwise read as the prompt block.

**Repro:** reproduce: `scripts/bench/tokens/antigravity-header-log.py` behind mitmdump logs the bodies (`AGY_BODY_LOG`); the body swap was a scratch addon (not kept): rewrite `request.systemInstruction` on the fly and read the status. The login lives in the config dir's secure storage, so `--bare` cannot reach it; run headless from a project whose `activeProviderProfileId` is the Antigravity profile (`ferrous-dns` on this machine).

**Status:** (2026-12-01) the block is Google's and still stands; claudin works around it
and fails fast on it.
- **Fail-fast:** `antigravityApiError` (`codeAssist.ts`) throws an `AntigravityRefusedError`
  (a ClaudeError, so the retry layer stops) for a 429 `RESOURCE_EXHAUSTED` with no `details`
  while the model's `quotaInfo.remainingFraction` from the list is above 5%; a real limit
  ("…Resets in …", `details[].reason = RATE_LIMIT_EXCEEDED`) and a spent or unknown quota stay
  the APIError the retry handles. Live: 3 s instead of >150 s of retries. Probes in
  `antigravityWire.json`.
- **The wording** (the user's pick, "fazer a (a)"): `src/agent/prompts/antigravityWording.ts`
  rewrites the four lines — the opener (`…helps the user with software engineering work in
  this repository.`), the cyber-risk paragraph (same refusals in other words, plus agy 1.5.20's
  two rules verbatim: never bypass an access control, never solve a CAPTCHA — claudin had
  neither), the system-reminder bullet and the pasted-content bullet. Swapped in place by
  `getSimpleIntroSection` and `buildHarnessItems` (`prompts/sections/intro.ts`, `harness.ts`) only while the active profile's
  base URL is Antigravity's; every other provider, the Gemini API and Vertex included, keeps the
  upstream sentences byte for byte (snapshots and `systemPromptStability` unchanged). Killswitch
  `CLAUDIN_ANTIGRAVITY_PROMPT=0`, default ON — without it the profile cannot finish a turn.
  Each line was replayed lean (identity + the line, no tools, ~1k tokens) until it answered
  200; the original opener still 429s as the control. Live: `-p` "ok" in 5.3 s, a Bash
  tool turn in 16.7 s. Probes in `antigravityPrompt.json`.
- **Why not an addendum:** the Gemini addendum appends; the four lines sit in the main prompt
  and would still be sent. The fix had to be a substitution.
- **It is a snapshot of Google's matcher.** If a fifth sentence gets refused, the fail-fast
  names it in 3 s; bisect it with the lean replay (scratch addon, the recipe is above), not
  the full-body scan — that one cost ~65% of a free weekly window.
- **A fifth line, reworded unproven** (review round, 12-01): the built-in Explanatory and
  Learning output styles open with Claude Code's earlier opener (`You are an interactive CLI
  tool that helps users with software engineering tasks.`), sent in the `output_style`
  section the four swaps never reached — the bisect ran with no style. `antigravityStylePrompt`
  swaps it on that host and the section's cache key carries the host. **Not replayed**: the
  lean replay through mitmproxy was denied by the auto-mode classifier as a spend of the
  account's quota, so whether Google refuses this sentence is unknown. To settle it, run the
  lean replay with that sentence, then with `ANTIGRAVITY_STYLE_OPENER` — after the weekly window
  resets (~2026-12-08; the account read 0.98% on 12-01) and with `CLAUDIN_MAX_RETRIES=0`, so a 429
  costs one request, not ten.

**Why not fixed:** none recorded.

**Cost of the first bisect:** ~45 replays carrying the full request body took the free tier's
weekly window from 98.7% to 31% in an hour (it counts tokens). Strip replays to the
verdict-bearing part — see the global quota memory.
