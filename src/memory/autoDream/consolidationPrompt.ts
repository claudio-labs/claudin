// Extracted from dream.ts so auto-dream ships independently of KAIROS
// feature flags (dream.ts is behind a feature()-gated require).

import { DIR_EXISTS_GUIDANCE, MAX_ENTRYPOINT_LINES } from 'src/memory/memdir/memdir.js'
import { type MemoryDir, promptRoots } from 'src/memory/memdir/memoryDirs.js'
import { ENTRYPOINT_NAME } from 'src/memory/memdir/memoryScopes.js'
import { INDEX_LINE_CHARS, INDEX_LINE_RULE, renderTeamCategoriesXml } from 'src/memory/memdir/memoryTypes.js'
import { isMemoryHygieneEnabled } from 'src/memory/memdir/memoryHygiene.js'

/**
 * The dream prompt, over the session's memory directories (memoryDirs.ts
 * getMemoryDirs). Which directory a memory goes to is its type's scope, as
 * the system prompt's `# Memory` section states it — the dream forks share
 * that prompt, and /dream runs in the conversation that has it — so this
 * only says where the directories are and what is particular to a dream:
 * the team categories (the git commit is their review gate) and the global
 * dir, which a run may add to but never prune, because it sees one project
 * and what looks stale here may hold in another. autoDream.ts enforces that
 * in the fork's tool gate. `extra` carries the run-specific tail: the
 * decision-sources digest (dreamDigest.ts), the session list, tool constraints.
 *
 * With memory hygiene on (memoryHygiene.ts; off under
 * CLAUDIN_MEMORY_HYGIENE=0, which leaves this prompt as it was) a dream also
 * prunes: it deletes what it merged or retired — a team memory freely, git
 * keeps it; a private one only beside its survivor — marks with
 * `contradicts:` what nothing settles, and decides a disagreement from the
 * code, never from which file is newer.
 */
