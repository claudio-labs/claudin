/**
 * The memory format guard: what it refuses, what it lets through — the shapes
 * the extraction and dream forks write included — and the notes a write gets.
 *
 * The pure halves take the directories as arguments and carry most of it.
 * The wrappers resolve the session's private and team dirs, and are asserted
 * on both. The call sites are pinned on the source.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  CATEGORY_FIELDS,
  checkMemoryFileFormat,
  checkMemoryFileFormatIn,
  descriptionNoteIn,
  memoryWriteNotes,
  subjectNoteIn,
  type MemoryDirs,
} from 'src/memory/memdir/memoryFormatGuard.js'
import {
  MEMORY_FRONTMATTER_EXAMPLE,
  MEMORY_TYPES,
  type MemoryType,
  TEAM_CATEGORIES,
  TYPE_SCOPES,
} from 'src/memory/memdir/memoryTypes.js'
import { testMemoryDirs } from 'src/memory/memdir/__testutils__/memoryDirs.js'
import { getPrivateMemPath } from 'src/memory/memdir/paths.js'
import { getTeamMemPath } from 'src/memory/memdir/teamMemPaths.js'
import { buildMemoryWriteRules } from 'src/memory/memdir/teamMemPrompts.js'
import { applyPatchMemoryNotes } from 'src/tools/ApplyPatchTool/applyPatch.js'

const AUTO = '/repo/.claudin/memory/'
const TEAM = '/repo/.claudin/memory/team/'
const DIRS: MemoryDirs = testMemoryDirs({ private: AUTO, team: TEAM })
const GLOBAL = '/home/u/.claudin/memory/'
const GDIRS: MemoryDirs = testMemoryDirs({ private: AUTO, team: TEAM, global: GLOBAL })

const PLACEHOLDER_RE = /\{\{[^}]*\}\}/
const FEEDBACK_BODY =
  'Never use default exports — always named exports.\n\n**Why:** the user corrected it on 2026-09-29.\n**How to apply:** export every symbol by name.'
const DECISION_BODY =
  '**Decision:** the disk cache is gone.\n**Why:** it corrupted on NFS.\n**What changes for a teammate:** no cache dir to clear.\n**Rejected:** a file lock — NFS locks are unreliable.\n**Evidence:** the 2026-09-29 session.'

/**
 * A memory as the extraction and dream forks are told to write it: the
 * shared frontmatter template with its placeholders filled, plus the lines a
 * category adds before the closing `---`.
 */
function fromTemplate(type: MemoryType, extra: string[] = [], body = FEEDBACK_BODY): string {
  const lines = MEMORY_FRONTMATTER_EXAMPLE.filter(line => !line.startsWith('```')).map(line => {
    if (line.startsWith('name:')) return line.replace(PLACEHOLDER_RE, 'named-exports-only')
    if (line.startsWith('description:')) return line.replace(PLACEHOLDER_RE, 'this project never uses default exports')
    if (line.startsWith('type:')) return line.replace(PLACEHOLDER_RE, type)
    return line.replace(PLACEHOLDER_RE, body)
  })
  lines.splice(lines.indexOf('---', 1), 0, ...extra)
  return `${lines.join('\n')}\n`
}

const check = (rel: string, content: string) => checkMemoryFileFormatIn(DIRS, `${AUTO}${rel}`, content)
/** A memory whose description is `description`. */
const withDescription = (description: string) => fromTemplate('feedback').replace('this project never uses default exports', description)

describe('checkMemoryFileFormatIn — what it lets through', () => {
  test('the template fills every placeholder', () => {
    expect(fromTemplate('feedback')).not.toContain('{{')
    expect(fromTemplate('feedback')).toStartWith('---\nname: named-exports-only\n')
  })

  test('every type, private or at the team root, as the template writes it', () => {
    for (const type of ['user', 'feedback', 'project', 'reference'] as const) {
      expect(check(`${type}-x.md`, fromTemplate(type))).toBeNull()
      if (type !== 'user') expect(check(`team/${type}-x.md`, fromTemplate(type))).toBeNull()
    }
  })

  test('each team category in the shape its bodyStructure asks for', () => {
    // As the extraction/dream prompts render TEAM_CATEGORIES: a decision adds
    // scope and impact, a bug and a doc usually carry `paths:`.
    expect(
      check('team/decisions/drop-disk-cache.md', fromTemplate('project', ['scope: cache', 'impact: rejected'], DECISION_BODY)),
    ).toBeNull()
    expect(check('team/bugs/nfs-lock.md', fromTemplate('project', ['paths:', '  - "src/cache/**"']))).toBeNull()
    // An unquoted glob fails the first YAML parse; the parser's quoting retry takes it.
    expect(check('team/docs/cache-design.md', fromTemplate('reference', ['paths: src/cache/**']))).toBeNull()
  })

  test('a description holding `: ` parses through the quoting retry', () => {
    const content = fromTemplate('project').replace(
      'description: this project never uses default exports',
      'description: 2026-09-29 — the rule: named exports only',
    )
    expect(check('team/x.md', content)).toBeNull()
  })
})

