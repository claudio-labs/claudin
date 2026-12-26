---
name: anthropic-startup-traffic-disabled-default
description: "Privacy level defaults to essential-traffic: cold start sends 0 requests to anthropic.com, not 7"
type: project
scope: platform/config/privacyLevel
impact: functional
verified: 2026-12-25
---

**Decision:** Claudin's privacy level (`src/platform/config/privacyLevel.ts`) defaults to `'essential-traffic'` when neither `CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC` nor `ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC` is set. Setting either env var to `0`/`false`/`no`/`off`/empty opts back in to upstream-Claude-Code behaviour.

To get there, `isEssentialTrafficOnly()` is now also gated in `src/platform/policyLimits/index.ts:isPolicyLimitsEligible` and `src/platform/remoteManagedSettings/syncCache.ts:isRemoteManagedSettingsEligible`. `src/mcp/claudeai.ts` was gated the same way until 2026-12-08 and now checks `getExplicitEssentialTrafficOnlyReason()` instead. The `src/mcp/officialRegistry.ts` gate went with that file: nothing in `src/` fetches the MCP registry any more, so the `/mcp-registry/v0/servers` probe in the list above cannot recur.

`getEssentialTrafficOnlyReason()` now returns `'claudin-default'` when no env var is set but the level resolves to `essential-traffic`.

Landed in commit dc404b6e (2026-06-06).

**Why:** Claudin is provider-agnostic, so probing Anthropic-only endpoints (org policy, MDM settings, grove, fast-mode, MCP registry, claudeai MCP) is dead weight even when the active profile *is* Anthropic. Telemetry-style probes also leak presence/usage to api.anthropic.com on every launch, which is undesirable for a fork.

**What changes for a teammate:**

- When users report "the build doesn't reach my MDM/policy endpoint", check whether they need to set `ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC=0` (opt-in) — the default kills that path.
- **claude.ai connectors (`claude.ai Gmail`, `claude.ai Booking.com`, …) load and run by default since 2026-12-08**, on the user's call ("deixa ligados"). From 06-06 to 12-08 they were absent from `/mcp`: this gate made `src/mcp/claudeai.ts` return `{}`, and the user took it for deleted code. A second layer (5f90c64d, 2026-05-22, `isOptInByDefault` in `src/mcp/config.ts`) also kept each connector disabled until it was listed in `enabledMcpServers`. Both are gone: the fetch now stops only on an explicit `*_DISABLE_NONESSENTIAL_TRAFFIC`, and a connector is disabled through `disabledMcpServers` like any other server (an old `enabledMcpServers` entry is ignored). It still needs the first-party provider and a claude.ai token with `user:mcp_servers`. Verified live: `claudindev mcp list` shows the user's 12 connectors with no env var, and 0 with `ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC=1`. Pinned in `src/mcp/claudeai.test.ts` and `src/mcp/config.enabled.test.ts`, with `scripts/migrations/probes/claudeaiConnectors.json` as the break-probe spec.
- **Since 2026-12-17 all of them switch off at once from `/config`** (Integrations → "claude.ai connectors", global config key `claudeAiConnectorsEnabled`). Unset means on; `false` skips the fetch, so no request is made; `ENABLE_CLAUDEAI_MCP_SERVERS=0` still does the same from the env. It applies on the next start: the REPL's stale-client cleanup only removes plugin-scoped servers, so connectors already connected stay for the session.
- The semantics of `DISABLE_TELEMETRY=1` *alone* are now: still `essential-traffic` (more restrictive default wins). To get the old `no-telemetry` level you must opt in (`ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC=0` + `DISABLE_TELEMETRY=1`).
- Any new gate that should be skipped under the privacy default should call `isEssentialTrafficOnly()` from `src/platform/config/privacyLevel.ts`, not read the env var directly — otherwise the alias and the new default will be missed.
- Existing tests covering this matrix live in `src/platform/config/privacyLevel.test.ts` (8 cases).

**Rejected:** none recorded.

**Evidence:** Empirically (mitmproxy on `--allow-hosts anthropic\.com`, cold REPL start, Anthropic-first-party profile):

- **Before**: 7 requests — `POST /v1/messages` (quota warm), `GET /api/claude_cli/bootstrap`, `GET /api/oauth/.../referral/eligibility`, `GET /api/claude_code_penguin_mode`, `GET /api/claude_code/settings` (MDM), `GET /api/claude_code/policy_limits`, `GET /mcp-registry/v0/servers`, plus (uncovered in this session) `GET /api/claude_code_grove`, `GET /api/oauth/account/settings`, `GET /v1/mcp_servers?limit=1000` (claudeai MCP).
- **After**: 0 requests.
- **Since 2026-12-08**: 1 request, `GET /v1/mcp_servers?limit=1000`, and only for a first-party session with a claude.ai OAuth token carrying `user:mcp_servers`; everyone else still sees 0.
