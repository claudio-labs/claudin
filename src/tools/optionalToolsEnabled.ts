import { isEnvTruthy } from 'src/shared/envUtils.js'

/**
 * Which optional built-in tools this process offers. The registry
 * (`tools.ts`) and the Bash description (`BashTool/prompt.ts`) read the same
 * predicates, so the description never tells the model to use a tool the
 * registry left out — before these existed it named Build and Git under their
 * killswitches. A leaf on purpose: BashTool must not import `tools.ts`, which
 * requires BashTool back (a TDZ cycle; team memory
 * `tool-importing-tools-registry-tdz`).
 *
 * Each reads its env on every call. The env does not change while the
 * process lives, so the descriptions built from them stay byte-stable in the
 * cached prefix; tests set and restore it.
 *
 * - `CLAUDIN_CHECK_TOOLS=1` offers RunTests, Typecheck and Build, which ship
 *   off. In the 12-13..18 census they were called 78 times against 1,617
 *   test, typecheck and build runs through Bash (1,210 + 345 + 62), so those
 *   jobs go through Bash and its output filter. The code stays, lazily
 *   loaded; the next census compares the two paths and decides on removal.
 *   Typecheck's baseline (new versus pre-existing diagnostics, for a repo with
 *   a backlog) needs git and a second checker run, which no stateless filter
 *   can do, so it is reachable only with this on.
 * - `CLAUDIN_DISABLE_BUILD_TOOL=1` drops Build even with the check tools on.
 * - `CLAUDIN_DISABLE_GIT_TOOL=1` drops Git.
 *
 * A killswitch removes the schema, not just the behaviour: the description is
 * paid on every request.
 */
export function isCheckToolsEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_CHECK_TOOLS)
}

export function isBuildToolEnabled(): boolean {
  return isCheckToolsEnabled() && !isEnvTruthy(process.env.CLAUDIN_DISABLE_BUILD_TOOL)
}

export function isGitToolEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDIN_DISABLE_GIT_TOOL)
}