describe('checkMemoryFileFormatIn — what it refuses', () => {
  test('a file with no frontmatter, or one that does not parse', () => {
    expect(check('x.md', 'Use pnpm.\n')).toContain('it has no frontmatter')
    // A more-indented line continues `name:` as a plain scalar, and its `: `
    // is then invalid — the quoting retry only rewrites top-level lines.
    expect(check('x.md', '---\nname: x\n   description: y: z\n---\nbody\n')).toContain('does not parse')
    expect(check('x.md', '---\n---\nbody\n')).toContain('it has no frontmatter')
  })

  test('an expires: that is not a calendar day is refused; a real one, anywhere, is not', () => {
    expect(check('x.md', fromTemplate('project', ['expires: next friday']))).toContain(
      '`expires: next friday` is not a date — write the last day it holds as YYYY-MM-DD, or leave the key out',
    )
    expect(check('x.md', fromTemplate('project', ['expires: 2026-02-30']))).toContain('`expires: 2026-02-30` is not a date')
    expect(check('x.md', fromTemplate('project', ['expires: 2026-11-30']))).toBeNull()
    expect(check('team/x.md', fromTemplate('project', ['expires: 2026-11-30']))).toBeNull()
  })

  test('a contradicts: naming no memory is refused; one name or a list of names is not', () => {
    expect(check('x.md', fromTemplate('project', ['contradicts: []']))).toContain('`contradicts:` names no memory')
    expect(check('x.md', fromTemplate('project', ['contradicts:', '  - 3']))).toContain('`contradicts:` names no memory')
    expect(check('x.md', fromTemplate('project', ['contradicts: timeout-a']))).toBeNull()
    expect(check('team/x.md', fromTemplate('project', ['contradicts:', '  - timeout-a', '  - timeout-b']))).toBeNull()
  })

  test('a missing name, description or type names the key', () => {
    const full = fromTemplate('feedback')
    expect(check('x.md', full.replace(/^name: .*\n/m, ''))).toContain('it lacks `name:`')
    expect(check('x.md', full.replace(/^description: .*\n/m, ''))).toContain('it lacks `description:`')
    expect(check('x.md', full.replace(/^type: .*\n/m, ''))).toContain(
      'it lacks `type:` (user | feedback | project | reference)',
    )
    expect(check('x.md', full.replace('type: feedback', 'type: convention'))).toContain(
      '`type: convention` is not one of',
    )
  })

  test('a user memory in the team dir, at the root or in a category', () => {
    for (const rel of ['team/me.md', 'team/decisions/me.md']) {
      const refusal = check(rel, fromTemplate('user', ['scope: x', 'impact: functional']))
      expect(refusal).toContain(`\`type: user\` is ${TYPE_SCOPES.user.withoutGlobal} — write it under \`${AUTO}\` instead`)
    }
  })

  test('a category memory whose type is not the category type', () => {
    expect(check('team/docs/x.md', fromTemplate('project'))).toContain(
      'a team doc memory is `type: reference`, not `project`',
    )
    expect(check('team/bugs/x.md', fromTemplate('reference'))).toContain('a team bug memory is `type: project`')
    // Team feedback lives at the team root, never in a category.
    expect(check('team/decisions/x.md', fromTemplate('feedback', ['scope: x', 'impact: functional']))).toContain(
      'a team decision memory is `type: project`',
    )
  })

  test('a decision without scope, without impact, or with an impact off the list', () => {
    const decision = (extra: string[]) =>
      check('team/decisions/x.md', fromTemplate('project', extra, DECISION_BODY))
    expect(decision(['impact: structural'])).toContain('it lacks `scope:`')
    expect(decision(['scope: cache'])).toContain('it lacks `impact:` (structural | functional | rejected)')
    expect(decision(['scope: cache', 'impact: huge'])).toContain(
      '`impact: huge` is not one of structural | functional | rejected',
    )
  })

  test('the refusal names the file and appends the rules for memory files', () => {
    const refusal = check('team/decisions/x.md', fromTemplate('project', [], DECISION_BODY))!
    expect(refusal).toStartWith(`Memory file not written: ${TEAM}decisions/x.md is a team decision memory, and`)
    expect(refusal).toContain('Fix the frontmatter and write it again.')
    expect(refusal).toEndWith(`\n\nThe rules for memory files:\n\n${buildMemoryWriteRules(TEAM)}`)
    expect(refusal).toContain('impact: structural | functional | rejected')
  })
})

