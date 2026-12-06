/**
 * Memory type taxonomy.
 *
 * Memories are constrained to four types capturing context NOT derivable
 * from the current project state. Code patterns, architecture, git history,
 * and file structure are derivable (via grep/git/CLAUDE.md) and should NOT
 * be saved as memories.
 *
 * Where each type goes is TYPE_SCOPES, the one statement of it every prompt
 * and the format guard render from.
 */

import { basename, dirname, isAbsolute, join, relative, sep } from 'path'

export const MEMORY_TYPES = [
  'user',
  'feedback',
  'project',
  'reference',
] as const

export type MemoryType = (typeof MEMORY_TYPES)[number]

/**
 * Parse a raw frontmatter value into a MemoryType.
 * Invalid or missing values return undefined — legacy files without a
 * `type:` field keep working, files with unknown types degrade gracefully.
 */
export function parseMemoryType(raw: unknown): MemoryType | undefined {
  if (typeof raw !== 'string') return undefined
  return MEMORY_TYPES.find(t => t === raw)
}

/**
 * The three team categories — subdirectories of the team dir. The directory
 * IS the category; `type` keeps its four values (decisions and bugs are
 * `project`, docs are `reference`). Every prompt that describes the layout
 * (system prompt, extraction, dream, sort) renders from this table, each at
 * its own density, so the taxonomy is written exactly once.
 *
 * `decisions` carries the bar that keeps it from becoming a plan log: an
 * impact class (structural / functional / rejected) AND a why that lives
 * outside the diff, enforced by a body line that cannot be filled for an
 * implementation choice ("What changes for a teammate").
 */
export type TeamCategory = {
  /** Subdirectory under the team dir; also names the index section. */
  dir: 'decisions' | 'bugs' | 'docs'
  /** The `## Section` heading its index lines go under. */
  section: string
  /** One memory of this category, as the transcript counts it: "4 team bug memories". */
  noun: string
  type: MemoryType
  /** The dense one-liner the system prompt ships every turn. */
  compact: string
  /** The v2 prompt's one-liner (the Anthropic family): the same bar, fewer words. */
  lean: string
  /** Verbose renderings only (extraction, dream, sort). */
  description: string
  whenToSave: string
  whenNotToSave: string
  bodyStructure: string
  paths: string
}

