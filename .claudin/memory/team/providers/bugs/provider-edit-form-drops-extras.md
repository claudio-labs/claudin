---
name: provider-edit-form-drops-extras
description: /provider edit drops extras its form lacks; OAuth client kept since #383, the rest not fixed
type: project
scope: src/providers/ui/ProviderManager.tsx, src/providers/ui/providerDrafts.ts
impact: functional
paths:
  - "src/providers/ui/providerDrafts.ts"
---

**Symptom:** Every extras key the form has no
field for is gone after an edit (a rename, a model change).

**Found** 2026-12-01 while adding the Antigravity client to the profile: an edit of that profile would
have dropped the pair and left the login with no client for its next refresh. That key is carried over by
`keepLoginClient` (`providerDrafts.ts`), pinned in `ProviderManager.antigravity.test.tsx`. Confirmed by
reading only for the others: Copilot's `githubToken` (its `apiKey` holds the same token), a linked
Codex CLI login's `codexAuthPath` / `codexAccountId`, and `reasoningEffort`.

**Where:** `persistDraft` (`ProviderManager.tsx`) saves `buildExtrasFromDrafts(draftExtras, draftCustomHeaders)`,
and `updateProviderProfile` replaces the profile whole (`toProfile`).

**Repro:** none recorded.

**Status:** not fixed beyond the OAuth client. The general fix: keep every extras key the form does not
own, so `keepLoginClient` becomes the default rather than an exception.

**Why not fixed:** none recorded.
