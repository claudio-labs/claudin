import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { dirname, join, relative, resolve, sep } from 'path'
import { expect, test } from 'bun:test'

// The reorg (2026-08) exists to kill the catch-all directories: seven top-level
// buckets that grew by accretion because "where does this go?" had no answer,
// and that forced `/diff` to reach across eleven of them. Every file now lives
// in the feature slice that owns it.
//
// Nothing structural stops them coming back. A single `src/utils/foo.ts` added
// in a hurry re-opens the bucket, and the next twenty files follow it in — that
// is exactly how they formed the first time. This test is the only thing that
// makes their return visible.
//
// If you are here because this test failed: the fix is to put the file in the
// slice that owns it, not to add the directory to the list below. `src/shared/`
// is where genuinely cross-cutting primitives go.

const REPO_ROOT = join(import.meta.dir, '..', '..')
const SRC_ROOT = join(REPO_ROOT, 'src')

const RETIRED_CATCH_ALLS = [
  'src/components',
  'src/services',
  'src/utils',
  'src/screens',
  'src/constants',
  'src/hooks',
  'src/types',
]

test('the retired catch-all directories have not come back', () => {
  const resurrected = RETIRED_CATCH_ALLS.filter(d =>
    existsSync(join(REPO_ROOT, d)),
  )
  expect(resurrected).toEqual([])
})

// `src/constants/` and `src/types/` are the two that read as harmless — they
// sound like they hold only leaf data. They did not: `constants/` held the
// entire system prompt (`prompts.ts`, 2.5k lines, now `src/agent/prompts/`) and
// `types/` held `Tool`'s own type surface. Names that sound leaf-level are the
// ones that collect the most.
test('the slices that absorbed the catch-alls are where the tree says they are', () => {
  for (const p of [
    'src/agent/prompts/prompts.ts',
    'src/tools/tools.ts',
    'src/tools/Tool.ts',
    'src/shared/constants/product.ts',
    'src/shared/types/tools.ts',
  ]) {
    expect({ path: p, exists: existsSync(join(REPO_ROOT, p)) }).toEqual({
      path: p,
      exists: true,
    })
  }
})

// The move is only half the reorg. The other half is that a cross-slice import
// is written as `src/platform/foo.js`, never as `../../platform/foo.js` — a
// relative one compiles, bundles and passes every gate while encoding the
// distance between two slices, so the next move of EITHER file re-derives a
// `../` chain and nothing reports it if the new chain happens to resolve.
//
// This test resolves the target instead of banning the shape, because the
// exception is load-bearing: an import of a module this fork never received (a
// `.d.ts` with no `.ts`/`.tsx` beside it) MUST stay relative. `scripts/build/build.ts`
// only stubs a missing module when the specifier starts with `./` or `../`, so
// aliasing one trades a green build for a hard resolver failure — see
// `.claudin/rules/build-system.md` and the note in `scripts/migrations/reorg/apply.ts`.
// Every cross-slice relative specifier left in the tree is one of those.

const RELATIVE_SPECIFIER =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*|mock\.module\(\s*)['"](\.\.\/[^'"]+)['"]/g

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.tsx?$/.test(full)) out.push(full)
  }
  return out
}

/** The top-level slice a path belongs to: `src/agent/repl/REPL.tsx` → `agent`. */
function sliceOf(absPath: string): string {
  return relative(SRC_ROOT, absPath).split(sep)[0] ?? ''
}

test('a cross-slice import that CAN be aliased is aliased', () => {
  const violations: string[] = []

  for (const file of sourceFiles(SRC_ROOT)) {
    const code = readFileSync(file, 'utf8')
    for (const match of code.matchAll(RELATIVE_SPECIFIER)) {
      const specifier = match[1] ?? ''
      const target = resolve(dirname(file), specifier)
      if (sliceOf(target) === sliceOf(file)) continue
      const backing = [
        target.replace(/\.jsx?$/, '.ts'),
        target.replace(/\.jsx?$/, '.tsx'),
        `${target}.ts`,
        `${target}.tsx`,
      ]
      // No real module behind it: this fork never received it, and the relative
      // form is what keeps the build stubbing it instead of failing on it.
      if (!backing.some(existsSync)) continue
      violations.push(`${relative(REPO_ROOT, file)} → ${specifier}`)
    }
  }

  expect(violations).toEqual([])
})