describe('checkMemoryFileFormatIn — the global dir', () => {
  const inGlobal = (rel: string, content: string) => checkMemoryFileFormatIn(GDIRS, `${GLOBAL}${rel}`, content)
  const inPrivate = (rel: string, content: string) => checkMemoryFileFormatIn(GDIRS, `${AUTO}${rel}`, content)

  test('takes who the user is, feedback and a reference, as the template writes them', () => {
    for (const type of ['user', 'feedback', 'reference'] as const) {
      expect(inGlobal(`${type}-x.md`, fromTemplate(type))).toBeNull()
    }
  })

  test('refuses a project memory, naming where it goes instead', () => {
    const refusal = inGlobal('project-x.md', fromTemplate('project'))!
    expect(refusal).toStartWith(`Memory file not written: ${GLOBAL}project-x.md is a global memory, and`)
    expect(refusal).toContain(`\`type: project\` is ${TYPE_SCOPES.project.withGlobal} — write it under \`${AUTO}\` or \`${TEAM}\` instead`)
    // The rules it carries say what the global dir takes, in TYPE_SCOPES' words.
    expect(refusal).toEndWith(`\n\nThe rules for memory files:\n\n${buildMemoryWriteRules(TEAM, GLOBAL)}`)
    expect(refusal).toContain(`The global dir \`${GLOBAL}\` takes \`user\` (${TYPE_SCOPES.user.withGlobal})`)
    for (const type of MEMORY_TYPES.filter(t => TYPE_SCOPES[t].global !== 'never')) {
      expect(refusal).toContain(`\`${type}\` (${TYPE_SCOPES[type].withGlobal})`)
    }
    expect(refusal).toContain('; never `project`, and its memories carry no `paths:`.')
  })

  test('refuses `paths:` — a global memory is not tied to one project', () => {
    expect(inGlobal('feedback-x.md', fromTemplate('feedback', ['paths:', '  - "src/**"']))).toContain(
      'a global memory takes no `paths:`',
    )
  })

  test('a user memory written to the private or team dir is sent to the global one', () => {
    for (const rel of ['me.md', 'team/me.md']) {
      const refusal = inPrivate(rel, fromTemplate('user'))!
      expect(refusal).toContain(`\`type: user\` is ${TYPE_SCOPES.user.withGlobal} — write it under \`${GLOBAL}\` instead`)
      // A file saved here before the global dir existed: move it, or let /memory sort.
      expect(refusal).toContain('move it there with `mv` and move its index line')
      expect(refusal).toContain('`/memory sort` moves them all')
    }
  })

  // Generic over TYPE_SCOPES: whatever type the table marks `never` for the
  // global dir is refused there, whatever it marks `only` is refused outside
  // it — so a new type, or a type that changes its scope, is covered here
  // without a new test.
  test("a type whose TYPE_SCOPES.global is 'never' is refused in the global dir", () => {
    const never = MEMORY_TYPES.filter(type => TYPE_SCOPES[type].global === 'never')
    expect(never.length).toBeGreaterThan(0)
    for (const type of never) {
      const refusal = inGlobal(`${type}-x.md`, fromTemplate(type))
      expect(refusal).toContain(`\`type: ${type}\` is ${TYPE_SCOPES[type].withGlobal}`)
      expect(inPrivate(`${type}-x.md`, fromTemplate(type))).toBeNull()
    }
  })

  test("a type whose TYPE_SCOPES.global is 'only' is refused outside the global dir, quoting withGlobal", () => {
    const only = MEMORY_TYPES.filter(type => TYPE_SCOPES[type].global === 'only')
    expect(only.length).toBeGreaterThan(0)
    for (const type of only) {
      for (const rel of [`${type}-x.md`, `team/${type}-x.md`]) {
        const refusal = inPrivate(rel, fromTemplate(type))
        expect(refusal).toContain(`\`type: ${type}\` is ${TYPE_SCOPES[type].withGlobal} — write it under \`${GLOBAL}\``)
      }
      expect(inGlobal(`${type}-x.md`, fromTemplate(type))).toBeNull()
      // While the global dir is off, the private dir takes it.
      expect(checkMemoryFileFormatIn(DIRS, `${AUTO}${type}-x.md`, fromTemplate(type))).toBeNull()
    }
  })

  test("a type whose TYPE_SCOPES.global is 'allowed' goes in the global or the private dir", () => {
    for (const type of MEMORY_TYPES.filter(t => TYPE_SCOPES[t].global === 'allowed')) {
      expect(inGlobal(`${type}-x.md`, fromTemplate(type))).toBeNull()
      expect(inPrivate(`${type}-x.md`, fromTemplate(type))).toBeNull()
    }
  })

  test('without a global dir a user memory is private, as before', () => {
    expect(checkMemoryFileFormatIn(DIRS, `${AUTO}me.md`, fromTemplate('user'))).toBeNull()
  })

  test('a global memory gets the description note too', () => {
    const note = descriptionNoteIn(GDIRS, `${GLOBAL}user-language.md`, { content: withDescription('y'.repeat(200)), isNew: true })
    expect(note).toContain("`user-language.md`'s `description:` is its line in the memory index")
  })
})

