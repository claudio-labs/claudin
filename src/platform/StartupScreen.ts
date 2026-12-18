/**
 * Claudin startup screen — compact pixel-art logo + provider/cwd lines.
 * Called once at CLI startup before the Ink UI renders.
 */

import os from 'os'

import { readLatestVersion } from 'src/platform/install/latestVersionCache.js'
import { gt } from 'src/shared/semver.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { isLocalProviderUrl, resolveProviderRequest } from 'src/providers/presets/providerConfig.js'
import { getLocalOpenAICompatibleProviderLabel } from 'src/providers/presets/providerDiscovery.js'
import { parseUserSpecifiedModel, renderModelName } from 'src/providers/model/model.js'
import { formatEffortSuffix, getDisplayedEffortLabel, getInitialEffortSetting, modelSupportsEffort, type AdaptiveEffort, type EffortLevel } from 'src/providers/effort/effort.js'

const UNCONFIGURED_PLACEHOLDER = '—'

declare const MACRO: { VERSION: string; DISPLAY_VERSION?: string }

const ESC = '\x1b['
const RESET = `${ESC}0m`
const DIM = `${ESC}2m`
const BOLD = `${ESC}1m`
const GREEN = `${ESC}32m`

type RGB = [number, number, number]
const rgb = (r: number, g: number, b: number) => `${ESC}38;2;${r};${g};${b}m`

// ─── Colors ───────────────────────────────────────────────────────────────────

const BLUE: RGB = [79, 165, 252]
const BLUE_DARK: RGB = [60, 113, 198]

// ─── Pixel-art logo ───────────────────────────────────────────────────────────

/**
 * 3-row blue pixel-art robot using half-block chars (█ ▜ ▝).
 * Each cell encodes two stacked pixel rows: foreground = blue,
 * terminal background fills eye/mouth holes.
 *
 * Rows are space-padded to the same width so the text column lines up.
 * See LOGO_LINES for the character layout (3 rows).
 */
const LOGO_LINES: string[] = [
  '▐▛███▜▌',
  '▐█████▌',
  ' ▘▘ ▝▝ ',
]

const LOGO_SHADES: RGB[] = [BLUE, BLUE, BLUE, BLUE_DARK]

/**
 * Visible width of the logo block (ANSI-stripped). Each character in
 * LOGO_LINES occupies one terminal cell; lines are space-padded to the
 * same length, so this stays constant.
 */
const LOGO_WIDTH = LOGO_LINES[0].length

// ─── Provider detection ───────────────────────────────────────────────────────

