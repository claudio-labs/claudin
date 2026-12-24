import chalk, { type ChalkInstance } from 'chalk'
import { supportsHyperlinks } from 'src/terminal/ink/supports-hyperlinks.js'
import { OSC8_START, OSC8_END } from 'src/shared/text/hyperlink.js'
import { hasNerdFontGlyphs } from 'src/terminal/terminalFont.js'
import type { Theme } from 'src/terminal/theme/theme.js'

const SEP = '\uE0B0'         // Powerline right-arrow filled — closes path segment as cap
export const BRANCH_ICON = '\uE725' // Nerd Font devicon git-branch (pairs with PR_ICON)
// Nerd Font md-file_tree. codicon has a `worktree`, but only since Nerd Fonts
// 3.5.0, and an older font draws a box for it; git-merge read as a merge.
export const WORKTREE_ICON = '\u{F0645}'
const COMPARE_ICON = '\uE728' // Nerd Font devicon git-compare — diff-stat against a base branch
const COMMIT_ICON = '\uE729'  // Nerd Font devicon git-commit — diff-stat against HEAD
const TERMINAL_ICON = '\uF489' // Nerd Font octicon terminal — prompt-mode label
const STACK_ICON = '\uF51E' // Nerd Font octicon stack — a PR's place in its stack
const PR_ICON = ''     // Nerd Font octicon git-pull-request
const RGB_REGEX = /^rgb\(\s?(\d+),\s?(\d+),\s?(\d+)\s?\)$/
/** How far the worktree pill's bg moves from the branch bg toward the cwd pill's. */
const WORKTREE_BG_MIX = 0.35

export function resolveBranchBg(theme: Theme): string {
  const raw = theme.messageActionsBackground
  // In light-ansi, messageActionsBackground = 'ansi:white' which equals the
  // terminal default — the segment bg + cap arrows would be invisible.
  // Fall back to theme.inactive (a contrasting gray) for that case.
  return raw === 'ansi:white' || raw === 'ansi:whiteBright' ? theme.inactive : raw
}

/**
 * Background for the PR/MR pill: the theme's neutral-gray panel color, so the
 * pill reads as gray and stands apart from the (slightly blue) branch pill.
 * Same ansi:white guard as resolveBranchBg.
 */
export function resolvePrBg(theme: Theme): string {
  const raw = theme.userMessageBackground
  return raw === 'ansi:white' || raw === 'ansi:whiteBright' ? theme.inactive : raw
}

/**
 * Background for the worktree pill, which sits between the vibrant cwd pill
 * and the dark branch pill: a step from the branch bg toward the cwd bg, so the
 * three read as one descending run. Named ansi colors can't be mixed — those
 * themes get selectionBg, which differs from the branch bg in every ansi palette.
 */
export function resolveWorktreeBg(theme: Theme): string {
  return mixRgb(resolveBranchBg(theme), theme.suggestion, WORKTREE_BG_MIX) ?? theme.selectionBg
}

function mixRgb(from: string, to: string, t: number): string | null {
  const a = RGB_REGEX.exec(from)
  const b = RGB_REGEX.exec(to)
  if (!a || !b) return null
  const channel = (i: number) => Math.round(+a[i] + (+b[i] - +a[i]) * t)
  return `rgb(${channel(1)},${channel(2)},${channel(3)})`
}

/**
 * Compose a theme Color string (rgb/hex/ansi:/ansi256) onto a chalk instance,
 * returning a new chalk instance. Unlike colorize() in ink/colorize.ts, this
 * returns a ChalkInstance (not a string), so fg and bg can be composed together
 * on the same chalk call — which is required for Powerline separator characters.
 */
function applyColor(c: ChalkInstance, raw: string, type: 'fg' | 'bg'): ChalkInstance {
  if (raw.startsWith('ansi:')) {
    const name = raw.slice(5)
    const styles = c as unknown as Record<string, ChalkInstance | undefined>
    if (type === 'fg') return styles[name] ?? c
    const bgName = `bg${name[0]!.toUpperCase()}${name.slice(1)}`
    return styles[bgName] ?? c
  }
  if (raw.startsWith('#')) {
    return type === 'fg' ? c.hex(raw) : c.bgHex(raw)
  }
  if (raw.startsWith('ansi256(')) {
    const n = parseInt(raw.slice(8))
    return type === 'fg' ? c.ansi256(n) : c.bgAnsi256(n)
  }
  const rgb = RGB_REGEX.exec(raw)
  if (rgb) {
    const [r, g, b] = [+rgb[1], +rgb[2], +rgb[3]]
    return type === 'fg' ? c.rgb(r, g, b) : c.bgRgb(r, g, b)
  }
  return c
}