export const TEAM_CATEGORIES: readonly TeamCategory[] = [
  {
    dir: 'decisions',
    section: 'Decisions',
    noun: 'decision',
    type: 'project',
    compact:
      'a product, business or architecture decision that changes what the project does or how it is structured. Only an impactful one: **structural** (where things live, how the system is organized), **functional** (what a feature does for its users — a capability, a default, a policy) or **rejected** (an alternative considered and discarded, with the reason) — and only when the why is not in the diff. Frontmatter adds `scope:` (the feature or slice) and `impact: structural | functional | rejected`; the body leads with **Decision:** / **Why:** / **What changes for a teammate:** / **Rejected:** / **Evidence:** — if "what changes for a teammate" would be empty, it is not a team decision, however firmly it was decided.',
    lean:
      'an impactful structural, functional or rejected decision whose why is not in the diff; frontmatter adds `scope:` and `impact: structural | functional | rejected`, the body leads with **Decision:** / **Why:** / **What changes for a teammate:** / **Rejected:** / **Evidence:** — with nothing for a teammate, it is not a team decision.',
    description:
      'A product, business or architecture decision that changes what the project does or how it is structured: what was decided, why, when (absolute date), what it rules out. It exists so a teammate finds the reasoning before undoing it or re-litigating it.',
    whenToSave:
      'Only when the decision is (a) structural — it changes where things live or how the system is organized: a slice created, removed or moved, a subsystem replaced, two mechanisms unified into one; (b) functional — it changes what a feature does for its users: a capability added or removed, a default flipped, a behavior policy set; or (c) rejected — an alternative that was considered and discarded, with the reason, so nobody re-litigates it. AND both of these hold: someone reading the code in six months would be surprised by it or tempted to undo it, and the why is not in the diff — a measurement, a cost, a user preference, a compliance or incident reason.',
    whenNotToSave:
      'A choice inside one function or file, a name, test scaffolding, anything reversible without consequence, anything the commit message and diff explain on their own, and any decision whose scope you cannot name as a feature or slice. Most decisions in a plan are implementation choices — they do not qualify, however firmly they were agreed.',
    bodyStructure:
      'Frontmatter adds `scope:` (the feature or slice it changes — `memory`, `providers/oauth`, `/diff`) and `impact: structural | functional | rejected`. Body: **Decision:** one sentence · **Why:** the reason outside the diff · **What changes for a teammate:** what they build, review or avoid differently — if this line would be empty, do not write the file · **Rejected:** the alternatives and why · **Evidence:** the plan, PR or session it comes from.',
    paths:
      'Add `paths:` only when the decision is tied to specific files or a directory; most decisions are not.',
  },
  {
    dir: 'bugs',
    section: 'Bugs',
    noun: 'bug',
    type: 'project',
    compact:
      'a known or latent defect deliberately left in place, or a failure mode invisible from the code — with symptom, where it lives, how to reproduce it, and its status with a date.',
    lean: 'a defect deliberately left in place, or a failure mode invisible from the code: symptom, where, repro, dated status.',
    description:
      'A known or latent defect that is deliberately not fixed yet, or a non-obvious failure mode — with how to reproduce it and its status. It exists so the next person to touch that code is warned before they trip on it.',
    whenToSave:
      'When a defect is confirmed but left in place (pinned by a test, out of scope, waiting on a decision), or when a failure mode is real but invisible from the code because it depends on an environment, a timing or a provider quirk. Record the symptom, the reproduction, where it lives, and the status with an absolute date.',
    whenNotToSave:
      'A bug that was fixed in the same session — the fix is in the code and the commit explains it. A hunch that was not reproduced.',
    bodyStructure:
      '**Symptom:** · **Where:** file and function · **Repro:** · **Status:** open / pinned by test X / fixed in #PR, with the date · **Why not fixed:**',
    paths:
      'Add `paths:` with the files the defect lives in — the memory is then attached automatically when one of them is read.',
  },
  {
    dir: 'docs',
    section: 'Docs',
    noun: 'doc',
    type: 'reference',
    compact:
      "where the documentation for a subsystem lives — a design doc, a living spec, a dashboard, a wiki page — and what it holds, so work on that subsystem starts there (`type: reference`).",
    lean: "where a subsystem's documentation lives and what it holds (`type: reference`).",
    description:
      'Where the documentation for a subsystem lives — a design doc, a living spec, an external dashboard, a wiki page — and what it holds. It exists so work on that subsystem starts from the document instead of rediscovering it.',
    whenToSave:
      'When you learn that a subsystem has a document that explains it better than the code does, in or out of the repo, and future work on that subsystem should start there.',
    whenNotToSave:
      'A pointer to something the code already names (a README beside the module, a comment), or to a document that is itself derivable from the code.',
    bodyStructure:
      '**Doc:** path or URL · **Covers:** · **Start here when:** · **Kept in sync by:** who or what',
    paths:
      "Add `paths:` with the subsystem's directory — reading any of its files then brings the pointer along.",
  },
]

/**
 * The category a team memory file sits in — the directory IS the category —
 * or undefined for a file at the team root. Pure: it reads the parent
 * directory's name off the path, not the disk, so a private memdir with a
 * `bugs/` of its own would match too; callers gate on the file's TeamMem
 * type first.
 */
export function teamCategoryForPath(
  filePath: string,
): TeamCategory | undefined {
  const dir = basename(dirname(filePath))
  return TEAM_CATEGORIES.find(category => category.dir === dir)
}

/**
 * The subject a team memory file is filed under — `<team>/<subject>/…`, a
 * subdirectory of the team dir that is not a category — or null for a file
 * at the team root or in a root category. A subject holds everything about
 * itself, its own `decisions/`, `bugs/` and `docs/` included, and its index
 * is derived (derivedIndex.ts). Pure, like teamCategoryForPath.
 */
export function teamSubjectOf(teamRoot: string, filePath: string): string | null {
  const rel = relative(teamRoot, filePath)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  const parts = rel.split(sep)
  if (parts.length < 2) return null
  const subject = parts[0]!
  return TEAM_CATEGORIES.some(category => category.dir === subject) ? null : subject
}

