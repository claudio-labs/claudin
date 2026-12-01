---
name: provider-edit-form-drops-extras
description: The /provider edit form rebuilds a profile's extras from its own fields (cloud region/project/resource, custom headers), so editing any profile drops the extras it does not show — githubToken, codexAuthPath, codexAccountId, reasoningEffort; the Antigravity OAuth client is carried by keepLoginClient since #383, the rest is not fixed
type: project
scope: src/providers/ui/ProviderManager.tsx, src/providers/ui/providerDrafts.ts
impact: functional
paths:
  - "src/providers/ui/providerDrafts.ts"
---

**Where:** `persistDraft` (`ProviderManager.tsx`) saves `buildExtrasFromDrafts(draftExtras, draftCustomHeaders)`,
and `updateProviderProfile` replaces the profile whole (`toProfile`). Every extras key the form has no
field for is gone after an edit (a rename, a model change).

**Found** 2026-12-01 while adding the Antigravity client to the profile: an edit of that profile would
have dropped the pair and left the login with no client for its next refresh. That key is carried over by
`keepLoginClient` (`providerDrafts.ts`), pinned in `ProviderManager.antigravity.test.tsx`. Confirmed by
reading only for the others: Copilot's `githubToken` (its `apiKey` holds the same token), a linked
Codex CLI login's `codexAuthPath` / `codexAccountId`, and `reasoningEffort`.

**Status:** not fixed beyond the OAuth client. The general fix: keep every extras key the form does not
own, so `keepLoginClient` becomes the default rather than an exception.