// Placement is judged when a file is new or changes its type; completeness
// on every write. `existing` is the file on disk — null when the write
// creates it.
describe('checkMemoryFileFormatIn — a file already on disk', () => {
  const update = (path: string, before: string | null, after: string) =>
    checkMemoryFileFormatIn(GDIRS, path, after, () => before)

  test('a legacy private `type: user` file is updated in place; a new one is sent to the global dir', () => {
    const legacy = fromTemplate('user')
    expect(update(`${AUTO}me.md`, legacy, legacy.replace('Never use', 'Never ever use'))).toBeNull()
    expect(update(`${AUTO}team/me.md`, legacy, `${legacy}More.\n`)).toBeNull()
    expect(update(`${AUTO}me.md`, null, legacy)).toContain(`write it under \`${GLOBAL}\``)
  })

  test('a retype is placed by the table: to `user` outside the global dir, to `project` inside it', () => {
    expect(update(`${AUTO}x.md`, fromTemplate('feedback'), fromTemplate('user'))).toContain(`write it under \`${GLOBAL}\``)
    expect(update(`${GLOBAL}x.md`, fromTemplate('feedback'), fromTemplate('project'))).toContain(
      `\`type: project\` is ${TYPE_SCOPES.project.withGlobal}`,
    )
    // An existing file with no type, or none that parses, counts as retyped.
    expect(update(`${GLOBAL}x.md`, 'no frontmatter\n', fromTemplate('project'))).toContain('`type: project` is')
    expect(update(`${GLOBAL}x.md`, '', fromTemplate('project'))).toContain('`type: project` is')
  })

  test('a team category file keeps the type it was saved with', () => {
    const doc = fromTemplate('project', ['paths: src/cache/**'])
    expect(update(`${TEAM}docs/x.md`, doc, `${doc}More.\n`)).toBeNull()
    expect(update(`${TEAM}docs/x.md`, null, doc)).toContain('a team doc memory is `type: reference`')
  })

  test('`paths:` in the global dir: refused when added, kept when it was already there', () => {
    const withPaths = fromTemplate('feedback', ['paths:', '  - "src/**"'])
    expect(update(`${GLOBAL}x.md`, fromTemplate('feedback'), withPaths)).toContain('a global memory takes no `paths:`')
    expect(update(`${GLOBAL}x.md`, withPaths, `${withPaths}More.\n`)).toBeNull()
    // A retype places the file anew, `paths:` included.
    expect(update(`${GLOBAL}x.md`, fromTemplate('reference', ['paths: src/**']), withPaths)).toContain(
      'a global memory takes no `paths:`',
    )
  })

  test('completeness is asked of every write, existing file or not', () => {
    const legacy = fromTemplate('user')
    expect(update(`${AUTO}me.md`, legacy, legacy.replace(/^name: .*\n/m, ''))).toContain('it lacks `name:`')
    expect(update(`${AUTO}me.md`, legacy, 'no frontmatter\n')).toContain('it has no frontmatter')
  })

  test('the file on disk is asked only for a memory file', () => {
    const asked: string[] = []
    const existing = (abs: string) => {
      asked.push(abs)
      return null
    }
    checkMemoryFileFormatIn(GDIRS, '/repo/src/x.md', 'x', existing)
    checkMemoryFileFormatIn(GDIRS, `${AUTO}MEMORY.md`, 'x', existing)
    checkMemoryFileFormatIn(GDIRS, `${AUTO}x.md`, fromTemplate('feedback'), existing)
    expect(asked).toEqual([`${AUTO}x.md`])
  })
})