export function detectProvider(modelOverride?: string): { name: string; model: string; baseUrl: string; isLocal: boolean; effort?: EffortLevel | AdaptiveEffort } {
  const provider = tryGetActiveProvider()

  // No active profile — keep the banner honest instead of guessing Anthropic.
  // The wizard or migration banner takes over right after.
  if (!provider) {
    return {
      name: 'Not configured',
      model: modelOverride ? parseUserSpecifiedModel(modelOverride) : UNCONFIGURED_PLACEHOLDER,
      baseUrl: UNCONFIGURED_PLACEHOLDER,
      isLocal: false,
    }
  }

  const transport = provider.transport
  const baseUrl = provider.baseUrl
  const rawModel = modelOverride || provider.model
  const isLocal = isLocalProviderUrl(baseUrl)
  const extrasEffort = provider.extras?.reasoningEffort

  switch (transport) {
    case 'gemini':
    case 'mistral':
    case 'github_copilot':
      return { name: provider.name, model: rawModel, baseUrl, isLocal: false, effort: extrasEffort }
    case 'bedrock':
    case 'vertex':
    case 'foundry':
      return { name: provider.name, model: parseUserSpecifiedModel(rawModel), baseUrl, isLocal: false, effort: extrasEffort }
    case 'anthropic': {
      const resolvedModel = parseUserSpecifiedModel(rawModel)
      const effort = modelSupportsEffort(resolvedModel)
        ? getDisplayedEffortLabel(resolvedModel, getInitialEffortSetting())
        : undefined
      return { name: provider.name ?? 'Anthropic', model: resolvedModel, baseUrl, isLocal, effort }
    }
    case 'codex_responses':
    case 'openai_compat':
    default: {
      const resolvedRequest = resolveProviderRequest({
        model: rawModel,
        baseUrl,
      })
      const resolvedBaseUrl = resolvedRequest.baseUrl
      const resolvedIsLocal = isLocalProviderUrl(resolvedBaseUrl)

      let name = provider.name
      // Base URL is authoritative — must precede rawModel checks so aggregators
      // (OpenRouter/Together/Groq) aren't mislabelled as DeepSeek/Kimi/etc.
      // when routed to models whose IDs contain a vendor prefix. See issue #855.
      if (/api\.openai\.com/i.test(resolvedBaseUrl)) name = 'OpenAI'
      else if (/openrouter/i.test(resolvedBaseUrl)) name = 'OpenRouter'
      else if (/together/i.test(resolvedBaseUrl)) name = 'Together AI'
      else if (/groq/i.test(resolvedBaseUrl)) name = 'Groq'
      else if (/azure/i.test(resolvedBaseUrl)) name = 'Azure OpenAI'
      else if (/nvidia/i.test(resolvedBaseUrl)) name = 'NVIDIA NIM'
      else if (/minimax/i.test(resolvedBaseUrl)) name = 'MiniMax'
      else if (/api\.kimi\.com/i.test(resolvedBaseUrl)) name = 'Moonshot AI'
      else if (/moonshot/i.test(resolvedBaseUrl)) name = 'Moonshot AI - API'
      else if (/deepseek/i.test(resolvedBaseUrl)) name = 'DeepSeek'
      else if (/mistral/i.test(resolvedBaseUrl)) name = 'Mistral'
      else if (/z\.ai|zhipu/i.test(resolvedBaseUrl)) name = 'Z.AI'
      else if (/gateway\.ai\.cloudflare/i.test(resolvedBaseUrl)) name = 'Cloudflare AI Gateway'
      else if (/cloudflare/i.test(resolvedBaseUrl)) name = 'Cloudflare Workers AI'
      // rawModel fallback — fires only when base URL is generic/custom.
      else if (/nvidia/i.test(rawModel)) name = 'NVIDIA NIM'
      else if (/minimax/i.test(rawModel)) name = 'MiniMax'
      else if (/\bkimi-for-coding\b/i.test(rawModel))
        name = 'Moonshot AI'
      else if (/\bkimi-k/i.test(rawModel) || /moonshot/i.test(rawModel))
        name = 'Moonshot AI - API'
      else if (/deepseek/i.test(rawModel)) name = 'DeepSeek'
      else if (/mistral/i.test(rawModel)) name = 'Mistral'
      else if (/llama/i.test(rawModel)) name = 'Meta Llama'
      else if (/bankr/i.test(resolvedBaseUrl)) name = 'Bankr'
      else if (/bankr/i.test(rawModel)) name = 'Bankr'
      else if (resolvedIsLocal) name = getLocalOpenAICompatibleProviderLabel(resolvedBaseUrl)

      const resolvedEffort = resolvedRequest.reasoning?.effort ?? provider.extras?.reasoningEffort

      return { name, model: resolvedRequest.resolvedModel, baseUrl: resolvedBaseUrl, isLocal: resolvedIsLocal, effort: resolvedEffort }
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatCwd(): string {
  const cwd = process.cwd()
  const home = os.homedir()
  if (cwd === home) return '~'
  if (cwd.startsWith(home + '/')) return '~' + cwd.slice(home.length)
  return cwd
}

function paint(text: string, color: RGB): string {
  return `${rgb(...color)}${text}${RESET}`
}

// ─── Banner builder ───────────────────────────────────────────────────────────

/**
 * Reserved width for the Ink <RawAnsi> wrapper. Banner content is variable
 * width (depends on model name / cwd length), so we pick a generous default
 * that fits typical terminals without forcing horizontal scroll on small ones.
 */
export const STARTUP_BANNER_WIDTH = 80

/**
 * Build the ANSI-escaped lines for the startup banner. Pure function.
 * Layout: 3-row blue pixel-art robot on the left, three info lines on the
 * right — one per logo row, so the banner opens on its first painted row.
 */
export type UpdateNotice = {
  latest: string
}

export function buildStartupBannerLines(
  modelOverride?: string,
  updateNotice?: UpdateNotice,
  /** The robot as Kitty placeholder rows (bannerRobot.ts), drawn in place
   *  of the text robot: the same 7 × 3 cells, so the text column stays. */
  robotRows?: readonly string[] | null,
): string[] {
  const p = detectProvider(modelOverride)
  const out: string[] = []

  const version = MACRO.DISPLAY_VERSION ?? MACRO.VERSION
  const sep = `${DIM}·${RESET}`

  const headerLine = `${BOLD}Claudin${RESET} ${DIM}v${version}${RESET}`
  // Same display name the status bar shows (ProviderModelIndicator renders it
  // through renderModelName), so the two surfaces name the model identically.
  const providerLine = `${p.name} ${sep} ${renderModelName(p.model)}${p.effort ? formatEffortSuffix(p.effort) : ''}`
  const cwdLine = `${DIM}${formatCwd()}${RESET}`

  const textRows: (string | undefined)[] = [
    headerLine,   // top of head — Claudin vX.Y.Z
    providerLine, // face — Provider · model
    cwdLine,      // mouth — cwd
  ]
  const GAP = '   '

  for (let i = 0; i < LOGO_LINES.length; i++) {
    const logoCell = robotRows?.[i] ?? paint(LOGO_LINES[i], LOGO_SHADES[i] ?? BLUE)
    const text = textRows[i]
    out.push(text ? `${logoCell}${GAP}${text}` : logoCell)
  }

  if (updateNotice) {
    out.push(
      `${DIM}▲ New version available ${RESET}${GREEN}(v${updateNotice.latest})${RESET}${DIM}, please run: claudin update${RESET}`,
    )
  }

  return out
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function resolveUpdateNotice(): UpdateNotice | undefined {
  const cache = readLatestVersion()
  if (!cache) return undefined
  const current = MACRO.DISPLAY_VERSION ?? MACRO.VERSION
  if (!current) return undefined
  if (cache.current !== current) return undefined
  try {
    if (!gt(cache.latest, current)) return undefined
  } catch {
    return undefined
  }
  return { latest: cache.latest }
}

let bannerPrinted = false

export function printStartupScreen(modelOverride?: string): void {
  if (process.env.CI || !process.stdout.isTTY) return
  if (bannerPrinted) return
  bannerPrinted = true

  const out = buildStartupBannerLines(modelOverride, resolveUpdateNotice())
  process.stdout.write(out.join('\n') + '\n')
}

// Logo width is exported for downstream consumers that want to render the
// banner with consistent spacing.
export { LOGO_WIDTH as STARTUP_LOGO_WIDTH }

export type StartupBannerLatchInput = {
  /** The latch already fired. It never un-fires. */
  alreadyHidden: boolean
  /** Alt-screen (flicker-free) mode is active. */
  fullscreen: boolean
  /** CLAUDIN_KEEP_STARTUP_BANNER=1 — the killswitch. */
  keepBanner: boolean
  /** The banner is still inside the terminal viewport. */
  visible: boolean
}

/**
 * Conversations whose banner already latched. The latch itself is component
 * state, and a remount starts it over — which a fullscreen lease does to the
 * whole transcript subtree on the way into the alt screen and back. Back on the
 * main screen a fresh banner would render at frame row 0, growing the frame at
 * the TOP and pushing a duplicated stretch into the scrollback. Keyed by
 * conversation so `/clear`, which starts a new one, still brings it back.
 */
const latchedBanners = new Set<string>()

export function rememberStartupBannerLatch(conversationKey: string): void {
  latchedBanners.add(conversationKey)
}

export function isStartupBannerLatched(conversationKey: string): boolean {
  return latchedBanners.has(conversationKey)
}

/**
 * Whether `<StartupBanner/>` should stop rendering, permanently.
 *
 * The banner is frame row 0 and it never leaves the frame on its own — it only
 * scrolls out of the viewport. So any repaint that reaches row 0 puts it back
 * on screen mid-session, which no amount of anchoring in the renderer can
 * prevent while it is still part of the frame. Once it has scrolled away it is
 * already in the user's scrollback and re-rendering it can only duplicate it,
 * so the component drops out of the tree instead.
 *
 * `fullscreen` is not an optimization — it is required. There the banner lives
 * inside the virtualized ScrollBox and "not visible" only means "scrolled past
 * for now"; latching would delete it from a list the user can scroll back up.
 *
 * `/clear` un-latches by remounting: it already bumps `conversationId` for
 * exactly this reason (see clearConversation), and REPL keys the component on
 * it.
 *
 * Kept out of the .tsx on purpose: a module whose import chain reaches
 * src/terminal/ink.js cannot be loaded by `bun test`, so the decision has to
 * live where it can be tested.
 */
export function shouldLatchStartupBanner({
  alreadyHidden,
  fullscreen,
  keepBanner,
  visible,
}: StartupBannerLatchInput): boolean {
  if (alreadyHidden) return true
  if (fullscreen || keepBanner) return false
  return !visible
}
