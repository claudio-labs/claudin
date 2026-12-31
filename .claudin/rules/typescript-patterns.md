---
paths:
  - "src/**/*.ts"
  - "src/**/*.tsx"
---
# TypeScript Patterns — Claudin Development Rules

Claudin-specific TypeScript idioms and constraints. Applied to all code in this repository.

## Non-Negotiable Rules

These override general TypeScript conventions:

1. **No `any`** — Use explicit types or `unknown` + type guards. `any` disables the type system.
2. **No silent error swallowing** — Always log via `logError()` or re-throw. Never `catch (e) {}`.
3. **Regex at module level** — Never compile regex inside a function. Define as module-level `const`.
4. **Fallback pattern** — If a tool/filter fails, return the raw result unchanged. Never block the user.
5. **No hardcoded model names** — Always use `getPrimaryModel()` / `getSmallFastModel()` from `src/providers/model/`.
6. **No hardcoded provider logic** — Always use `tryGetActiveProvider()` from `src/providers/presets/activeProvider.ts`.
7. **Privacy enforcement** — There is no analytics sink to leak into; do not add one back. Run `bun run verify:privacy` before every PR.
8. **Feature flags over conditionals** — New Anthropic-internal features go behind `feature('FLAG')` in `scripts/build/build.ts`. Never use runtime env vars for build-time feature gating.

## Error Handling

### Always subclass, always log context

```typescript
// ✅ Correct — typed, loggable, descriptive
import { logError } from 'src/shared/log.js'

async function readConfig(path: string): Promise<Config> {
  try {
    const raw = await fs.readFile(path, 'utf8')
    return JSON.parse(raw) as Config
  } catch (e) {
    logError(`Failed to read config at ${path}`, e)
    throw e
  }
}

// ❌ Wrong — silent swallow, user gets nothing
async function readConfig(path: string): Promise<Config> {
  try {
    const raw = await fs.readFile(path, 'utf8')
    return JSON.parse(raw) as Config
  } catch {
    return {} as Config
  }
}
```

### Custom error classes (use existing ones)

```typescript
// Existing classes in src/shared/errors.ts — prefer these over new Error()
import { ClaudeError, AbortError, isAbortError, isENOENT } from 'src/shared/errors.js'

// ✅ Check abort before logging — abort is not an error
try {
  await doWork()
} catch (e) {
  if (isAbortError(e)) return   // user cancelled, silent exit
  logError('doWork failed', e)
  throw e
}

// ✅ Check ENOENT before re-throwing
try {
  await fs.readFile(path)
} catch (e) {
  if (isENOENT(e)) return null  // expected, not an error
  throw e
}
```

### Fallback pattern (mandatory for tools that wrap external commands)

```typescript
// ✅ Correct — fails open, never blocks the user
async function filterOutput(raw: string): Promise<string> {
  try {
    return applyFilters(raw)
  } catch (e) {
    logError('filter failed, returning raw output', e)
    return raw  // passthrough on failure
  }
}
```

## Schema Validation — Always Zod

```typescript
import { z } from 'zod/v4'

// ✅ Correct — typed at boundary, validated at entry
const InputSchema = z.object({
  command: z.string().min(1),
  // default before optional: the other order lists the field as required
  // in the JSON schema the model sees
  timeout: z.number().default(30_000).optional(),
})

type Input = z.infer<typeof InputSchema>

// ❌ Wrong — no validation, any leaks through
function execute(input: any) { ... }
```

## Tool Structure — Always `buildTool`

Every tool in `src/tools/<Name>/` follows this pattern:

```typescript
import { buildTool, type ToolDef } from 'src/tools/Tool.js'
import { z } from 'zod/v4'

// 1. Input schema (zod)
const inputSchema = z.object({ ... })

// 2. Tool definition
const def: ToolDef<typeof inputSchema> = {
  name: 'ToolName',
  description: '...',
  inputSchema,
  async execute(input, ctx) {
    // 3. Validate permissions via ctx
    // 4. Execute with fallback
    // 5. Return typed result
  },
}

export const MyTool = buildTool(def)
```