describe('checkMemoryFileFormatIn — what it ignores', () => {
  test('the indexes, in either directory', () => {
    for (const rel of ['MEMORY.md', 'team/MEMORY.md']) expect(check(rel, '- [X](x.md) — hook\n')).toBeNull()
  })

  test('a file that is not markdown, or outside both directories', () => {
    expect(check('notes.txt', 'body\n')).toBeNull()
    expect(checkMemoryFileFormatIn(DIRS, '/repo/src/x.md', 'body\n')).toBeNull()
    // A sibling sharing the prefix: the trailing separator keeps it out.
    expect(checkMemoryFileFormatIn(DIRS, '/repo/.claudin/memory-old/x.md', 'body\n')).toBeNull()
  })

  test('a category applies only directly inside its subdirectory of the team dir, or of a team subject', () => {
    // Nested one level deeper, or in a private dir that happens to be called
    // `decisions`: no index lists it there, so it is refused for its place,
    // never held to the decision fields (isListedPlace)
    expect(check('team/decisions/sub/x.md', fromTemplate('project'))).toContain('sits where no index lists it')
    expect(check('decisions/x.md', fromTemplate('project'))).toContain('sits where no index lists it')
    // `notes/` is a subject (derivedIndex.ts), whose decisions/ is a category
    expect(check('team/notes/decisions/x.md', fromTemplate('project'))).toContain('is a team decision memory')
  })
})

describe('CATEGORY_FIELDS matches the TEAM_CATEGORIES text', () => {
  test('one entry per category, and every field is stated where the prompts render it', () => {
    expect(Object.keys(CATEGORY_FIELDS).sort()).toEqual(TEAM_CATEGORIES.map(c => c.dir).sort())
    for (const category of TEAM_CATEGORIES) {
      for (const field of CATEGORY_FIELDS[category.dir]) {
        const stated = field.values ? `${field.key}: ${field.values.join(' | ')}` : `${field.key}:`
        expect(category.lean).toContain(stated)
        expect(category.bodyStructure).toContain(stated)
      }
    }
  })
})

// The description is the memory's line in its index (derivedIndex.ts): no
// note ever asks for an index line, and a new memory whose description runs
// past the cut is told where its gist goes.
describe('descriptionNoteIn', () => {
  const note = (rel: string, content: string | null, isNew = true) => descriptionNoteIn(DIRS, `${AUTO}${rel}`, { content, isNew })

  test('a new memory whose description runs past the cut gets the note, with its length', () => {
    const text = note('uses-pnpm.md', withDescription('x'.repeat(101)))
    expect(text).toContain("`uses-pnpm.md`'s `description:` is its line in the memory index, cut at 100 characters — this one is 101")
    expect(text).toContain('Put the gist first')
    expect(note('team/decisions/drop-cache.md', withDescription('x'.repeat(200)))).toContain('`decisions/drop-cache.md`')
  })

  test('one at the cut, an existing file, an unknown content, an index or a file outside memory gets none', () => {
    expect(note('uses-pnpm.md', withDescription('x'.repeat(100)))).toBeNull()
    expect(note('uses-pnpm.md', withDescription('x'.repeat(200)), false)).toBeNull()
    expect(note('uses-pnpm.md', null)).toBeNull()
    expect(note('MEMORY.md', withDescription('x'.repeat(200)))).toBeNull()
    expect(descriptionNoteIn(DIRS, '/repo/src/x.md', { content: withDescription('x'.repeat(200)), isNew: true })).toBeNull()
  })
})