/**
 * Builds a Powerline-style ANSI string for use as borderText content.
 *
 *   [suggestion bg, bold inverseText: ~/path ][►][faint bg, inactive: ⎇ branch (↑N) ][►]
 *
 * Path: vibrant suggestion bg with dark bold text.
 * Branch: very faint messageActionsBackground with muted inactive text.
 * Colors are resolved from the active Claudin theme.
 */
export function buildBranchBorderSegment(
  displayCwd: string,
  branch: string,
  ahead: number,
  behind: number,
  theme: Theme,
): string {
  if (!hasNerdFontGlyphs()) {
    return buildPlainBranchBorderSegment(displayCwd, branch, ahead, behind, theme)
  }
  const cwdBg = theme.suggestion              // vibrant bg for path
  // In light-ansi, messageActionsBackground = 'ansi:white' which equals the
  // terminal default — the entire branch segment (bg + cap arrow) would be
  // invisible. Fall back to theme.inactive (a contrasting gray) for that case.
  const rawBranchBg = theme.messageActionsBackground
  const branchBg =
    rawBranchBg === 'ansi:white' || rawBranchBg === 'ansi:whiteBright'
      ? theme.inactive
      : rawBranchBg
  const cwdFg = theme.inverseText             // dark bold text on path
  const branchFg = theme.suggestion           // theme blue on branch (same as path bg — cohesive)

  const cwdChalk = applyColor(applyColor(chalk, cwdBg, 'bg'), cwdFg, 'fg').bold
  const sepChalk = applyColor(applyColor(chalk, cwdBg, 'fg'), branchBg, 'bg')
  const branchChalk = applyColor(applyColor(chalk, branchBg, 'bg'), branchFg, 'fg')
  const endChalk = applyColor(chalk, branchBg, 'fg')
  const cwdEndChalk = applyColor(chalk, cwdBg, 'fg')

  let seg = cwdChalk(` ${displayCwd} `)

  if (branch) {
    seg += sepChalk(SEP)
    seg += branchChalk(` ${BRANCH_ICON} ${branch}`)
    if (ahead > 0 || behind > 0) {
      seg += branchChalk(' (')
      if (ahead > 0) seg += applyColor(applyColor(chalk, branchBg, 'bg'), theme.success, 'fg')(`↑${ahead}`)
      if (ahead > 0 && behind > 0) seg += branchChalk(' ')
      if (behind > 0) seg += applyColor(applyColor(chalk, branchBg, 'bg'), theme.warning, 'fg')(`↓${behind}`)
      seg += branchChalk(')')
    }
    seg += branchChalk(' ')
    seg += endChalk(SEP)
  } else {
    seg += cwdEndChalk(SEP)
  }

  return seg
}

/**
 * Standalone cwd Powerline pill: `[◄ ~/path ►]`. Same colours as the cwd half
 * of `buildBranchBorderSegment`; caps on both sides so it can sit anywhere on
 * a border (start, end, or adjacent to other pills).
 */
export function buildCwdPill(displayCwd: string, theme: Theme, nextBg?: string): string {
  if (!hasNerdFontGlyphs()) {
    const fg = applyColor(chalk, theme.suggestion, 'fg').bold
    return `[ ${fg(displayCwd)} ]`
  }
  const cwdBg = theme.suggestion
  const cwdFg = theme.inverseText
  const cwdChalk = applyColor(applyColor(chalk, cwdBg, 'bg'), cwdFg, 'fg').bold
  // Trailing arrow: when another pill follows, paint it over the next pill's
  // background so the two segments join seamlessly (no terminal-bg gap);
  // otherwise render the arrow over the default terminal bg.
  const capChalk = nextBg
    ? applyColor(applyColor(chalk, nextBg, 'bg'), cwdBg, 'fg')
    : applyColor(chalk, cwdBg, 'fg')
  // Square (flat) left edge — start the colored block directly; pointed
  // (arrow) right edge.
  return cwdChalk(` ${displayCwd} `) + capChalk(SEP)
}

/**
 * Worktree Powerline pill: `[ <tree icon> name ►]`, placed between the cwd and branch
 * pills when the cwd is a linked worktree.
 */