### `outputSchema` gates what the RESULT RENDERER sees

`UserToolSuccessMessage.tsx` runs `tool.outputSchema?.safeParse(toolUseResult)`
and passes the **parsed** value to `renderToolResultMessage` — a guard against
crashing on an old-format result from a resumed transcript. A `z.object` strips
every key it does not declare, so a field the renderer reads but the schema
omits arrives as `undefined`, silently and only in the TUI: the model-facing
string (`mapToolResultToToolResultBlockParam`) gets the raw result and looks
correct, and no test that calls the formatter can see it.

`BuildTool` shipped this way — `durationMs` and `stall` were absent from the
schema, so every build rendered a bare `✓ built` with no time, and a build
stopped by the idle watchdog could not reach its "stopped after …" arm at all.
**Rule:** when adding a field to a tool's UI, add it to `outputSchema` too, and
pin it with a `outputSchema.parse(fullResult)` test — a formatter test will not
catch it.

### `normalizeToolInput` gates what `call()` sees

The same trap on the way in. `src/agent/messages/normalizeToolInput.ts` rebuilds
the input of Bash, Edit and Write field by field before the call runs, so a
field the schema accepts but that case does not copy reaches `call()` as if the
model never sent it — no error, and no test that drives `resolveInput` and
`call()` directly can see it. Write's `then` shipped this way on its branch
(2026-12-20): the commands never ran and nothing said why, until the mock-model
E2E (`scripts/bench/ab/response-chain-e2e.ts`, scenario 21) sent one through the
built CLI. **Rule:** when adding an input field to one of those tools, carry it
in its case there, and pin it in `normalizeToolInput.test.ts`.

## Regex — Always Module-Level

```typescript
// ✅ Correct — compiled once when module loads
const ERROR_LINE_RE = /^error:/i
const HASH_RE = /^[0-9a-f]{7,40}/

function isErrorLine(line: string): boolean {
  return ERROR_LINE_RE.test(line)
}

// ❌ Wrong — recompiles on every call
function isErrorLine(line: string): boolean {
  return /^error:/i.test(line)  // new RegExp on every invocation
}
```

## Provider — Never Hardcode

```typescript
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { getPrimaryModel, getSmallFastModel } from 'src/providers/presets/providerModels.js'

// ✅ Correct — respects user's active provider
const provider = tryGetActiveProvider()
const model = getPrimaryModel(provider)

// ❌ Wrong — breaks for non-Anthropic providers
const model = 'claude-opus-4-7-20251101'
```

## Imports — Use Path Aliases

```typescript
// ✅ Correct — tsconfig alias, works everywhere
import { logError } from 'src/shared/log.js'
import { buildTool } from 'src/tools/Tool.js'

// ❌ Wrong — encodes the distance between two slices, breaks on the next move
import { logError } from '../../shared/log.js'
```

Within one slice a relative import to a sibling file is fine; the rule is about
**crossing** slices. One exception, and it is load-bearing:
an import of a module this fork never received — a `.d.ts` with no `.ts`/`.tsx`
beside it — **keeps its `../`**, because `scripts/build/build.ts` only stubs a missing
module when the specifier starts with `./` or `../`. Aliasing one turns a green
build into a hard resolver failure; see [build-system.md](build-system.md).
Those declarations export `any` deliberately — don't "improve" them with a
concrete shape, which makes tsc walk into the caller and raise `TS2339`.
`src/__tests__/moduleBoundaries.test.ts` enforces exactly this split: it resolves
every cross-slice relative specifier and fails only on the ones backed by a real
module.

## Privacy — No Phone-Home

This fork has **no analytics**. `logEvent`, `logEventAsync`, `logEventTo1P` and
`logOTelEvent` are gone, and so are the analytics modules and the whole
telemetry slice that used to sit beside them. The
`AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS` marker went with
them — it existed to certify that an event name carried no code or paths, and
there is no longer an event to certify.

Two rules for new code:

