---
name: one-account-one-profile
description: "Several logins of one provider: each OAuth login is stored under its /provider profile (2026-12-23)"
type: project
scope: src/providers/oauth, /provider
impact: functional
paths:
  - "src/providers/oauth/account*.ts"
  - "src/providers/oauth/loginProfiles.ts"
  - "src/providers/oauth/*Credentials.ts"
  - "src/providers/auth/accountSwitch.ts"
---

**Decision:** two accounts of one provider are two provider profiles. The OAuth logins of Codex, xAI,
Kimi, Z.ai, Antigravity, Copilot and claude.ai (kind `claudeAiOauth`) live in secure storage as `accounts[profileId] = {kind, credentials}`
(`accountStore.ts`). The old one-per-provider slots are moved at startup by `accountMigration.ts`,
which creates the profile when none matches. A nickname is part of the profile's name (`Codex · work`),
and `/provider work` switches to it.

**Why:** the switcher, the project override, spend and `/usage` were already per profile; only the
login was one slot per provider, so a second sign-in replaced the first (user's request, 2026-12-23).

**What changes for a teammate:**
- Credential reads, refreshes and clears take a profile id; without one they mean the active profile.
  Code that starts a request keeps the profile it started with: a switch can land in between.
- Refresh state (in flight, failure cooldown, read caches) is a map by profile id. A module-level
  singleton there hands account B the token of account A (`accountIsolation.test.ts`).
- A profile with no login uses the provider's only login when there is just one, and none when there
  are several.
- A claude.ai login keeps its account (e-mail, organization, roles) beside the tokens: read it with
  `getStoredAccountInfo()`. The global `oauthAccount` is only for the Console, tokens from the
  environment, and the companion's looks.
- Several accounts are for claude.ai subscriptions only (user's choice, 2026-12-23). The Console key is
  still one per machine: a second Console sign-in is refused, and the profile on that key never
  borrows a claude.ai login.
- claude.ai connectors carry the `profileId` that listed them and only go out with that login's token.
  `accountSwitch.ts` notices another Anthropic account coming into use, from any config write, and the
  MCP hook drops the old account's connectors. Leaving Anthropic for another provider keeps them.
- A new OAuth provider is a row in `loginProfiles.ts` plus its kind in `AccountCredentials`.
- The migration is one way: an older Claudin on the same config dir shows as signed out of the
  migrated logins. Test unreleased builds with their own `CLAUDIN_CONFIG_DIR`, which also scopes the
  keychain item. For claude.ai it reaches the official Claude Code too, which shares that item; the
  user accepted that (2026-12-23), see [[claude-ai-migration-signs-out-claude-code]].

**Rejected:**
- Keeping both formats: refresh tokens rotate, so one of the two copies would die.
- Leaving the main claude.ai login in its old slot and storing only further accounts by profile (#428,
  closed 2026-12-23 in favor of #429). It would have kept Claude Code signed in; the user preferred one
  place for every login.
- Switching accounts automatically when one hits its limit: some providers' terms forbid it.

**Evidence:** the built CLI was driven in a pty on 2026-12-23 with every connection sent to a local
server: migration, adding an account, `/provider <name>`, and one request per account, each with its
own token. No real provider login was used. The claude.ai part was checked the same way that day: two
projects pinned to two accounts, an expired second login, adding an account through the browser
callback, and a switch mid-session with `/mcp` and `/usage` following it. PRs: #427 (the other
providers) and #429 (claude.ai, merged 2026-12-23, never tried with two real Anthropic accounts).
