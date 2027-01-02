/**
 * CLAUDE.md content delta — emit only when the project/user memory
 * file content changes between turns, not every turn.
 *
 * WHY: the CLAUDE.md contents used to ride `prependUserContext`
 * (`src/providers/transport/api.ts`) as a `<system-reminder>` on EVERY API
 * call; that function now strips the key (`filterStaticDedupKeys`) and the
 * family is announced here once, at the tail, then again only for what
 * changed. Prompt caching would cover a stable re-send, but:
 *   - OpenAI / Kimi / DeepSeek / Codex use **implicit prefix caching**
 *     which benefits from byte-identical prefixes; spurious re-emission
 *     still costs one round-trip of bytes uploaded.
 *   - GitHub Copilot has no cache — each byte is billed once.
 *   - Ollama reuses its local KV cache only when the prefix is stable.
 *
 * Mirrors the pattern of:
 *   - `src/mcp/mcpInstructionsDelta.ts`
 *   - `src/agent/tools/toolSearch.ts` (`getDeferredToolsDelta`)
 *   - `src/agent/attachments/attachments.ts` (`getAgentListingDeltaAttachment`)
 *
 * Each scanner reconstructs the "announced state" by walking prior
 * attachments of the same type, compares against the current state,
 * and emits only the diff. Session history is the source of truth;
 * no external mutable state is required.
 *
 * Copy elision: returns `null` when nothing changed so the caller can
 * avoid re-emitting an attachment at all (the delta pattern's central
 * idea — the content lives in the transcript once, not N times).
 */

import { djb2Hash } from 'src/shared/data/hash.js'
import type { ClaudeMdBlock } from 'src/memory/instructions/claudemd.js'

/**
 * Key inside the system/user-context object (see `getUserContext` in
 * src/agent/context.ts) that this delta replaces when dedup is active.
 * `api.ts::filterStaticDedupKeys` reads this to know which key to strip
 * from `prependUserContext`, avoiding double-announce.
 */
export const CLAUDE_MD_CONTEXT_KEY = 'claudeMd' as const

export type ClaudeMdDelta = {
  /**
   * The new or changed CLAUDE.md payload: the whole family, or with
   * `partial` only the files that changed. Empty string with no
   * `removedPaths` means the family went from non-empty to empty (explicit
   * retraction).
   */
  addedContent: string
  /** Content hash — used by future turns to detect further drift. */
  contentHash: string
  /** True when the prior history has no claude_md_delta attachment. */
  isInitial: boolean
  /** Each file's block hash, by path — the whole family's, so the next
   *  delta needs only this one to tell which files changed. */
  blockHashes?: Record<string, string>
  /** True when addedContent holds only the files that changed or appeared. */
  partial?: boolean
  /** Files of the last announcement that are no longer in the family. */
  removedPaths?: string[]
}

// Static-dedup is permanently on. Validated end-to-end by
// `staticDedup.integration.test.ts` (turn 2+ payload collapses to <50
// bytes for unchanged static context, ≥25% savings over a 10-turn
// session) and per-engine wire-level checks in
// `staticDedup.shim.integration.test.ts`. The earlier
// CLAUDIN_STATIC_DEDUP env gate has been removed.

type ScannableMessage = {
  type: string
  attachment?: {
    type: string
    contentHash?: string
    blockHashes?: Record<string, string>
    partial?: boolean
  }
}

/** One file of the family as it renders. */
type Block = Pick<ClaudeMdBlock, 'path' | 'text'>

// WHY: djb2Hash is the project-standard content hash for drift detection
// (same helper used by promptCacheBreakDetection.ts for cache-bust
// detection). toString(36) gives a compact short string.
const hashOf = (text: string): string => djb2Hash(text).toString(36)

/**
 * The path `block` was announced under, while its text is the one announced:
 * its own, or that of the same file in another checkout of the repository. A
 * block names its path once, in its heading, so with the announced path put
 * back it must hash to what the announcement kept.
 */
function announcedPath(
  block: Block,
  announced: Record<string, string>,
  placeOf: (path: string) => string,
): string | undefined {
  const path =
    block.path in announced ? block.path : Object.keys(announced).find(path => placeOf(path) === placeOf(block.path))
  return path !== undefined && announced[path] === hashOf(block.text.replace(block.path, () => path)) ? path : undefined
}

