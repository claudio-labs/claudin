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
---

**Decision:** two accounts of one provider are two provider profiles. The OAuth logins of Codex, xAI,
Kimi, Z.ai, Antigravity and Copilot live in secure storage as `accounts[profileId] = {kind, credentials}`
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
- A new OAuth provider is a row in `loginProfiles.ts` plus its kind in `AccountCredentials`.
- **Claude is the exception** (`src/providers/auth/claudeAccount.ts`): the main claude.ai login stays in
  `claudeAiOauth` + `oauthAccount`, and only further accounts go under a profile, in
  `accounts[profileId]` + `oauthAccounts[profileId]`. On macOS that keychain item is Claude Code's too
  (`Claude Code-credentials`), so moving the main login out of it would sign the user out there. A
  Console login cannot be a second account: it ends in an API key, and there is one place for it.
- Which Claude account is in use has one resolver, `claudeAccountInUse()`: the active Anthropic profile,
  or the last one used while another provider is active (the claude.ai connectors read it).
- The migration is one way: an older Claudin on the same config dir shows as signed out of the
  migrated logins. Test unreleased builds with their own `CLAUDIN_CONFIG_DIR`, which also scopes the
  keychain item.

**Rejected:**
- Keeping both formats: refresh tokens rotate, so one of the two copies would die.
- Switching accounts automatically when one hits its limit: some providers' terms forbid it.

**Evidence:** the built CLI was driven in a pty on 2026-12-23 with every connection sent to a local
server: migration, adding an account, `/provider <name>`, and one request per account, each with its
own token, for Grok and for Claude. No real provider login was used.