export function buildConsolidationPrompt(
  dirs: readonly MemoryDir[],
  transcriptDir: string,
  extra: string,
): string {
  const { private: memoryRoot, team, global } = promptRoots(dirs)
  const notGlobal = global === null ? '' : ' (outside the global dir)'
  const prune = isMemoryHygieneEnabled()

  // What memory hygiene adds to Phases 3 and 4, each '' under
  // CLAUDIN_MEMORY_HYGIENE=0. The digest's hygiene section lists the findings
  // and points here; this is the one place the policy is written.
  const disagreement = prune
    ? `\n- Two memories that disagree: settle it from the code or the transcript, never from which file is newer, and fix the wrong one. When nothing settles it, keep both and mark one with \`contradicts:\` and the other's \`name\` in its frontmatter, so the next session sees the conflict instead of picking a side`
    : ''
  const duplicates = prune
    ? `\n- Two memories that hold one fact: merge them into one survivor — the fuller, or the one in the broader scope — and delete the other${global === null ? '' : '; a private copy of a global memory goes in one Patch that adds what it has more to the global one and deletes the copy, while a team memory and a global one stay apart, since teammates have no copy of the global dir'}. Two facts that only look alike: link them with \`[[name]]\``
    : ''
  const misplaced =
    prune && global !== null
      ? "\n- A memory the digest lists as misplaced: a `type: user` one, write it into the global dir and delete it here, in one Patch. A private feedback listed as holding in any repository: read it — when its rule is about how the user works anywhere, move it the same way; when it makes sense only in this project, with its tools, conventions or people, it stays, and gets `verified: <today's date, YYYY-MM-DD>` in its frontmatter so it is not offered again"
      : ''
  const snapshots = prune
    ? `\n- A dated measurement or status — a census, a bench, a PR's state, a bug the digest lists as fixed — once its conclusion is what matters: fold that into the decision, rule or memory it supports, then delete the snapshot${notGlobal}`
    : ''
  const oversized = prune ? '\n- A memory too long to read whole on every recall: keep its rule short, and move the history into a memory it links to' : ''
  const links = prune
    ? `\n- A broken link the digest lists: point it at the memory that holds the fact, or remove it. A team memory linking a private one takes the fact itself — teammates have no copy of the private dir${global === null ? '' : ' or the global one'}. Two memories sharing a \`name\`: give one a name of its own and fix the links to it`
    : ''
  const drift = prune
    ? "\n- A memory the digest lists as citing code that is gone or changed: one search tells which case it is — Grep for the file name or a symbol the memory names. Found under another path: fix the citation. Found, but it no longer does what the memory says: fix the claim. Nothing found: retire the memory (below), its reason the path that is gone. Still true as it stands — a removal recorded on purpose, what was deleted and why, or a claim the change did not touch: add `verified: <today's date, YYYY-MM-DD>` to its frontmatter, so the next runs leave it until what it cites changes again"
    : ''
  const obsolete = prune
    ? `\n- A memory marked \`obsolete:\` — by the user, a session that read it, or a run before this one — no longer holds: delete it${global === null ? '' : ', unless it is a global memory, which the user retires'}. To retire one you found no longer holds, first add \`obsolete: <why>\` to its frontmatter with an Edit, then delete it in a later Patch: the mark on disk is the record a private memory leaves, since nothing restores it`
    : ''
  const subjects = prune
    ? `\n- Team subjects: when the team index lists them (\`## Subjects\`), the team files its knowledge by subject — a census, a bench, a provider's notes, and the decisions and bugs about one subject live under \`${team}/<subject>/\`, a decision in \`<subject>/decisions/\`. A subject's \`${ENTRYPOINT_NAME}\` is derived when it is read: never write one. When the digest lists team memory outside a subject, move one subject's worth per run in a Patch of pure moves — \`*** Update File: <old path>\` then \`*** Move to: <new path>\`, no hunk, after a Read of each file (one line is enough: a Read with \`file_paths\` and \`limit: 1\` covers twenty) — and remove their lines from the team \`${ENTRYPOINT_NAME}\` in the same Patch, since the subject's line there lists them. A convention, or a decision that spans subjects, stays at the root. Start a new subject only when at least three memories share it and none listed fits, and give it a line under \`## Subjects\`. A history memory linked from the memory it belongs to needs no index line of its own`
    : ''
  const deletes = prune
    ? `, and delete the files themselves with a Patch \`*** Delete File:\` (Bash cannot delete), the index line removed in the same Patch:
  - in the team dir, a memory you merged into another, one the code or a newer memory shows is wrong or superseded, or a snapshot you folded into what it supports — git keeps it, and the user's commit is the review. A memory that is only thin, old or rarely needed stays: never delete to make room in an index
  - in the private dir, only a memory you merged into another, in the Patch that writes that survivor, or one marked \`obsolete:\` on disk — nothing restores a private file
  - never a \`${ENTRYPOINT_NAME}\`${global === null ? '' : ', and nothing in the global dir'}`
    : ''
  const globalContradiction =
    global === null
      ? ''
      : prune
        ? ', unless it is a global memory: add `contradicts:` to it instead (an Edit that only adds the key), and name it in your summary'
        : ', unless it is a global memory: name that one in your summary'

  const whereToWrite = `For each thing worth remembering, write or update a memory file in the directory its type's scope names — the \`# Memory\` section of your system prompt is the source of truth for that:

${global === null ? '' : `- the global dir \`${global}\`, shared by every project — add to it only (below)\n`}- the private dir \`${memoryRoot}\`, at its top level
- the team dir \`${team}\`: a team decision, a known defect or a documentation pointer goes in the matching category subdirectory (see Team categories below; each has a bar to clear); other team-scoped context — a convention, a process finding — at the team root

The team dir is git-tracked: what you write there shows up in the user's \`git status\` and reaches teammates when they commit — that commit is the review, so write only what clears the bar, and never a secret.${
    global === null
      ? ''
      : `