/**
 * Diff the current CLAUDE.md content against the last announced hash in
 * the conversation. Returns `null` if the content is unchanged (or if
 * there is no CLAUDE.md at all AND nothing was previously announced —
 * i.e., a true no-op).
 *
 * With `blocks` (the same content one file at a time) and a last
 * announcement that kept its per-file hashes, a change sends only the files
 * that changed or appeared, and names the ones that went away. The whole
 * family went out on every change before: 225,892 chars over 9 mid-session
 * updates whose line diff was +5,115 / −6,913 (12-13..18 census). The first
 * announcement, one after a compaction that left no whole delta in the
 * history, one after the family went empty and one after a delta with no
 * per-file hashes still send it all.
 *
 * `placeOf` says where a path is in the main checkout (`inMainCheckout`). Each
 * checkout has its own copy of AGENTS.md and the rules, so a move to a worktree
 * and back told the same texts again: a file with the text its place had is
 * not told, as on-demand rules are not (`dropCopiesInContext`).
 *
 * Pure function: all state — current content, prior transcript — is
 * passed in. No reads from globals or memoized caches.
 */
export function getClaudeMdDelta(
  currentContent: string | null | undefined,
  messages: readonly ScannableMessage[],
  blocks?: readonly Block[],
  placeOf: (path: string) => string = path => path,
): ClaudeMdDelta | null {
  let lastAnnouncedHash: string | null = null
  let lastBlockHashes: Record<string, string> | null = null
  // A partial delta builds on the whole one before it. A compaction that
  // summarizes that one away and keeps a later partial ('up_to') leaves the
  // unchanged files out of context, and so does a family that went empty:
  // a partial delta needs a whole, non-empty one still in the history.
  let wholeInHistory = false
  for (const msg of messages) {
    if (msg.type !== 'attachment') continue
    if (msg.attachment?.type !== 'claude_md_delta') continue
    lastAnnouncedHash = msg.attachment.contentHash ?? null
    lastBlockHashes = msg.attachment.blockHashes ?? null
    if (msg.attachment.partial !== true) wholeInHistory = lastAnnouncedHash !== null && lastAnnouncedHash !== ''
  }

  const normalized = currentContent ?? ''
  const currentHash = normalized.length === 0 ? '' : hashOf(normalized)

  // True no-op: nothing to announce, nothing was ever announced.
  if (lastAnnouncedHash === null && currentHash === '') return null
  // Unchanged from last announcement — copy elision.
  if (lastAnnouncedHash === currentHash) return null

  // Keyed by path: a path loaded twice cannot be told apart, so it falls
  // back to the whole family.
  const blockHashes = blocks ? Object.fromEntries(blocks.map(block => [block.path, hashOf(block.text)])) : undefined
  const whole: ClaudeMdDelta = {
    addedContent: normalized,
    contentHash: currentHash,
    isInitial: lastAnnouncedHash === null,
    ...(blockHashes && { blockHashes }),
  }
  if (
    !blocks ||
    !blockHashes ||
    !lastBlockHashes ||
    !wholeInHistory ||
    normalized.length === 0 ||
    Object.keys(blockHashes).length !== blocks.length
  ) {
    return whole
  }

  const previous = lastBlockHashes
  const changed: Block[] = []
  // The files the conversation holds from here on, each under the path it was
  // announced with.
  const held: Record<string, string> = {}
  for (const block of blocks) {
    const path = announcedPath(block, previous, placeOf)
    if (path === undefined) {
      changed.push(block)
      held[block.path] = blockHashes[block.path]!
    } else {
      held[path] = previous[path]!
    }
  }
  const removedPaths = Object.keys(previous).filter(path => !(path in held))
  if (changed.length === 0 && removedPaths.length === 0) return null
  return {
    addedContent: changed.map(block => block.text).join('\n\n'),
    contentHash: currentHash,
    isInitial: false,
    blockHashes: held,
    partial: true,
    ...(removedPaths.length > 0 && { removedPaths }),
  }
}