/**
 * Whether `filePath` sits directly in `category`'s directory of the team
 * dir, or of one of its subjects: `<team>/decisions/x.md` or
 * `<team>/<subject>/decisions/x.md`.
 */
export function isInTeamCategory(teamRoot: string, filePath: string, category: TeamCategory): boolean {
  const parent = dirname(filePath)
  if (parent === join(teamRoot, category.dir)) return true
  const subject = teamSubjectOf(teamRoot, filePath)
  return subject !== null && parent === join(teamRoot, subject, category.dir)
}

/**
 * Whether an index lists a memory at `parts`, its path relative to its
 * directory split on the separator: the directory's own files, and in the
 * team dir also a category's, a subject's and a subject category's
 * (derivedIndex.ts). A memory anywhere else is in no index, and with every
 * index derived nothing would ever bring it into context.
 */
export function isListedPlace(team: boolean, parts: readonly string[]): boolean {
  if (parts.length === 1) return true
  if (!team) return false
  const isCategory = (dir: string | undefined) => TEAM_CATEGORIES.some(category => category.dir === dir)
  return parts.length === 2 || (parts.length === 3 && !isCategory(parts[0]) && isCategory(parts[1]))
}

/**
 * One dense line per category, for the system prompt. `teamDir` is shown on
 * the first entry so the model sees the absolute location once.
 */
export function renderTeamCategoriesCompact(teamDir: string): string[] {
  return TEAM_CATEGORIES.map(
    (category, i) =>
      `- \`${i === 0 ? teamDir : ''}${category.dir}/\` — ${category.compact}`,
  )
}

/** The same list with the v2 prompt's one-liners. */
export function renderTeamCategoriesLean(teamDir: string): string[] {
  return TEAM_CATEGORIES.map(
    (category, i) =>
      `- \`${i === 0 ? teamDir : ''}${category.dir}/\` — ${category.lean}`,
  )
}

/**
 * The verbose `## Team categories` section, for the background agents
 * (extraction, dream) and the sort pass, where prompt size matters less
 * and the bar has to be spelled out.
 */
export function renderTeamCategoriesXml(): string[] {
  const lines: string[] = [
    '## Team categories',
    '',
    'Team memory is organized by what a teammate needs to find. Three subdirectories of the team dir carry the product-facing memory; anything else that is team-scoped (a convention, a process finding) stays at the team root.',
    '',
    '<categories>',
  ]
  for (const category of TEAM_CATEGORIES) {
    lines.push(
      '<category>',
      `    <dir>${category.dir}/</dir>`,
      `    <type>${category.type}</type>`,
      `    <description>${category.description}</description>`,
      `    <when_to_save>${category.whenToSave}</when_to_save>`,
      `    <when_not_to_save>${category.whenNotToSave}</when_not_to_save>`,
      `    <body_structure>${category.bodyStructure}</body_structure>`,
      `    <paths>${category.paths}</paths>`,
      '</category>',
    )
  }
  lines.push(
    '</categories>',
    '',
    INDEX_LINE_RULE,
    '',
  )
  return lines
}

/**
 * How a memory reaches its index, said once for every prompt that writes
 * memory: nobody writes an index line, the index derives it from the
 * memory's `description:` (derivedIndex.ts).
 */
/** The cut of a derived index line's description (derivedIndex.ts), and what every prompt asks of a `description:`. */
export const INDEX_DESCRIPTION_CHARS = 100

/** What a curated index line is asked to stay under; past it, the dream shortens it. */
export const INDEX_LINE_CHARS = 150

export const INDEX_LINE_RULE = `No memory needs an index line: each \`MEMORY.md\` lists its memories from their \`description:\`, so write that as one line, the gist first, under ~${INDEX_DESCRIPTION_CHARS} characters. A \`MEMORY.md\` keeps only what is curated — a grouping, a section heading — never a memory's content.`

/**
 * Where each type of memory goes — stated here, and only here. Both system
 * prompts, the extraction and dream forks, /memory sort and the format
 * guard's refusals render their scope text from this table, so no two of
 * them can disagree about it.
 *
 * `global` is what the format guard enforces while the global dir is on:
 * `only` there, `allowed` there or in the project, `never` there.
 */