- **Do not reintroduce a sink.** To see what the agent did, use `logForDebugging`
  (`src/shared/debug.js`) — local, and only under `--debug`. When a *test* needs
  to see an internal decision, give the code a decision record instead of an
  event: `getLastSummaryDecision()` in `toolResultSummarizer/decisionRecord.ts`
  is the worked example. A test observing through telemetry is reading a channel that exists
  only because the test itself mocked it.
- **Run `bun run verify:privacy`** before pushing. It scans `dist/cli.mjs` for
  banned phone-home patterns, so run it after `rm -rf dist/chunks && bun run
  build`, never against a stale generation.

The analytics path is gone entirely: the last thing under it, a local reader
over `~/.claudin/feature-flags.json` for the upstream remote flags, was
deleted once no gate read it. A switch this fork needs is a `CLAUDIN_*` env
var, documented at the top of the module that reads it.

## Build System

Full mechanics and rules live in **[build-system.md](build-system.md)** (auto-loads
when you edit `scripts/build/build.ts`). The two that bite while editing `src/`:

1. **Always `bun run build` after a change** — the launcher runs `dist/cli.mjs`, not source.
2. **Never commit a literal `true`/`false` where `feature('X')` should be** — the
   build folds it in place and a killed build can leave it dirty (`git diff` after).
3. **`feature('X')` must sit DIRECTLY in an `if` or ternary condition.** `&&`/`||`/
   assignment/`return feature('X')` forms throw *"can only be used directly in an if
   statement or ternary condition"* under `bun test` — and the build folds every
   form to a literal, so **only tests catch it**, never the build. Write
   `if (!feature('X')) return` / `const x = feature('X') ? a : b`. After gating a
   module any test imports (transitively), run that test file to confirm it loads.
4. **In `--compile`-reachable code, enumerate `require('pkg/x')` as static string
   literals.** A template/dynamic `require(`pkg/${name}`)` is not embedded in the
   compiled binary's VFS → `Cannot find module` at runtime in a dir without
   `node_modules`. The Node bundle (`dist/cli.mjs`) masks it via on-disk fallback;
   the standalone binary does not.
5. **Never name a local `jsx`/`jsxs`/`Fragment` in a `.tsx`.** The minifier renames
   locals to `$`-prefixed names, and a local `jsx` collides with the automatic
   JSX-runtime factory (`$jsx`). The first JSX in that scope then calls the shadowed
   local → `TypeError: $jsx is not a function` **at runtime only** — `bun run build`
   AND `typecheck` both pass, so it ships silently and fires when the code path runs
   (PR #18: a `jsx` local in `processBashCommand.tsx` crashed the entire `!command`
   render — it flashed then vanished). Name it anything else (`backgroundJsx`).

## Anti-Patterns (Claudin-Specific)

| Pattern | Problem | Fix |
|---------|---------|-----|
| `any` type | Disables safety checks | Use explicit type or `unknown` |
| `catch (e) {}` | Silent failure, user gets nothing | `logError()` + re-throw or fallback |
| `/regex/` inside function | Recompiles every call | Module-level `const RE = /pattern/` |
| Hardcoded model string | Breaks non-Anthropic providers | `getPrimaryModel(provider)` |
| `../../` import crossing a slice | Encodes the distance between slices, breaks on the next move | `src/...` path alias (except a declaration-only module, which must stay relative) |
| `console.log` in production | Pollutes TUI output | `logError()` / `logForDebugging()` |
| Raw `new Error(msg)` | No typed catch | Subclass from `src/shared/errors.ts` |
| `process.exit(0)` without cleanup | Skips graceful shutdown | Use abort signals |
| `child.stdin.end(data)` with no `error` listener on it | A child may end without reading it. Bun then raises EPIPE, even for a few bytes, and unheard that is an uncaught exception | Listen before writing, or use `execFileNoThrow` with `input` |
| local var named `jsx`/`jsxs` | minifier → `$jsx`, shadows JSX runtime factory → `$jsx is not a function` at runtime (build + typecheck pass) | rename (e.g. `backgroundJsx`) |