// The team files its knowledge by subject (derivedIndex.ts): a subject holds
// its own decisions/, bugs/ and docs/, and its index is never on disk.
describe('team subjects', () => {
  const decision = fromTemplate('project', ['scope: providers', 'impact: functional'], DECISION_BODY)

  test("a decision in a subject's decisions/ is a team decision, held to the same fields", () => {
    expect(checkMemoryFileFormatIn(DIRS, `${TEAM}providers/decisions/native-wire.md`, decision)).toBeNull()
    expect(checkMemoryFileFormatIn(DIRS, `${TEAM}providers/decisions/native-wire.md`, fromTemplate('project', [], DECISION_BODY))).toContain(
      'is a team decision memory, and it lacks `scope:`',
    )
    // Deeper than a subject is no category, and no index lists it
    expect(checkMemoryFileFormatIn(DIRS, `${TEAM}providers/deep/decisions/x.md`, fromTemplate('project'))).toContain('sits where no index lists it')
  })

  test("a MEMORY.md written into a subject is refused: its index is derived", () => {
    const refusal = checkMemoryFileFormatIn(DIRS, `${TEAM}providers/MEMORY.md`, '- [A](a.md) — x\n')
    expect(refusal).toContain('is the index of a team subject, which is derived from the `description:` of each memory')
    expect(checkMemoryFileFormatIn(DIRS, `${TEAM}MEMORY.md`, '- [A](a.md) — x\n')).toBeNull()
    expect(checkMemoryFileFormatIn(DIRS, `${TEAM}decisions/MEMORY.md`, 'x\n')).toBeNull()
    expect(checkMemoryFileFormatIn(DIRS, `${AUTO}MEMORY.md`, 'x\n')).toBeNull()
  })

  test('a new team memory at the root, while the team has subjects, is pointed at them', () => {
    const write = { content: fromTemplate('project'), isNew: true }
    const note = subjectNoteIn(DIRS, `${TEAM}census-x.md`, write, ['benches', 'censuses'])
    expect(note).toContain('`census-x.md` is filed at the team root, and the team files its knowledge by subject: `benches/`, `censuses/`.')
    expect(subjectNoteIn(DIRS, `${TEAM}decisions/x.md`, write, ['censuses'])).toContain('`decisions/x.md` is filed at the team root')
    // Already in a subject, no subject at all, an update, or a private memory: none
    expect(subjectNoteIn(DIRS, `${TEAM}censuses/census-x.md`, write, ['censuses'])).toBeNull()
    expect(subjectNoteIn(DIRS, `${TEAM}census-x.md`, write, [])).toBeNull()
    expect(subjectNoteIn(DIRS, `${TEAM}census-x.md`, { ...write, isNew: false }, ['censuses'])).toBeNull()
    expect(subjectNoteIn(DIRS, `${AUTO}census-x.md`, write, ['censuses'])).toBeNull()
  })
})

describe('obsolete:', () => {
  test('a reason is required; with one, any memory may carry it', () => {
    const marked = (value: string) => fromTemplate('feedback').replace('type: feedback', `type: feedback\nobsolete: ${value}`)
    expect(checkMemoryFileFormatIn(DIRS, `${AUTO}feedback-x.md`, marked('the flag was removed in #300'))).toBeNull()
    expect(checkMemoryFileFormatIn(DIRS, `${AUTO}feedback-x.md`, marked('""'))).toContain('`obsolete:` gives no reason')
  })
})

describe('the wrappers, on the session dirs', () => {
  const probe = () => join(getPrivateMemPath(), 'memory-format-guard-probe.md')

  test('a malformed write is refused, a complete one is not, and a file outside memory is not looked at', () => {
    expect(checkMemoryFileFormat(probe(), 'no frontmatter\n')).toContain('it has no frontmatter')
    expect(checkMemoryFileFormat(probe(), fromTemplate('feedback'))).toBeNull()
    expect(checkMemoryFileFormat(join(getPrivateMemPath(), 'MEMORY.md'), 'anything\n')).toBeNull()
    expect(checkMemoryFileFormat('/repo/src/notes.md', 'no frontmatter\n')).toBeNull()
  })

  test('a team path is judged as team memory, and the refusal carries the rules', () => {
    const decision = join(getTeamMemPath(), 'decisions', 'memory-format-guard-probe.md')
    const refusal = checkMemoryFileFormat(decision, fromTemplate('project', [], DECISION_BODY))
    expect(refusal).toContain('is a team decision memory, and it lacks `scope:`')
    expect(refusal).toContain('\n\nThe rules for memory files:\n\n')
  })

  test('the notes of a new memory never ask for an index line', () => {
    const notes = memoryWriteNotes(probe(), { content: fromTemplate('feedback'), isNew: true })
    expect(notes.join('\n')).not.toContain('index yet')
    expect(memoryWriteNotes(probe(), { content: withDescription('z'.repeat(180)), isNew: true })[0]).toContain('cut at 100 characters')
  })
})