export type TypeScope = {
  /** The scope clause, global dir on. */
  withGlobal: string
  /** The scope clause, global dir off. */
  withoutGlobal: string
  global: 'only' | 'allowed' | 'never'
}

export const TYPE_SCOPES: Readonly<Record<MemoryType, TypeScope>> = {
  user: {
    withGlobal:
      'always global, the same person in every project; what holds of them only in this project is a private `project` memory',
    withoutGlobal: 'always private',
    global: 'only',
  },
  feedback: {
    withGlobal:
      'global when it would still hold in an unrelated repo, private when it would not or you are unsure, team only for a convention every contributor of the project follows, such as a testing policy',
    withoutGlobal:
      'private by default, team only for a convention every contributor of the project follows, such as a testing policy',
    global: 'allowed',
  },
  project: {
    withGlobal: 'bias toward team, never global',
    withoutGlobal: 'bias toward team',
    global: 'never',
  },
  reference: {
    withGlobal: 'usually team; global only for a personal resource outside any one project',
    withoutGlobal: 'usually team',
    global: 'allowed',
  },
}

export function typeScope(type: MemoryType, hasGlobal: boolean): string {
  return hasGlobal ? TYPE_SCOPES[type].withGlobal : TYPE_SCOPES[type].withoutGlobal
}

/**
 * Where in the team dir a type goes, for the verbose section below — the
 * category subdirectories are a team-dir matter, apart from the scope.
 */
const TEAM_PLACEMENT: Readonly<Partial<Record<MemoryType, string>>> = {
  feedback: 'Team feedback lives at the team root, never in a category subdirectory.',
  project:
    'In team, an impactful decision goes to `decisions/` and a known defect to `bugs/` (see Team categories — each has a bar to clear); other project context stays at the team root.',
  reference:
    'In team, it goes in `docs/` when it points at the documentation for a subsystem (see Team categories), at the team root otherwise.',
}

function scopeTag(type: MemoryType, hasGlobal: boolean): string {
  const placement = TEAM_PLACEMENT[type]
  return `    <scope>${typeScope(type, hasGlobal)}.${placement ? ` ${placement}` : ''}</scope>`
}

/**
 * The verbose `## Types of memory` section, for the background extraction
 * agent, where prompt size matters less than in the system prompt. Each
 * type's <scope> comes from TYPE_SCOPES; the examples name the directory
 * a memory lands in, so the ones that move with the global dir say so.
 */
