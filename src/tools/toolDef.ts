// buildTool, the defaults it fills in and the result-cache wrapper it applies — moved out of Tool.ts.
import {
  getCached,
  isCacheDisabled,
  isCacheableTool,
  setCached,
} from 'src/agent/tools/toolResultCache.js'
import { logError } from 'src/shared/log.js'
import type { PermissionResult } from 'src/shared/types/permissions.js'
import type { ToolProgressData } from 'src/shared/types/tools.js'
import type { ToolUseContext } from 'src/tools/toolUseContext.js'
import type { AnyObject, ToolResult } from 'src/tools/toolResult.js'
import type { Tool } from 'src/tools/toolContract.js'

/**
 * Methods that `buildTool` supplies a default for. A `ToolDef` may omit these;
 * the resulting `Tool` always has them.
 */
export type DefaultableToolKeys =
  | 'isEnabled'
  | 'isConcurrencySafe'
  | 'isReadOnly'
  | 'isDestructive'
  | 'checkPermissions'
  | 'toAutoClassifierInput'
  | 'userFacingName'

/**
 * Tool definition accepted by `buildTool`. Same shape as `Tool` but with the
 * defaultable methods optional — `buildTool` fills them in so callers always
 * see a complete `Tool`.
 */
export type ToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = Omit<Tool<Input, Output, P>, DefaultableToolKeys> &
  Partial<Pick<Tool<Input, Output, P>, DefaultableToolKeys>>

/**
 * Type-level spread mirroring `{ ...TOOL_DEFAULTS, ...def }`. For each
 * defaultable key: if D provides it (required), D's type wins; if D omits
 * it or has it optional (inherited from Partial<> in the constraint), the
 * default fills in. All other keys come from D verbatim — preserving arity,
 * optional presence, and literal types exactly as `satisfies Tool` did.
 */
export type BuiltTool<D> = Omit<D, DefaultableToolKeys> & {
  [K in DefaultableToolKeys]-?: K extends keyof D
    ? undefined extends D[K]
      ? ToolDefaults[K]
      : D[K]
    : ToolDefaults[K]
}

/**
 * Build a complete `Tool` from a partial definition, filling in safe defaults
 * for the commonly-stubbed methods. All tool exports should go through this so
 * that defaults live in one place and callers never need `?.() ?? default`.
 *
 * Defaults (fail-closed where it matters):
 * - `isEnabled` → `true`
 * - `isConcurrencySafe` → `false` (assume not safe)
 * - `isReadOnly` → `false` (assume writes)
 * - `isDestructive` → `false`
 * - `checkPermissions` → `{ behavior: 'allow', updatedInput }` (defer to general permission system)
 * - `toAutoClassifierInput` → `''` (skip classifier — security-relevant tools must override)
 * - `userFacingName` → `name`
 */
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,
  isReadOnly: (_input?: unknown) => false,
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (
    input: { [key: string]: unknown },
    _ctx?: ToolUseContext,
  ): Promise<PermissionResult> =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}

// The defaults type is the ACTUAL shape of TOOL_DEFAULTS (optional params so
// both 0-arg and full-arg call sites type-check — stubs varied in arity and
// tests relied on that), not the interface's strict signatures.
export type ToolDefaults = typeof TOOL_DEFAULTS

// D infers the concrete object-literal type from the call site. The
// constraint provides contextual typing for method parameters; `any` in
// constraint position is structural and never leaks into the return type.
// BuiltTool<D> mirrors runtime `{...TOOL_DEFAULTS, ...def}` at the type level.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyToolDef = ToolDef<any, any, any>

export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  // The runtime spread is straightforward; the `as` bridges the gap between
  // the structural-any constraint and the precise BuiltTool<D> return. The
  // type semantics are proven by the 0-error typecheck across all 60+ tools.
  const wrappedDef =
    isCacheableTool(def.name) && def.call
      ? {
          ...def,
          call: wrapCallWithCache(
            def.name,
            def.call.bind(def),
            def.bypassResultCache?.bind(def),
            def.onCacheHit?.bind(def),
          ),
        }
      : def
  return {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
    ...wrappedDef,
  } as BuiltTool<D>
}

/**
 * Wraps a tool.call with the local result cache. Bypasses on:
 *   - CLAUDIN_DISABLE_TOOL_RESULT_CACHE=1 (env opt-out)
 *   - the tool's own bypassResultCache(input, context) predicate
 *   - newMessages or contextModifier present (declared side effects)
 *   - noResultCache on the result (transcript-dependent validity)
 * Hit replay returns a fresh ToolResult with the cached data + mcpMeta;
 * tool_use_id is reapplied at the mapToolResultToToolResultBlockParam
 * call site, so byte-identity rules per-provider are unchanged.
 *
 * CRITICAL for tool authors: a cache hit short-circuits BEFORE call(), so
 * any freshness/validity logic INSIDE call() is silently skipped on replay
 * for the TTL window. If a result's honesty depends on transcript state
 * (e.g. a dedup stub pointing at an earlier tool_result that clipping or
 * server clearing can wipe), return it with noResultCache: true — testing
 * with the cache disabled will not surface this bypass.
 *
 * noResultCache alone is NOT enough when the validity logic must run on a
 * LATER call than the one that produced the cacheable result: the entry to
 * suppress belongs to an earlier, perfectly cacheable call. That is what
 * bypassResultCache is for — it runs before the lookup, so call() stays
 * reachable, and it also suppresses the store so a bypassing call leaves no
 * entry behind for the next one.
 *
 * A bypass does NOT delete or refresh the entry already sitting in the cache;
 * it steps around it. Once the tool stops bypassing — the condition cleared, or
 * the per-context state the predicate keys on was lost — that older entry is
 * live again until its TTL expires. A tool whose staleness matters beyond the
 * TTL must invalidate explicitly (invalidateForPath) rather than lean on this.
 */
function wrapCallWithCache<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Fn extends (...args: any[]) => Promise<ToolResult<unknown>>,
>(
  toolName: string,
  origCall: Fn,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bypass?: (input: any, context: any) => boolean,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onHit?: (input: any, context: any, data: any) => void,
): Fn {
  const wrapped = async (...args: Parameters<Fn>): Promise<ToolResult<unknown>> => {
    if (isCacheDisabled()) return origCall(...args)
    const input = args[0]
    // A throwing hook must not take the tool call down with it — this wrapper
    // sits in front of every cacheable tool, and a cache optimisation is never
    // worth failing the user's request over. Falling through means "use the
    // cache as before", the pre-hook behavior.
    let skipCache = false
    if (bypass) {
      try {
        skipCache = bypass(input, args[1])
      } catch (e) {
        // logError takes a single argument here, so name the source inside the
        // error rather than dropping the context: a bare stack from this frame
        // says nothing about WHICH tool's predicate misbehaved.
        logError(
          new Error(
            `${toolName}.bypassResultCache threw; falling back to normal caching`,
            { cause: e },
          ),
        )
      }
    }
    if (skipCache) return origCall(...args)
    const hit = getCached(toolName, input)
    if (hit) {
      if (onHit) {
        try {
          onHit(input, args[1], hit.data)
        } catch (e) {
          logError(
            new Error(
              `${toolName}.onCacheHit threw; serving the cached result`,
              { cause: e },
            ),
          )
        }
      }
      return { data: hit.data, mcpMeta: hit.mcpMeta }
    }
    const result = await origCall(...args)
    if (
      !result.newMessages?.length &&
      !result.contextModifier &&
      !result.noResultCache
    ) {
      setCached(toolName, input, result.data, result.mcpMeta)
    }
    return result
  }
  return wrapped as Fn
}