export function buildWorktreePill(name: string, theme: Theme, nextBg?: string): string {
  if (!name) return ''
  if (!hasNerdFontGlyphs()) {
    const label = applyColor(chalk, theme.inactive, 'fg')('worktree')
    return `[ ${label} ${applyColor(chalk, theme.suggestion, 'fg')(name)} ]`
  }
  const bg = resolveWorktreeBg(theme)
  const text = applyColor(applyColor(chalk, bg, 'bg'), theme.text, 'fg')
  // Trailing arrow: when another pill follows, paint it over the next pill's
  // background so the two segments join seamlessly (no terminal-bg gap);
  // otherwise render the arrow over the default terminal bg.
  const cap = nextBg
    ? applyColor(applyColor(chalk, nextBg, 'bg'), bg, 'fg')
    : applyColor(chalk, bg, 'fg')
  return text(` ${WORKTREE_ICON} ${name} `) + cap(SEP)
}

/**
 * Provider pill — vibrant palette (suggestion blue bg, dark bold text) so it
 * stands out as the leading segment of the row.
 */
export function buildProviderPill(label: string, theme: Theme, nextBg?: string): string {
  if (!label) return ''
  if (!hasNerdFontGlyphs()) {
    const fg = applyColor(chalk, theme.suggestion, 'fg').bold
    return `[ ${fg(label.trim())} ]`
  }
  const bg = theme.suggestion
  const fg = theme.inverseText
  const text = applyColor(applyColor(chalk, bg, 'bg'), fg, 'fg').bold
  // Trailing arrow: when another pill follows, paint it over the next pill's
  // background so the two segments join seamlessly (no terminal-bg gap);
  // otherwise render the arrow over the default terminal bg.
  const cap = nextBg
    ? applyColor(applyColor(chalk, nextBg, 'bg'), bg, 'fg')
    : applyColor(chalk, bg, 'fg')
  // Square (flat) left edge — start the colored block directly with a padding
  // space instead of the rounded left cap; pointed (arrow) right edge.
  return text(` ${label}`) + cap(SEP)
}

/**
 * Model pill — muted branch-style palette (azul cinza) so it reads as the
 * secondary segment next to the vibrant provider pill.
 */
export function buildModelPill(label: string, theme: Theme, nextBg?: string): string {
  if (!label) return ''
  if (!hasNerdFontGlyphs()) {
    const fg = applyColor(chalk, theme.suggestion, 'fg')
    return `[ ${fg(label.trim())} ]`
  }
  const bg = resolveBranchBg(theme)
  const fg = theme.suggestion
  const text = applyColor(applyColor(chalk, bg, 'bg'), fg, 'fg')
  // Trailing arrow: when another pill follows, paint it over the next pill's
  // background so the two segments join seamlessly (no terminal-bg gap);
  // otherwise render the arrow over the default terminal bg.
  const cap = nextBg
    ? applyColor(applyColor(chalk, nextBg, 'bg'), bg, 'fg')
    : applyColor(chalk, bg, 'fg')
  // Square (flat) left edge + pointed (arrow) right edge, matching the provider pill.
  return text(` ${label}`) + cap(SEP)
}

/**
 * Effort pill — standalone Powerline segment for the model-thinking indicator
 * (e.g. `● high`). The `bg` is a resolved theme color string chosen per effort
 * level by the caller (traffic-light: gray/amber/red/blue), so the level pops at
 * a glance. Bold inverseText for legibility on the colored block.
 */
export function buildEffortPill(label: string, bg: string, theme: Theme): string {
  if (!label) return ''
  if (!hasNerdFontGlyphs()) {
    return `[ ${label} ]`
  }
  const text = applyColor(applyColor(chalk, bg, 'bg'), theme.inverseText, 'fg').bold
  const cap = applyColor(chalk, bg, 'fg')
  // Square (flat) left edge + pointed (arrow) right edge, matching the other pills.
  return text(` ${label} `) + cap(SEP)
}

export interface DiffStatSegment {
  /** ANSI-styled segment, ready to drop into a rule. */
  text: string
  /** Rendered cell width of `text` — callers size the rule fill with this. */
  width: number
}

export interface DiffCount {
  added: number
  removed: number
}

