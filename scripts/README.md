# `scripts/`

Everything here runs against the repository, never inside the shipped CLI —
with one exception, named below. Each directory is a **purpose**, so a new
script has one obvious home; if none of them fits, add a directory rather than
dropping the file at the top level, which is how this became 77 loose files in
the first place.

| Directory | What lives here | Entry points |
|---|---|---|
| `build/` | The bundler and everything that feeds it: `build.ts`, the feature-flag reader, `noTelemetryPlugin`, the ripgrep/sharp vendoring, `build-platform.ts` (one platform's release payload, smoke-tested), plus the six guard tests whose subject is one of those files. `missing-imports-baseline.json` is the `build:strict` reference set. | `bun run build`, `build:strict`, `build:compile`, `vendor:*`, `link:dev`, `build-binaries.yml` |
| `release/` | Assembling and publishing: the per-platform npm packages, the placeholder bootstrap, and the grouped release notes the workflow renders. | `bun run build:packages`, `release-binaries.yml` |
| `verify/` | The CI gates. Privacy scan, rule lint, typecheck ratchet, test floor, PR intent scan, the parallel test runner, plus the standalone guard tests that have no subject in another group. | `verify:privacy`, `verify:rules`, `typecheck:ci`, `test:floor`, `test:parallel`, `security:pr-scan`, `smoke:hello`, `smoke:binary` |
| `codegen/` | Anything that writes a file into `src/` or a report: SDK types, skill examples, help snapshots, the coverage heatmap, the spinner preview. | `generate:sdk-types`, `test:coverage` |
| `bench/` | Measurement. Three subdirectories, cut by the question they answer — see below. | `bun run profile*`, and running a file directly |
| `dev/` | Driving the built app by hand during development: `tui-probe.ts` starts the bundle under a private tmux server and answers each `send`/`keys` with the pane once the TUI is idle. | running a file directly |
| `migrations/` | One-shot codemods, committed rather than thrown away so the next person can see what moved and what deliberately did not: the `CLAUDE_*` → `CLAUDIN_*` cut-over, and `reorg/` (the 2026-08 `src/` move, whose `manifest.ts` still answers "where did this file go"). | run by hand, rarely |

At the top level, on purpose:

- `repoRoot.ts` — the **only** file allowed to count `..` levels. Import
  `REPO_ROOT` from it instead of deriving the root from your own depth; a
  hand-counted `resolve(import.meta.dir, '..', '..')` breaks the moment the file
  moves, and it breaks at *runtime*, because `tsconfig.json` only includes
  `src/**` and no typecheck ever looks in here.
- `postinstall-warmup.mjs` — **not** dev tooling. It ships: it is the package's
  `postinstall`, listed in `package.json`'s `files`. Moving it changes the
  published tarball.

## The three-way cut inside `bench/`

| | Question it answers |
|---|---|
| `ab/` | Do two or more **arms** differ? Variants, flag states, two CLIs — plus their `.json` configs and capture helpers. A bench here is normally named `*-ab.ts`. |
| `tokens/` | What does **one** state cost, in tokens or bytes? A census, a budget, or a replay over a recorded corpus. |
| `perf/` | Milliseconds, megabytes, heap. Also holds its own harness and instruments (`fixtures.ts`, the heap-snapshot tools). |
| `results/` | Captured runs, as markdown. Written to, not read by, the scripts above. |

The distinction is worth keeping sharp because it did not survive its own first
year: benches comparing arms ended up split across a `bench/` and a `profile/`
directory that no rule could tell apart, and the `measure-*` family sat loose at
the top of `scripts/`. If a new bench does not obviously answer one of the three
questions, that is a sign the bench needs narrowing, not that the cut needs a
fourth column.

### A census on chosen sessions

`tokens/corpus-slice.ts --from=<config dir> --sessions=<id,…> --out=<dir>` copies
those sessions, with their sub-agents and saved results, into a config dir of
their own, mtimes kept — the census scripts pick files by mtime. Point any of
them at it with `CLAUDIN_CONFIG_DIR=<dir>` to measure a fix on the sessions that
showed the problem, before and after. A replay of a recorded transcript through
the production renderer is a Bun test that runs only when given its file
(`ab/prefix-replay.test.ts`, `A5_REPLAY=`): the transcript is a user's and is
never committed.

### A `-p` arm writes at the 5m cache tier since 2026-10-30

`CLAUDIN_MAIN_CACHE_TTL=auto` became the default: a one-shot `-p` run (no
`--input-format stream-json`, no `--sdk-url`) writes its main thread at 5m,
where interactive and SDK-stream sessions keep 1h. Nearly every bench here runs
`-p`, so a bench that builds its own env now measures the 5m tier. Arms of one
run still share a tier, so comparing them holds; comparing with a run from
before 10-30, or with Claude Code, does not.

`armEnv` (`ab/session-cache-ab.ts`, reused by most `ab/` harnesses) and
`runHeadless` (`ab/headlessProbe.ts`) pin `1h`, so what goes through them is
unchanged. A new bench should take its env from one of the two. One that
compares with history or with another CLI and builds its own env should set
`CLAUDIN_MAIN_CACHE_TTL=1h` itself.

## Writing a script here

- Import `REPO_ROOT`; never count `..`.
- **A path built from string segments is invisible to every gate.**
  `join(REPO_ROOT, 'scripts', 'foo.ts')`, a repo-relative literal handed to
  `Bun.file()`, a directory passed to the tool under test — tsc does not see
  them, the build's import pre-scan does not see them, and no rename tool
  rewrites them. Only running the file reports the break. Prefer
  `join(import.meta.dir, 'sibling.ts')` for a neighbour, and grep for the
  literal `'scripts'` before moving anything.
- A guard test belongs beside the file it guards, even when it reads that file
  as text. A guard with no subject in any group belongs in `verify/`.
- `bun run test scripts/` runs every test in here and is fast; it is the only thing
  that catches the two traps above.
