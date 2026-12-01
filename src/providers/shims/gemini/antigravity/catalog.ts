/**
 * The account's model list from `fetchAvailableModels`, read the way agy's
 * picker reads it: the ids in `agentModelSorts`, enabled ones only, and the
 * `groupedModels` families (`gemini-4-hydrogen` with `-low` … `-xhigh`)
 * folded into one entry whose variant the session effort picks. Each model
 * carries its own thinking setting — a `thinkingLevel` (1 LOW, 2 MEDIUM,
 * 3 HIGH, any other number as it is: xhigh is 100) or a `thinkingBudget`
 * (Claude 1024, GPT-OSS 8192) — and its token limits.
 *
 * Held in memory for the login (codeAssist.ts drops it on a new sign-in);
 * the transport loads it before its first request and /model refreshes it.
 * Its token limits answer the context-window lookup only while an
 * Antigravity profile is active, so they never size another provider's
 * model of the same name. reasoningCatalog.ts asks it for a family's levels,
 * so it imports nothing from there but a type.
 */
import type { CatalogEffortValue } from 'src/providers/model/reasoningCatalog.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import type { AntigravityModelFamily } from 'src/providers/shims/gemini/antigravity/identity.js'
import { isAntigravityBaseUrl } from 'src/providers/shims/gemini/endpoints.js'

export type AntigravityModel = {
  id: string
  displayName: string
  contextWindow?: number
  maxOutputTokens?: number
  modelEnum?: string
  family: AntigravityModelFamily
  thinkingLevel?: number
  thinkingBudget?: number
  /** From the list's `quotaInfo`: the fraction of the model's window left, and when it resets. */
  quotaRemainingFraction?: number
  quotaResetTime?: string
}

type AntigravityPickerEntry = {
  /** The family (`gemini-4-hydrogen`) or a model id. */
  value: string
  label: string
  /** For a family, the variant each effort level sends. */
  variants?: ReadonlyArray<{ effort: CatalogEffortValue; modelId: string }>
}

export type AntigravityCatalog = {
  models: ReadonlyMap<string, AntigravityModel>
  entries: readonly AntigravityPickerEntry[]
  defaultModel?: string
  smallFastModel?: string
}

type Raw = Record<string, unknown>

const EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh'])
const LEVEL_NAMES: Readonly<Record<number, string>> = { 1: 'LOW', 2: 'MEDIUM', 3: 'HIGH' }