export interface DiffStatInput {
  /** This session's write-tool churn. Last resort — used outside a git repo. */
  session: DiffCount
  /** Working tree vs HEAD, labelled `HEAD`. */
  uncommitted?: DiffCount | null
  /** Branch vs its base, labelled with that base's name (e.g. `main`). */
  branch?: (DiffCount & { base: string }) | null
}

/** Cells in the GitHub-style add/remove proportion bar. */
const DIFF_BAR_CELLS = 4
// U+25A0 rather than a full block: the block fills its whole cell, so four of
// them fuse into one chunky rectangle. The small square leaves the cell's own
// padding around it, which reads as four separate cells.
const BAR_CELL = '■'

/**
 * GitHub-style proportion bar: the added share in green, the rest in red, over
 * a fixed four cells. Deliberately not forcing a minimum cell per side — that
 * would draw a 157/6 split as a quarter deletions; the `-6` next to the bar is
 * what carries a small side. Nerd-Font-gated like the Powerline pills, so
 * plain terminals get the numbers only.
 */
function buildDiffBar(
  added: number,
  removed: number,
  addedChalk: ChalkInstance,
  removedChalk: ChalkInstance,
): string {
  if (!hasNerdFontGlyphs()) return ''
  const total = added + removed
  if (total <= 0) return ''
  const green = Math.round((added / total) * DIFF_BAR_CELLS)
  return addedChalk(BAR_CELL.repeat(green)) + removedChalk(BAR_CELL.repeat(DIFF_BAR_CELLS - green))
}

/**
 * Diff-stat segment for the prompt's top rule:
 *
 *   `[ main +552 -5 ■■■■ ]`
 *
 * One number, not three. The three available scopes nest — the session's churn
 * is part of what is uncommitted, which is part of what the branch carries —
 * so showing them side by side spent three times the width restating the same
 * work at different zoom levels. The widest scope that applies wins, and the
 * bar closes the segment describing the numbers actually shown.
 *
 * Priority: branch over its base, else working tree vs HEAD, else the session.
 * The label names the ref the numbers are measured against, which is cheaper
 * to read than an icon and cannot render as tofu; the session has no label
 * because there is no ref to name.
 *
 * Under a Nerd Font it is a Powerline pill on the branch pill's background
 * instead — ` <icon> main +552 -5 ■■■■ ►`, git-compare for a base branch and
 * git-commit for HEAD — matching the pills in the footer and the mode label
 * that shares the rule (`buildModeRuleLead`).
 *
 * Returns null when the segment would not fit `maxWidth`, so a narrow terminal
 * keeps a plain border rather than a wrapped rule, and when the chosen scope
 * has nothing to report.
 */
export function buildDiffStatSegment(
  input: DiffStatInput,
  theme: Theme,
  maxWidth = Number.POSITIVE_INFINITY,
): DiffStatSegment | null {
  // Every run of the pill, the spaces included, is painted on its background.
  const pillBg = hasNerdFontGlyphs() ? resolveBranchBg(theme) : null
  const base = pillBg ? applyColor(chalk, pillBg, 'bg') : chalk
  const addedChalk = applyColor(base, theme.success, 'fg')
  const removedChalk = applyColor(base, theme.error, 'fg')
  const mutedChalk = applyColor(base, theme.inactive, 'fg')

  const branch = input.branch
  const chosen: { count: DiffCount; ref?: string; icon?: string } = branch
    ? { count: branch, ref: branch.base, icon: COMPARE_ICON }
    : input.uncommitted
      ? { count: input.uncommitted, ref: 'HEAD', icon: COMMIT_ICON }
      : { count: input.session }
  const { count, ref, icon } = chosen
  // No fall-through to a narrower scope: a clean tree on the base branch is
  // nothing to report, and reviving the session counter there would show
  // numbers git has already absorbed into a commit.
  if (count.added <= 0 && count.removed <= 0) return null

  const parts: string[] = []
  let width = 0
  if (ref) {
    const label = pillBg ? `${icon} ${ref}` : ref
    parts.push(mutedChalk(label))
    width += label.length
  }
  if (count.added > 0) {
    const label = `+${count.added}`
    parts.push(addedChalk(label))
    width += label.length
  }
  if (count.removed > 0) {
    const label = `-${count.removed}`
    parts.push(removedChalk(label))
    width += label.length
  }
  const bar = buildDiffBar(count.added, count.removed, addedChalk, removedChalk)
  if (bar) {
    parts.push(bar)
    width += DIFF_BAR_CELLS
  }

  if (pillBg) {
    // space + parts (single-space joins) + space + arrow cap
    const total = width + parts.length - 1 + 3
    if (total > maxWidth) return null
    const pad = base(' ')
    return { text: pad + parts.join(pad) + pad + applyColor(chalk, pillBg, 'fg')(SEP), width: total }
  }
  // `[` + space + parts (single-space joins) + space + `]`
  const total = width + parts.length - 1 + 4
  if (total > maxWidth) return null
  return { text: `${mutedChalk('[')} ${parts.join(' ')} ${mutedChalk(']')}`, width: total }
}

