---
name: resume-reemits-skill-listing-bash-git
description: "Open: a resume re-sends skill_listing and bash_git_instructions though both latches are armed"
type: project
verified: 2026-12-19
paths:
  - "src/sessions/conversationRecovery.ts"
  - "src/agent/attachments/skill-bash-gates.ts"
---

**Symptom:** the first prompt of a resumed process carries `skill_listing` and
`bash_git_instructions` again, though the transcript the model reads already holds both. Mac
bbd0ce09 (v1.2.4, 12-08): L106–107 at 14:58:34 and L140–141 at 14:59:58, each the first prompt of a
new process; also d2485ab6 L130–131 and c91a62b6 L93–94. Counted 12-19: Mac 19 full re-listings
and 10 git blocks in 9 of 77 sessions (~206k chars); Linux, sessions touched since 12-13, 5 and 3
in 3 of 139 (~20k). They land at the tail: context, not a prefix rewrite.

**Where:** not found. `restoreSkillStateFromMessages` (`conversationRecovery.ts:434`) arms both
one-shot latches in `skill-bash-gates.ts`, and every resume path reaches it through
`loadConversationForResume`. The same resumes did not re-send an unchanged `claude_md_delta`
(bbd0ce09 L139), which reads its state from the loaded history, so the history is there and the
latches are what fail. Candidates, unproven: an attachment pass under another agent key runs first
and consumes both (the bash latch is one-shot across agents); `resetSentSkillNames()`
(`plugins/cacheUtils.ts`, `skills/skillChangeDetector.ts`) clears the skill latch after the
restore, which would not explain the bash block.

**Repro:** none yet. Next step: resume a session that has both attachments under `--debug` with a
log line where each latch is consumed or cleared.

**Why not fixed:** left out of the 12-19 round by the user's choice; recorded only. The
`claude_md_delta` re-sent whole on the same resumes (bbd0ce09 L104, c91a62b6 L92, ~224k chars each)
is a different thing: the body had changed by a few hundred chars, and since 12-19 a change sends
only the changed files' blocks ([[census-2026-12-18-linux-mac-cache-rewrites]]).
