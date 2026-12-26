---
name: resume-topics
description: /resume groups sessions by topic, the transcript's tag entry; suggestions need a review
type: project
scope: /resume (sessions/ui SessionsScreen, sessions/topicSuggestions)
impact: functional
paths:
  - "src/sessions/topicSuggestions.ts"
  - "src/sessions/ui/SessionsScreen.tsx"
  - "src/sessions/persistence/metadata.ts"
---

**Decision:** (user, 2026-12-24) a session's topic is the `tag` entry transcripts already had, one per
session. Tab shows the list by topic, Ctrl+G sets one, Ctrl+S asks the small model for the rest. The
review lists only what Enter would save. PR #433, with the written plan in PR #432, both merged on
2026-12-24.

**Why:** one subject takes several branches and PRs, so grouping by either does not join it.

**What changes for a teammate:**
- Writing to a session that is not the current one goes through `appendSessionEntry`, which puts the
  modified time back. The list's order, its "When" and the session `claudin -c` opens all come from it.
- So naming a session no longer puts off its `cleanupPeriodDays` removal. A rename used to, by accident.
  The user was asked twice and did not answer, so the recommendation stood: accept it and document it.
  Exempting named sessions from the cleanup is the alternative, not ruled out by them.
- The list reads titles and tags from the last 64 KB only. Whatever leaves a session (exit, /clear,
  /resume) must stamp them there first (`stampSessionMetadata`), before the session id changes.
- Read a transcript's own entries by the line that starts with them. A `"tag"` inside a tool input used
  to read as the session's tag.
- Suggestions cover one project only, so one project's prompts never reach the account another one
  is used with. The list alone does not guarantee that ([[session-list-shows-sibling-folders]]):
  `sessionsIn` filters by the folder a session started in. Keep both if the all-projects view gets them.
- The stack comes from `fetchBranchStacks`, by branch. Only `gh pr create` writes a `pr-link`, so a
  session that ran `gh stack submit` has none.
- Ctrl+G is also `/diff` at the prompt. That is fine: the prompt's keys are off while the list is up
  (checked live, with the diff panel open too).

**Rejected:**
- Saving topics by itself along with the title: each session would name its topic without seeing the
  others.
- Joining sessions by stack, PR and branch in code before the model call: cut after the user asked
  whether the plan was elegant. The stack goes in as a hint, and the review covers the misses.
- Folders that open and close, and a topic column: the user picked headers with every session visible.
- Offering "you already have a session on this" when a conversation starts: left out for now.
- Dating the list by the last message instead of restoring the mtime: the list sorts from `stat` before
  it reads any file, so it would defeat the progressive loading.

**Evidence:** break-probe `scripts/migrations/probes/resumeTopics.json` (30/30 red). Three independent
reviews of the first version found three blockers that CI and its 14 probes had missed; they are fixed in
the same PR. On real Haiku, over ten made-up sessions, the three of one stack got one topic in 3 of 3
runs, two of them with titles that did not name the subject. Not tried: another provider, or a real stack
through the screen.