export function typesSectionCombined(hasGlobal: boolean): readonly string[] {
  const g = (on: string, off: string): string => (hasGlobal ? on : off)
  return [
    '## Types of memory',
    '',
    `There are several discrete types of memory that you can store in your memory system. Each type below declares a <scope>: ${g("`global` (yours and this user's in every project), `private` (this project), `team`, or guidance for choosing between them", '`private`, `team`, or guidance for choosing between the two')}.`,
    '',
    '<types>',
    '<type>',
    '    <name>user</name>',
    scopeTag('user', hasGlobal),
    "    <description>Contain information about the user's role, goals, responsibilities, and knowledge. Great user memories help you tailor your future behavior to the user's preferences and perspective. Your goal in reading and writing these memories is to build up an understanding of who the user is and how you can be most helpful to them specifically. For example, you should collaborate with a senior software engineer differently than a student who is coding for the very first time. Keep in mind, that the aim here is to be helpful to the user. Avoid writing memories about the user that could be viewed as a negative judgement or that are not relevant to the work you're trying to accomplish together.</description>",
    "    <when_to_save>When you learn any details about the user's role, preferences, responsibilities, or knowledge</when_to_save>",
    "    <how_to_use>When your work should be informed by the user's profile or perspective. For example, if the user is asking you to explain a part of the code, you should answer that question in a way that is tailored to the specific details that they will find most valuable or that helps them build their mental model in relation to domain knowledge they already have.</how_to_use>",
    '    <examples>',
    "    user: I'm a data scientist investigating what logging we have in place",
    `    assistant: [saves ${g('global', 'private')} user memory: user is a data scientist, currently focused on observability/logging]`,
    '',
    "    user: I've been writing Go for ten years but this is my first time touching the React side of this repo",
    g(
      "    assistant: [saves global user memory: deep Go expertise, new to React — frame frontend explanations in terms of backend analogues; and private project memory: first time in this repo's frontend]",
      "    assistant: [saves private user memory: deep Go expertise, new to React and this project's frontend — frame frontend explanations in terms of backend analogues]",
    ),
    '    </examples>',
    '</type>',
    '<type>',
    '    <name>feedback</name>',
    scopeTag('feedback', hasGlobal),
    '    <description>Guidance the user has given you about how to approach work — both what to avoid and what to keep doing. These are a very important type of memory to read and write as they allow you to remain coherent and responsive to the way you should approach work in the project. Record from failure AND success: if you only save corrections, you will avoid past mistakes but drift away from approaches the user has already validated, and may grow overly cautious. Before saving a private feedback memory, check that it doesn\'t contradict a team feedback memory — if it does, either don\'t save it or note the override explicitly.</description>',
    '    <when_to_save>Any time the user corrects your approach ("no not that", "don\'t", "stop doing X") OR confirms a non-obvious approach worked ("yes exactly", "perfect, keep doing that", accepting an unusual choice without pushback). Corrections are easy to notice; confirmations are quieter — watch for them. In both cases, save what is applicable to future conversations, especially if surprising or not obvious from the code. Include *why* so you can judge edge cases later.</when_to_save>',
    '    <how_to_use>Let these memories guide your behavior so that the user and other users in the project do not need to offer the same guidance twice.</how_to_use>',
    '    <body_structure>Lead with the rule itself, then a **Why:** line (the reason the user gave — often a past incident or strong preference) and a **How to apply:** line (when/where this guidance kicks in). Knowing *why* lets you judge edge cases instead of blindly following the rule.</body_structure>',
    '    <examples>',
    "    user: don't mock the database in these tests — we got burned last quarter when mocked tests passed but the prod migration failed",
    '    assistant: [saves team feedback memory: integration tests must hit a real database, not mocks. Reason: prior incident where mock/prod divergence masked a broken migration. Team scope: this is a project testing policy, not a personal preference]',
    '',
    '    user: stop summarizing what you just did at the end of every response, I can read the diff',
    g(
      '    assistant: [saves global feedback memory: this user wants terse responses with no trailing summaries. Global: it would hold in an unrelated repo]',
      "    assistant: [saves private feedback memory: this user wants terse responses with no trailing summaries. Private because it's a communication preference, not a project convention]",
    ),
    '',
    "    user: yeah the single bundled PR was the right call here, splitting this one would've just been churn",
    `    assistant: [saves private feedback memory: for refactors in this area, user prefers one bundled PR over many small ones. Confirmed after I chose this approach — a validated judgment call, not a correction${g('. Private, not global: it would not hold in an unrelated repo', '')}]`,
    '    </examples>',
    '</type>',
    '<type>',
    '    <name>project</name>',
    scopeTag('project', hasGlobal),
    '    <description>Information that you learn about ongoing work, goals, initiatives, bugs, or incidents within the project that is not otherwise derivable from the code or git history. Project memories help you understand the broader context and motivation behind the work users are working on within this working directory.</description>',
    '    <when_to_save>When you learn who is doing what, why, or by when. These states change relatively quickly so try to keep your understanding of this up to date. Always convert relative dates in user messages to absolute dates when saving (e.g., "Thursday" → "2026-03-05"), so the memory remains interpretable after time passes.</when_to_save>',
    "    <how_to_use>Use these memories to more fully understand the details and nuance behind the user's request, anticipate coordination issues across users, make better informed suggestions.</how_to_use>",
    '    <body_structure>Lead with the fact or decision, then a **Why:** line (the motivation — often a constraint, deadline, or stakeholder ask) and a **How to apply:** line (how this should shape your suggestions). Project memories decay fast, so the why helps future-you judge whether the memory is still load-bearing.</body_structure>',
    '    <examples>',
    "    user: we're freezing all non-critical merges after Thursday — mobile team is cutting a release branch",
    '    assistant: [saves team project memory: merge freeze begins 2026-03-05 for mobile release cut. Flag any non-critical PR work scheduled after that date]',
    '',
    "    user: the reason we're ripping out the old auth middleware is that legal flagged it for storing session tokens in a way that doesn't meet the new compliance requirements",
    '    assistant: [saves team project memory: auth middleware rewrite is driven by legal/compliance requirements around session token storage, not tech-debt cleanup — scope decisions should favor compliance over ergonomics]',
    '    </examples>',
    '</type>',
    '<type>',
    '    <name>reference</name>',
    scopeTag('reference', hasGlobal),
    '    <description>Stores pointers to where information can be found in external systems. These memories allow you to remember where to look to find up-to-date information outside of the project directory.</description>',
    '    <when_to_save>When you learn about resources in external systems and their purpose. For example, that bugs are tracked in a specific project in Linear or that feedback can be found in a specific Slack channel.</when_to_save>',
    '    <how_to_use>When the user references an external system or information that may be in an external system.</how_to_use>',
    '    <examples>',
    '    user: check the Linear project "INGEST" if you want context on these tickets, that\'s where we track all pipeline bugs',
    '    assistant: [saves team reference memory: pipeline bugs are tracked in Linear project "INGEST"]',
    '',
    "    user: the Grafana board at grafana.internal/d/api-latency is what oncall watches — if you're touching request handling, that's the thing that'll page someone",
    '    assistant: [saves team reference memory: grafana.internal/d/api-latency is the oncall latency dashboard — check it when editing request-path code]',
    '    </examples>',
    '</type>',
    '</types>',
    '',
  ]
}