/**
 * The prompt-mode label that leads the top rule (`bash mode`). Under a Nerd
 * Font it is a Powerline pill on the mode's colour, flush with the left edge
 * like the provider pill in the footer; otherwise the bracketed `──[ label ]`
 * in that colour. Pre-styled, so the rule renders it outside its own coloured
 * Text rather than letting that colour wrap the pill.
 */
export function buildModeRuleLead(label: string, color: string, theme: Theme): DiffStatSegment {
  if (!hasNerdFontGlyphs()) {
    const text = `──[ ${label} ]`
    return { text: applyColor(chalk, color, 'fg')(text), width: text.length }
  }
  // space + icon + space + label + space + arrow cap
  return { text: buildEffortPill(`${TERMINAL_ICON} ${label}`, color, theme), width: label.length + 5 }
}

/**
 * Standalone branch Powerline pill: `[◄ ⎇ branch (↑N ↓M) ►]`. Caps on both
 * sides so it can be placed independently of the cwd pill (e.g. on the
 * top-right border of the prompt input).
 */
export function buildBranchPill(
  branch: string,
  ahead: number,
  behind: number,
  theme: Theme,
  nextBg?: string,
  /** `branch` also names the worktree it is checked out in: one pill for both. */
  isWorktree = false,
): string {
  if (!branch) return ''
  if (!hasNerdFontGlyphs()) {
    const fg = applyColor(chalk, theme.suggestion, 'fg')
    let inner = (isWorktree ? `${applyColor(chalk, theme.inactive, 'fg')('worktree')} ` : '') + fg(branch)
    if (ahead > 0 || behind > 0) {
      inner += ' ('
      if (ahead > 0) inner += applyColor(chalk, theme.success, 'fg')(`↑${ahead}`)
      if (ahead > 0 && behind > 0) inner += ' '
      if (behind > 0) inner += applyColor(chalk, theme.warning, 'fg')(`↓${behind}`)
      inner += ')'
    }
    return `[ ${inner} ]`
  }
  const branchBg = resolveBranchBg(theme)
  const branchFg = theme.suggestion
  const branchChalk = applyColor(applyColor(chalk, branchBg, 'bg'), branchFg, 'fg')
  // Trailing arrow: when another pill follows, paint it over the next pill's
  // background so the two segments join seamlessly (no terminal-bg gap);
  // otherwise render the arrow over the default terminal bg.
  const capChalk = nextBg
    ? applyColor(applyColor(chalk, nextBg, 'bg'), branchBg, 'fg')
    : applyColor(chalk, branchBg, 'fg')

  // Square (flat) left edge — start the colored block directly; pointed
  // (arrow) right edge.
  let seg = branchChalk(` ${isWorktree ? WORKTREE_ICON : BRANCH_ICON} ${branch}`)
  if (ahead > 0 || behind > 0) {
    seg += branchChalk(' (')
    if (ahead > 0)
      seg += applyColor(applyColor(chalk, branchBg, 'bg'), theme.success, 'fg')(`↑${ahead}`)
    if (ahead > 0 && behind > 0) seg += branchChalk(' ')
    if (behind > 0)
      seg += applyColor(applyColor(chalk, branchBg, 'bg'), theme.warning, 'fg')(`↓${behind}`)
    seg += branchChalk(')')
  }
  seg += branchChalk(' ')
  seg += capChalk(SEP)
  return seg
}

export type PrPillState =
  | 'approved'
  | 'changes_requested'
  | 'pending'
  | 'merged'
  | 'draft'
  | 'closed'
  | null
  | undefined

/**
 * Wrap already-styled text in an OSC 8 hyperlink so clicking it opens `url`,
 * when the terminal supports it. Done manually (not via createHyperlink) to
 * keep the caller's existing color instead of forcing blue.
 */