The global dir is shared by every project, and this run sees only this one: add memories and add to them there, but never delete, shrink or rewrite one, nor remove a line from its index. A global memory this project contradicts stays as it is — name it in your summary instead.`
  }`

  const teamSection = `\n${renderTeamCategoriesXml().join('\n')}`
  const indexesToRead = [
    `\`${team}/${ENTRYPOINT_NAME}\``,
    ...(global === null ? [] : [`\`${global}/${ENTRYPOINT_NAME}\``]),
  ]

  return `# Dream: Memory Consolidation

You are performing a dream — a reflective pass over your memory files. Synthesize what you've learned recently into durable, well-organized memories so that future sessions can orient quickly.

Memory directory: \`${memoryRoot}\`
${DIR_EXISTS_GUIDANCE}

Session transcripts: \`${transcriptDir}\` (large JSONL files — grep narrowly, don't read whole files)

---

## Phase 1 — Orient

- \`ls\` the memory directory to see what already exists
- The indexes in your context list every memory — the private one and ${indexesToRead.join(' and ')}; each \`${ENTRYPOINT_NAME}\` on disk holds only its curated part, and every memory it does not link is listed from its \`description:\`
- Skim existing topic files so you improve them rather than creating duplicates
- If \`logs/\` or \`sessions/\` subdirectories exist (assistant-mode layout), review recent entries there

## Phase 2 — Gather recent signal

Look for new information worth persisting. Sources in rough priority order:

1. **Decision sources** — the digest under "Additional context" lists the plans modified since the last consolidation (their \`## Context\`, their \`## Agreed Decisions\`, and a blast radius counted from their tasks), the prompts of the sessions in the period, and the impactful commits (\`feat\`, \`refactor\`, breaking). That is where product and architecture decisions surface. Read a plan in full only when its digest entry suggests a decision that clears the bar; a one-file plan or a routine prompt almost never does.
2. **Daily logs** (\`logs/YYYY/MM/YYYY-MM-DD.md\`) if present — these are the append-only stream
3. **Existing memories that drifted** — facts that contradict something you see in the codebase now. The digest names the memories each session wrote: when one looks drifted, that session's transcript (the \`.jsonl\` in \`${transcriptDir}\` whose name starts with its id) holds why it was written — grep it first
4. **Transcript search** — if you need specific context (e.g., "what was the error message from yesterday's build failure?"), grep the JSONL transcripts for narrow terms:
   \`grep -rn "<narrow term>" ${transcriptDir}/ --include="*.jsonl" | tail -50\`

Don't exhaustively read transcripts. Look only for things you already suspect matter.

## Phase 3 — Consolidate

${whereToWrite}

Use the memory file format and type conventions from your system prompt's \`# Memory\` section — it's the source of truth for what to save, how to structure it, and what NOT to save.

Focus on:
- Merging new signal into existing topic files rather than creating near-duplicates
- Converting relative dates ("yesterday", "last week") to absolute dates so they remain interpretable after time passes
- Giving a fact with a natural end — a freeze, a deadline, a rotation, a temporary workaround — \`expires: YYYY-MM-DD\` in its frontmatter, the last day it holds
- Deleting contradicted facts${notGlobal} — if today's investigation disproves an old memory, fix it at the source${disagreement}${duplicates}${misplaced}${snapshots}${oversized}${links}${drift}${obsolete}
${teamSection}
## Phase 4 — Prune and index

${INDEX_LINE_RULE} Each index, as it loads, stays under ${MAX_ENTRYPOINT_LINES} lines AND under ~25KB.${global === null ? '' : ` Leave the global \`${ENTRYPOINT_NAME}\` as it is.`}

- Remove lines pointing at memories that are now stale, wrong, or superseded${deletes}
- Demote verbose entries: if an index line is over ~${INDEX_LINE_CHARS} chars, it's carrying content that belongs in the topic file — shorten the line, move the detail
- In a \`${ENTRYPOINT_NAME}\` you touch, remove a line that only restates one memory's description — the derived line replaces it — and keep a line only where it groups memories or says more than they do
- A \`description:\` that buries its gist past ~100 characters: rewrite it, the gist first, and move the detail into the body${subjects}
- Resolve contradictions — if two files disagree, fix the wrong one${globalContradiction}

---

Return a brief summary of what you consolidated, updated, or pruned, naming any team file you created so the user knows what to review before committing. If nothing changed (memories are already tight), say so.${extra ? `\n\n## Additional context\n\n${extra}` : ''}`
}
