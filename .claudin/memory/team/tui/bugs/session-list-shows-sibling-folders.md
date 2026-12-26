---
name: session-list-shows-sibling-folders
description: With 2+ worktrees, /resume also lists sessions of a folder beside the repo (app-secrets for app)
type: project
paths:
  - "src/sessions/indexing/crossProject.ts"
---

**Symptom:** once a repository has two or more worktrees, "this project" in `/resume` and `claudin -r` also
lists the sessions of a neighbour folder whose name starts the same: `/w/app` shows `/w/app-secrets`.

**Where:** `getStatOnlyLogsForWorktrees` in `src/sessions/indexing/crossProject.ts`. It matches project
directories by sanitized name, `dirName.startsWith(prefix + '-')`, and `/` and `-` both sanitize to `-`. With
one worktree it reads only the project's own directory, so the bug does not show.

**Repro:** a scratch `CLAUDIN_CONFIG_DIR` with sessions under both folders, then
`loadSameRepoMessageLogsProgressive` with one path and with two. On 2026-12-24 that gave `[own]` and
`[SIBLING, own]`.

**Status:** open, 2026-12-24. The topic suggester in PR #433 does not trust the list: `sessionsIn` keeps only
sessions whose recorded start folder is inside the project or a worktree. Anything else that sends listed
sessions somewhere needs the same filter.

**Why not fixed:** it is older than #433 and only the display is wrong. The same match is what finds sessions
started in subfolders and in worktrees since removed, so a stricter one has to read each session's folder.