function record(value: unknown): Raw {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function fraction(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
}

function familyOf(model: Raw): AntigravityModelFamily {
  const provider = String(model.apiProvider ?? '')
  if (provider.includes('ANTHROPIC')) return 'claude'
  return provider.includes('GOOGLE') ? 'gemini' : 'other'
}

function parseModel(id: string, raw: Raw): AntigravityModel {
  const quota = record(raw.quotaInfo)
  const remaining = fraction(quota.remainingFraction)
  return {
    id,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : id,
    ...(positive(raw.maxTokens) && { contextWindow: positive(raw.maxTokens) }),
    ...(positive(raw.maxOutputTokens) && { maxOutputTokens: positive(raw.maxOutputTokens) }),
    ...(typeof raw.model === 'string' && { modelEnum: raw.model }),
    family: familyOf(raw),
    ...(positive(raw.thinkingLevel) && { thinkingLevel: positive(raw.thinkingLevel) }),
    ...(positive(raw.thinkingBudget) && { thinkingBudget: positive(raw.thinkingBudget) }),
    ...(remaining !== undefined && { quotaRemainingFraction: remaining }),
    ...(typeof quota.resetTime === 'string' && { quotaResetTime: quota.resetTime }),
  }
}

export function parseAntigravityCatalog(data: unknown): AntigravityCatalog {
  const root = record(data)
  const rawModels = record(root.models)
  const models = new Map<string, AntigravityModel>()
  for (const [id, raw] of Object.entries(rawModels)) {
    if (raw && typeof raw === 'object') models.set(id, parseModel(id, record(raw)))
  }
  const usable = (id: unknown): id is string =>
    typeof id === 'string' && models.has(id) && record(rawModels[id]).disabled !== true

  const groups = record(root.groupedModels)
  const sortedIds = list(record(list(root.agentModelSorts)[0]).groups).flatMap(group => list(record(group).modelIds))
  const entries: AntigravityPickerEntry[] = []
  const seen = new Set<string>()
  for (const id of sortedIds) {
    if (!usable(id)) continue
    const family = Object.keys(groups).find(name => id.startsWith(`${name}-`) && EFFORTS.has(id.slice(name.length + 1)))
    if (family) {
      if (seen.has(family)) continue
      seen.add(family)
      const group = record(groups[family])
      const variants = list(group.supportedThinkingLevels)
        .map(level => String(record(level).thinkingSuffix))
        .map(suffix => ({ effort: suffix as CatalogEffortValue, modelId: `${family}-${suffix}` }))
        .filter(variant => EFFORTS.has(variant.effort) && usable(variant.modelId))
      const label = typeof group.displayName === 'string' ? group.displayName : family
      entries.push({ value: family, label, variants })
    } else if (!seen.has(id)) {
      seen.add(id)
      entries.push({ value: id, label: models.get(id)!.displayName })
    }
  }

  const defaultId = typeof root.defaultAgentModelId === 'string' ? root.defaultAgentModelId : undefined
  const defaultEntry = entries.find(entry => entry.value === defaultId || entry.variants?.some(v => v.modelId === defaultId))
  const flashLite = list(record(root.tieredModelIds).flashLite).find(usable)
  return {
    models,
    entries,
    ...(defaultEntry && { defaultModel: defaultEntry.value }),
    ...(flashLite && { smallFastModel: flashLite }),
  }
}

let current: AntigravityCatalog | null = null

export function setAntigravityCatalog(catalog: AntigravityCatalog | null): void {
  current = catalog
}

export function getAntigravityCatalog(): AntigravityCatalog | null {
  return current
}

/** The effort levels a family offers, low to high; undefined for a single model. */
export function antigravityEffortValues(model: string): readonly CatalogEffortValue[] | undefined {
  const variants = current?.entries.find(entry => entry.value === model)?.variants
  return variants && variants.length > 0 ? variants.map(variant => variant.effort) : undefined
}

/** The id to send for `model`: itself when the list has it, else the list's default. */
export function antigravityModelOrDefault(model: string): string {
  if (!current || current.models.has(model) || current.entries.some(entry => entry.value === model)) return model
  return current.defaultModel ?? model
}

/**
 * The model a request sends: the family's variant for `effort`, a level the
 * family offers (clampEffortToValues snaps it there), else its highest; or
 * the id itself.
 */
export function resolveAntigravityModel(model: string, effort: string | undefined): AntigravityModel | undefined {
  const variants = current?.entries.find(candidate => candidate.value === model)?.variants
  if (variants && variants.length > 0) {
    const variant = variants.find(candidate => candidate.effort === effort) ?? variants.at(-1)!
    return current!.models.get(variant.modelId)
  }
  return current?.models.get(model)
}

/**
 * A model's token limits from the account's list — a family's are its
 * highest variant's — while the active profile is Antigravity's.
 */
export function antigravityModelLimits(model: string): { contextWindow?: number; maxOutputTokens?: number } | undefined {
  if (!current || !isAntigravityBaseUrl(tryGetActiveProvider()?.baseUrl)) return undefined
  const top = current.entries.find(entry => entry.value === model)?.variants?.at(-1)?.modelId
  const found = current.models.get(top ?? model)
  return found && { contextWindow: found.contextWindow, maxOutputTokens: found.maxOutputTokens }
}

/** `generationConfig.thinkingConfig` for a resolved model, as agy sends it. */
export function antigravityThinkingConfig(
  model: AntigravityModel,
  thinkingDisabled: boolean,
): Record<string, unknown> | undefined {
  const includeThoughts = !thinkingDisabled
  if (model.thinkingBudget) return { includeThoughts, thinkingBudget: model.thinkingBudget }
  if (model.thinkingLevel) {
    return { includeThoughts, thinkingLevel: LEVEL_NAMES[model.thinkingLevel] ?? model.thinkingLevel }
  }
  return undefined
}