function linkify(text: string, url: string | undefined): string {
  if (!url || !supportsHyperlinks()) return text
  return `${OSC8_START}${url}${OSC8_END}${text}${OSC8_START}${OSC8_END}`
}

/** A pull request's place in its stack: `2/4`, 1 being the bottom. */
export type StackPlace = {
  position: number
  size: number
  /** The branch below has commits this one lacks. */
  needsRebase: boolean
}

/**
 * Standalone PR/MR Powerline pill: `[◄ PR #n ►]`. Shares the branch pill's
 * background for visual cohesion; the `#n` is coloured by review state. The
 * `labelText` varies by host ("PR" for GitHub/Gitea, "MR" for GitLab). When a
 * `url` is given, the `#n` becomes a clickable OSC 8 hyperlink.
 *
 * In a stack its place follows, in a pill of its own under a Nerd Font and
 * inside the brackets otherwise, in the warning colour when it needs a rebase.
 */
export function buildPrPill(
  prNumber: number,
  state: PrPillState,
  theme: Theme,
  labelText: 'PR' | 'MR' = 'PR',
  url?: string,
  stack?: StackPlace,
): string {
  const placeText = stack ? `${stack.position}/${stack.size}` : ''
  if (!hasNerdFontGlyphs()) {
    const numberFg =
      state === 'approved'
        ? theme.success
        : state === 'changes_requested'
          ? theme.error
          : state === 'pending'
            ? theme.warning
            : state === 'merged'
              ? theme.merged
              : theme.inactive
    const num = linkify(applyColor(chalk, numberFg, 'fg')(`#${prNumber}`), url)
    const label = applyColor(chalk, theme.inactive, 'fg')(labelText)
    const place = stack
      ? ` ${applyColor(chalk, stack.needsRebase ? theme.warning : theme.inactive, 'fg')(placeText)}`
      : ''
    return `[ ${label} ${num}${place} ]`
  }
  const prBg = resolvePrBg(theme)
  const numberFg =
    state === 'approved'
      ? theme.success
      : state === 'changes_requested'
        ? theme.error
        : state === 'pending'
          ? theme.warning
          : state === 'merged'
            ? theme.merged
            : theme.inactive
  const labelChalk = applyColor(applyColor(chalk, prBg, 'bg'), theme.inactive, 'fg')
  const numChalk = applyColor(applyColor(chalk, prBg, 'bg'), numberFg, 'fg')
  const stackBg = resolveBranchBg(theme)
  const capChalk = stack
    ? applyColor(applyColor(chalk, stackBg, 'bg'), prBg, 'fg')
    : applyColor(chalk, prBg, 'fg')

  // Square (flat) left edge — start the colored block directly; pointed
  // (arrow) right edge.
  const prPill =
    labelChalk(` ${PR_ICON} `) +
    linkify(numChalk(`#${prNumber}`), url) +
    labelChalk(' ') +
    capChalk(SEP)
  if (!stack) return prPill
  const stackFg = stack.needsRebase ? theme.warning : theme.suggestion
  const stackChalk = applyColor(applyColor(chalk, stackBg, 'bg'), stackFg, 'fg')
  return prPill + stackChalk(` ${STACK_ICON} ${placeText} `) + applyColor(chalk, stackBg, 'fg')(SEP)
}

/**
 * Nerd-Font-free fallback for `buildBranchBorderSegment`. Produces
 * `[ ~/path ]  [ branch (↑N ↓M) ]` with the same colour palette but no
 * Powerline caps, branch glyph, or pill background.
 */
function buildPlainBranchBorderSegment(
  displayCwd: string,
  branch: string,
  ahead: number,
  behind: number,
  theme: Theme,
): string {
  const cwdFg = applyColor(chalk, theme.suggestion, 'fg').bold
  let seg = `[ ${cwdFg(displayCwd)} ]`
  if (branch) {
    const branchFg = applyColor(chalk, theme.suggestion, 'fg')
    let inner = branchFg(branch)
    if (ahead > 0 || behind > 0) {
      inner += ' ('
      if (ahead > 0) inner += applyColor(chalk, theme.success, 'fg')(`↑${ahead}`)
      if (ahead > 0 && behind > 0) inner += ' '
      if (behind > 0) inner += applyColor(chalk, theme.warning, 'fg')(`↓${behind}`)
      inner += ')'
    }
    seg += `  [ ${inner} ]`
  }
  return seg
}
