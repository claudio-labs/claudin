---
name: foreign-config-latent-bugs-pinned-2026-12-07
description: Defects found while building in-place foreign agent config (2026-12-07) and left open — file-level symlinks among our own agents/commands load twice (lstat dedup), the skill watcher only watches the cwd's dirs and never a dir created later, --add-dir and nested discovery skip the translated lane, /skill-doctor flags supported links/copies as duplicate_name, /init's duplicate report covers only skills and rules at the cwd
type: project
paths:
  - "src/memory/instructions/markdownConfigLoader.ts"
  - "src/skills/skillChangeDetector.ts"
  - "src/skills/loadSkillsDir.ts"
  - "src/skills/skillsLint.ts"
  - "src/platform/foreignConfig/report.ts"
---

Found on branch `feat/foreign-agent-config-in-place` (cover suites and the review round,
2026-12-07). Each is pinned as current behavior or recorded here; none is a regression of the
branch. Fixing one means changing its pin on purpose.

1. **Our own file-level symlinks load twice.** `markdownConfigLoader.getFileIdentity` uses
   `lstat`, so `.claudin/agents/alias.md -> real.md` is two entries; only symlinked directories
   and hard links dedupe. Foreign entries go through `dedupeForeign` (realpath) instead. Pinned
   in `markdownConfigLoader.cover.test.ts`.
2. **The skill watcher only watches the cwd's dirs**, resolved against `process.cwd()`, never the
   ancestors the loaders walk, never an `--add-dir`'s commands dir, and never a dir created after
   startup (`initialized` stays true). Pinned in `skillChangeDetector.test.ts`.
   Since 12-08 a `harness` change calls `rewatch()`, which re-resolves the dirs; a dir created
   later is still unwatched until then.
3. **`--add-dir` and nested skill discovery read only the verbatim lane**, never `translatedAt`:
   a nested `.opencode/command/` or a Cursor skill rule below the cwd does not load.
4. **`/skill-doctor` (`skillsLint.ts`) has no realpath dedup and no shadow rule**: it flags a
   supported link or copy as `duplicate_name` ("delete the copy") while `/init` calls it fine.
5. **`/init`'s duplicate report** re-derives drops with its own walk, covers only skills and rules
   at the cwd, and drifted once already (d9a172b7). Better: loaders record their drops and the
   report reads them.
   Since 12-08 the per-agent lines come from the harness inventory ([[foreign-harness-choice]])
   at every project level, and the walk is shared; the drops are still re-derived, at the cwd.

**Why not fixed:** out of the branch's agreed scope; 4 and 5 were offered in the review round and
not picked.