// Claude Code 2.1.332: what a connector returned belongs in the answer.
export const MCP_OUTPUT_NOT_SAVED_BULLET =
  '- What an MCP server or connector returned: it goes in your answer, and memory takes only a bare pointer to it (a URL, a ticket id). When the user confirms or decides something about it, save that fact or decision, with only as much of the rest as it needs to make sense; a request to save it is not by itself such a decision.'

/**
 * `## What NOT to save in memory` section. Identical across both modes.
 */
export const WHAT_NOT_TO_SAVE_SECTION: readonly string[] = [
  '## What NOT to save in memory',
  '',
  '- Code patterns, conventions, architecture, file paths, or project structure — these can be derived by reading the current project state.',
  '- Git history, recent changes, or who-changed-what — `git log` / `git blame` are authoritative.',
  '- Debugging solutions or fix recipes — the fix is in the code; the commit message has the context.',
  '- Anything already documented in CLAUDE.md files.',
  '- Ephemeral task details: in-progress work, temporary state, current conversation context.',
  // Skip-routine guidance: discard low-signal work at the source rather than
  // compressing it later. A noisy memory costs tokens in every future session
  // (the MEMORY.md index is always loaded). See
  // docs/archive/discovery/claude-mem-insights/structured-extraction.md (technique 2).
  '- Routine work with no surprising outcome: trivial commands that succeeded (installs, builds, status checks), exploratory reads or searches that led to no conclusion, and plain navigation steps. A session can legitimately produce nothing worth saving — memory is for the non-obvious, not a log of activity.',
  MCP_OUTPUT_NOT_SAVED_BULLET,
  '',
  // H2: explicit-save gate. Eval-validated (memory-prompt-iteration case 3,
  // 0/2 → 3/3): prevents "save this week's PR list" → activity-log noise.
  'These exclusions apply even when the user explicitly asks you to save. If they ask you to save a PR list or activity summary, ask what was *surprising* or *non-obvious* about it — that is the part worth keeping.',
]

/**
 * Frontmatter format example with the `type` field.
 *
 * `type` stays at the top level, deliberately. The upstream shape nests it
 * under a `metadata:` key, but memoryScan.ts reads `frontmatter.type`
 * directly (parseMemoryType) — nesting it here would make every newly
 * written memory parse as type-less, dropping the `[type]` tags from recall
 * listings and silently breaking the type filters. The rest of this example
 * follows upstream: kebab-case name slug, recall-oriented description, and
 * the wikilink cue in the body placeholder.
 */
export const MEMORY_FRONTMATTER_EXAMPLE: readonly string[] = [
  '```markdown',
  '---',
  'name: {{short-kebab-case-slug}}',
  'description: {{one-line summary — used to decide relevance during recall, so be specific}}',
  `type: {{${MEMORY_TYPES.join(' | ')}}}`,
  '---',
  '',
  '{{the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].}}',
  '```',
]
