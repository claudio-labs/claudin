---
name: binary-release-rollout-state
description: release-binaries.yml is the sole release path (npm OIDC); rerun --failed finishes a dead leg
type: project
---

**Scope:** this file owns the RELEASE and PUBLISH side — the sole workflow, OIDC,
the privacy gate, publish order and the npm gotchas. How the binaries are built,
assembled, vendored and updated is [[compile-binary-distribution]].

Durable release-process facts for the native-binary distribution. The 2026-07-14 rollout is **complete** — binaries
are live (tags v1.0.1 → v1.0.8+ published; `@claudiolabs/claudin@latest` is the
binary wrapper, not the old Node package). What remains durable:

**`release-binaries.yml` is the SOLE release path.**

**Why:** The old Node `release.yml` was
deleted (commit 67b13b1) — it used to publish the legacy Node package to `latest`
and shadow the binary wrapper. Its metadata steps (contributor-credited changelog,
CHANGELOG.md update, claudin-site changelog push) were folded into
release-binaries.yml's `version` job. Publish auth is npm **trusted publishing
(OIDC)** — deliberately NOT NPM_TOKEN (user's explicit CI choice).

**How to apply:** **Do not propose
NPM_TOKEN.**

**Durable gotchas:**
- **`publish-npm.yml` still exists and publishes the ROOT package** — same npm name
  as the assembled wrapper, but the root `package.json` has no
  `optionalDependencies`, so a successful run for a version release-binaries.yml
  never published would point `latest` at a package with no native binaries. Two
  things keep that narrow today: npm refuses to overwrite an existing version, and
  the Trusted Publisher entry names `release-binaries.yml`, so OIDC 404s for this
  workflow. **Do not add a TP entry for `publish-npm.yml` casually**, and prefer
  deleting the workflow over "fixing" it. Since 2026-12-31 it runs `pr-checks.yml` on
  the tag before it publishes.
- **The privacy gate lives in `prepack`, not in a workflow step** (2026-08-06).
  `prepack` is `build:release && verify:privacy`, so the bundle scanned is the one
  packed. A `build:verified` step before publish would scan a DEV build — minified
  off, sourcemaps on, different chunk names — i.e. certify a bundle that never
  ships. Note `verify-no-phone-home.ts` walks all of `dist/` recursively, so split
  chunks are covered, but the native binaries are NOT (still the open TODO).
- **Release validation gates the `version` job, not `publish`** (since 2026-12-31 it is
  the PR's own `pr-checks.yml`, called as a job) — `version` commits
  a bump, pushes a tag and opens the GitHub release, so a suite that only ran at
  publish time would still leave a tag for a version that never shipped.
- **OIDC wiring details** (verified against release-binaries.yml 2026-09-16): the
  workflow needs `permissions: id-token: write`; the `publish` job stays in this file,
  which is the one the Trusted Publisher names; the Trusted Publisher entry's
  **"environment" field must stay blank** (release-binaries.yml uses no GitHub
  Environment — setting one makes npm 404 the OIDC token) and its fields are
  case-sensitive; package.json's repository/homepage/bugs URLs must keep pointing
  at github.com/claudio-labs/claudin to match the Trusted Publisher (needed for
  provenance). No NODE_AUTH_TOKEN/NPM_TOKEN step anywhere — do not re-add one.
- **npm OIDC cannot do a package's FIRST publish** — npmjs.com requires the package
  to exist before a Trusted Publisher can be configured (unlike PyPI). New platform
  packages must be bootstrapped with a placeholder publish
  (`scripts/release/bootstrap-platform-packages.ts`) before OIDC can take over. If you ever
  add a new `@claudiolabs/claudin-<platform>` name, bootstrap it first, then
  configure TP (provider GitHub Actions, owner `claudio-labs`, repo `claudin`,
  workflow `release-binaries.yml`).
- **Verify-publish**: a freshly published npm package 404s on `npm view` / the public
  registry API for minutes (read-CDN lag), but `npm access list packages
  @claudiolabs` (authenticated) reflects it immediately — use that to confirm.
  **The packument lists a version before its tarball is served, so `latest` on
  `npm view` does not mean the package installs.** On 2026-12-09 the wrapper's
  publish finished at 12:22:45 UTC (npm logs "being processed and may take a few
  minutes"). The registry showed `latest=1.2.5` around 12:37. The user then ran
  `npm install -g` on macOS at 12:38 and 12:40 and got E404 on
  `@claudiolabs/claudin/-/claudin-1.2.5.tgz`; that tarball returned 200 at
  12:42. The platform packages took 3-7 min, while the wrapper, which is
  published last, took about 15. Before telling the user a release installs,
  HEAD every `…/-/claudin[-<platform>]-X.Y.Z.tgz` for a 200, or run a scratch
  `npm install -g --prefix <tmp>` and its `--version`.
- **`assemble-packages.ts` hard-fails if ANY of the 7 platform binaries is missing**
  — a flaky musl-Alpine leg fails the whole release rather than shipping a partial
  wrapper. (8 until win32-arm64 was dropped 2026-10-23, see
  [[compile-binary-distribution]].)
- **A leg that fails after `version` leaves a tag nothing was published for**
  (v1.1.47, 2026-10-23). Re-running with `bump: none` reuses that tag, and
  `build`/`publish` check out the TAG, not main — so a fix merged since is not
  in the rerun. Re-run with `bump: patch` instead.
  No PR builds the binaries: the user decided it on 2026-12-31 (#448), after that PR
  had run the seven legs. So a change to the build is tried by hand first
  (`build-platform.ts`), and its first run on all seven is the release's.
  It happened twice more on 2026-11-10: v1.1.52 and v1.2.0 were tagged and got
  notes-only GitHub releases, and npm stayed at 1.1.51. Both darwin legs died
  in 0s because GitHub had retired the `macos-14` runner on 11-02 ("The
  configuration 'macos-14-arm64-us-default' is not supported"). The fix moved
  them to `macos-15`, and the release was re-run as v1.2.1. `bump: none` is also
  wrong for a workflow-only fix: it inserts a second `## vX` section into
  CHANGELOG.md and overwrites that release's notes with the fix commit alone.
  A pinned `macos-N` label dies the same way when GitHub keeps only the newest
  two macOS images, so check the runner-images retirement notices before a
  release.
  **When the leg died on infra and no code needs to change, finish the SAME run
  instead: `gh run rerun <run-id> --failed`.** It re-runs only the failed leg
  and its dependents (`publish`, `aur`) against the existing tag and `version`
  outputs, so there is no new bump and no second CHANGELOG section. The case was
  v1.2.5 on 2026-12-09. `build (darwin-arm64, macos-15)` sat queued for 15 min
  with zero steps, and GitHub then cancelled it with "The job was not acquired
  by Runner of type hosted even after multiple attempts", alongside a notice
  about macOS arm64 capacity. Meanwhile `darwin-x64`, on the same label, got a
  runner. The tag and a 0-asset GitHub release existed, and npm stayed at 1.2.4.
  One rerun attached all 8 assets and published all 8 packages. A *cancelled*
  leg with an empty runner name and no steps is this case, not a code failure.
  The rerun publishes to npm, so confirm with the user first.
- **Publish order is platform-first, wrapper-LAST** — the wrapper's
  `optionalDependencies` pin exact platform versions, so publishing it before its
  legs would point `latest` at a version whose binaries do not exist yet. A bad
  leg must never be able to flip `latest`.