// `src/shared/` is for primitives with no owner. An import from there INTO a
// slice inverts that — the primitive starts depending on the subsystem, and
// every later reader has to guess which way the dependency was meant to run.
// The tree had 131 of them when this ratchet was added, so a hard zero would
// have failed on arrival. The slice-ownership round moved seventeen misfiled
// subsystems to their owners — `tokenEstimation.ts` to `agent/context/` and
// `proc/Shell.ts` to `platform/shell/` were the two biggest — taking it to 97.
//
// So this is a ceiling, not a target: the number only goes down. If you are
// here because it failed, the file you just added to `src/shared/` belongs in
// the slice it imports from. To see the current breakdown:
//
//   rg -c "from 'src/(?!shared/)[a-z-]+/" src/shared --pcre2

const SHARED_ROOT = join(SRC_ROOT, 'shared')
const SLICE_IMPORT = /from\s*['"]src\/([^/'"]+)\//g
const MAX_UPWARD_IMPORTS_FROM_SHARED = 97

test('src/shared does not grow new imports into the slices', () => {
  let upward = 0

  for (const file of sourceFiles(SHARED_ROOT)) {
    // A test may legitimately reach for a slice's fixture; the layering claim
    // is about what ships.
    if (/\.test\.tsx?$/.test(file)) continue
    const code = readFileSync(file, 'utf8')
    for (const match of code.matchAll(SLICE_IMPORT)) {
      if (match[1] === 'shared') continue
      upward++
    }
  }

  expect({
    upwardImportsFromShared: upward,
    atOrUnderCeiling: upward <= MAX_UPWARD_IMPORTS_FROM_SHARED,
  }).toEqual({ upwardImportsFromShared: upward, atOrUnderCeiling: true })
})

// A bucket file at the root of a slice is the retired catch-all one level
// down: `src/mcp/utils.ts` had collected six unrelated responsibilities — and
// an import cycle with `config.ts` — before it was split, and `src/tools/utils.ts`
// held two helpers of one tool. Below a slice's root the name is a judgment
// call (code-design.md §3); at the root it is not.
const BUCKET_FILE = /^(?:utils|helpers|common|misc)\.tsx?$/

test('no slice root holds a bucket file', () => {
  const buckets: string[] = []
  for (const slice of readdirSync(SRC_ROOT, { withFileTypes: true })) {
    if (!slice.isDirectory()) continue
    for (const entry of readdirSync(join(SRC_ROOT, slice.name))) {
      if (BUCKET_FILE.test(entry)) buckets.push(`src/${slice.name}/${entry}`)
    }
  }
  expect(buckets).toEqual([])
})

// A tool lives in `src/tools/<Name>/` beside the file that builds it
// (`<Name>Tool.ts(x)`; search-strategy.md, "Adding a new tool"). A directory
// there with no tool reads as one to anyone browsing the slice and is not:
// `REPLTool/` held a lookup table for the collapsed read/search view, and
// `SleepTool/` the name of a tool this fork never registered. The three below
// hold no tool on purpose.
const TOOLS_ROOT = join(SRC_ROOT, 'tools')
const NOT_A_TOOL = new Set([
  'shared', // what several tools share (outputFilter, codeOutline, …)
  'constants', // tool names and limits read across the tree
  'AgentWorkflow', // the workflow engine; its three tools sit in subdirectories
])
const TOOL_FILE = /^\w+Tool\.tsx?$/

test('every directory under src/tools/ holds a tool', () => {
  const notTools = readdirSync(TOOLS_ROOT, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('__') && !NOT_A_TOOL.has(e.name))
    .filter(e => !readdirSync(join(TOOLS_ROOT, e.name)).some(f => TOOL_FILE.test(f)))
    .map(e => `src/tools/${e.name}`)
  expect(notTools).toEqual([])
})

/** Every directory under `dir` named `name`, repo-relative. */
function dirsNamed(name: string, dir: string = SRC_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = join(dir, entry.name)
    if (entry.name === name) out.push(relative(REPO_ROOT, full))
    dirsNamed(name, full, out)
  }
  return out
}

// A test sits beside the module it pins and its harness in the slice's
// `__testutils__/` (AGENTS.md). `src/__tests__/` is the one directory for
// invariants that span the tree: a `__tests__/` inside a slice parts a module
// from its spec, and seven had appeared, with a second harness name,
// `__test-helpers__`, beside the documented one.
test('tests are colocated and harnesses live in __testutils__', () => {
  expect({
    nestedTestDirs: dirsNamed('__tests__').filter(d => d !== join('src', '__tests__')),
    testHelperDirs: dirsNamed('__test-helpers__'),
  }).toEqual({ nestedTestDirs: [], testHelperDirs: [] })
})