function addPatch(path: string, content: string, ...more: string[]): string {
  const added = content.replace(/\n$/, '').split('\n').map(line => `+${line}`)
  return ['*** Begin Patch', `*** Add File: ${path}`, ...added, ...more, '*** End Patch'].join('\n')
}

describe("the Patch tool's advice (applyPatchMemoryNotes)", () => {
  const probe = () => join(getPrivateMemPath(), 'memory-format-guard-probe.md')

  test('a memory the patch adds gets no index-line note, and a long description gets its note', () => {
    expect(applyPatchMemoryNotes({ patchText: addPatch(probe(), fromTemplate('feedback')) })?.message ?? '').not.toContain('index yet')
    expect(applyPatchMemoryNotes({ patchText: addPatch(probe(), withDescription('w'.repeat(170))) })?.message).toContain(
      "`memory-format-guard-probe.md`'s `description:` is its line in the memory index",
    )
  })

  test('an Add the guard will refuse gets no note: its refusal carries the rules', () => {
    expect(applyPatchMemoryNotes({ patchText: addPatch(probe(), 'no frontmatter\n') })).toBeNull()
  })

  test('a patch that touches no memory file gets nothing', () => {
    expect(applyPatchMemoryNotes({ patchText: addPatch('/repo/src/a.ts', 'export const a = 1\n') })).toBeNull()
  })
})

describe('the write paths consult the guard', () => {
  // Pinned on the source: the tools' validateInput and staging need a whole
  // ToolUseContext, and every one of these sits beside checkTeamMemSecrets.
  // FileEditTool.memoryGuard.test.ts drives them for real.
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

  test('Write, Edit (creating or changing a file), Patch (add, update, move) and the staged rewrite', () => {
    const write = source('../../tools/FileWriteTool/FileWriteTool.ts')
    expect(write).toContain('checkMemoryFileFormat(fullFilePath, content)')
    expect(write).toContain('notesToAdvice(memoryWriteNotes(path, { content, isNew: !getFsImplementation().existsSync(path) }))')

    const edit = source('../../tools/FileEditTool/FileEditTool.ts')
    expect(edit).toContain('const formatError = checkMemoryFileFormat(fullFilePath, content)')
    expect(edit.split('return memoryFormatVerdict(fullFilePath, new_string)')).toHaveLength(3)
    // A change judges the file the edit leaves, computed once with applyEditToFile.
    expect(edit).toContain('const edited = applyEditToFile(')
    expect(edit).toContain('const verdict = memoryFormatVerdict(fullFilePath, edited)')
    expect(edit).toContain('notesToAdvice(memoryWriteNotes(path, { content, isNew: creates && onDisk === null }))')

    // Patch stages through the shared helpers, which run the guard (stagedWrite, below).
    const patch = source('../../tools/ApplyPatchTool/applyPatch.ts')
    expect(patch).toContain('stageAdd(absPath, addContent(first))')
    expect(patch).toContain('stageContentReplacement(absPath, text, current)')
    expect(patch).toContain('stageMove(absPath, movePath, pureMove ? undefined : { base: current, newContent: text })')
    // Patch's advise joins these notes with Refactor's move note (RefactorTool/advice).
    expect(source('../../tools/ApplyPatchTool/ApplyPatchTool.ts')).toContain(
      'const memory = applyPatchMemoryNotes(input)',
    )

    const staged = source('../../tools/shared/stagedWrite/stagedWrite.ts')
    expect(staged).toContain('const formatError = checkMemoryFileFormat(absPath, newContent)')
    // A Refactor move, edited or not, is judged where it lands.
    expect(staged).toContain('const formatError = checkMemoryFileFormat(movePath, landing)')
  })
})
