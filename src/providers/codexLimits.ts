/**
 * The Codex plan's usage windows as the last response reported them: the
 * `x-codex-*` headers over HTTP, the `codex.rate_limits` event over the
 * socket (both normalized by usage/codexUsage.ts into the type /usage shows).
 * Fed only by the Codex shim; read by the in-REPL limit warning.
 *
 * The store also runs the warning policy, so a threshold is announced once
 * however many renders read it: the Codex CLI's 75/90/95%, once per window.
 *
 * Each account has its own: what is recorded and read is the active profile's.
 */
import isEqual from 'lodash-es/isEqual.js'

import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import {
  type CodexUsageData,
  type CodexUsageWindow,
} from 'src/providers/usage/codexUsage.js'
import {
  crossedThreshold,
  formatWindowDuration,
  type LimitWindow,
  type ThresholdState,
} from 'src/providers/usageWarnings.js'

type AccountLimits = {
  current: CodexUsageData
  thresholds: ThresholdState
  announced?: { id: number; window: LimitWindow }
}

const byProfile = new Map<string | undefined, AccountLimits>()
let announcements = 0
const listeners = new Set<() => void>()

function activeLimits(): AccountLimits | undefined {
  return byProfile.get(tryGetActiveProvider()?.profileId)
}

function toLimitWindow(
  key: string,
  window: CodexUsageWindow,
): LimitWindow {
  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN
  return {
    key,
    label: formatWindowDuration(window.windowMinutes, 'usage'),
    usedPercent: window.usedPercent,
    resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : undefined,
  }
}

/** Every window the data names, keyed stably across responses. */
export function codexLimitWindows(data: CodexUsageData): LimitWindow[] {
  const windows: LimitWindow[] = []
  for (const snapshot of data.snapshots) {
    if (snapshot.primary) windows.push(toLimitWindow(`${snapshot.limitName}:primary`, snapshot.primary))
    if (snapshot.secondary) windows.push(toLimitWindow(`${snapshot.limitName}:secondary`, snapshot.secondary))
  }
  return windows
}

/** What the last Codex response said; a repeat of it notifies nobody. */
export function recordCodexLimits(data: CodexUsageData | undefined): void {
  const previous = activeLimits()
  if (!data || data.snapshots.length === 0 || isEqual(data, previous?.current)) return
  const crossed = crossedThreshold(codexLimitWindows(data), previous?.thresholds ?? {})
  byProfile.set(tryGetActiveProvider()?.profileId, {
    current: data,
    thresholds: crossed.state,
    announced: crossed.window ? { id: ++announcements, window: crossed.window } : previous?.announced,
  })
  for (const listener of listeners) listener()
}

export function getCodexLimits(): CodexUsageData | undefined {
  return activeLimits()?.current
}

/** The last threshold crossing, with an id that changes once per crossing. */
export function getCodexAnnouncement(): { id: number; window: LimitWindow } | undefined {
  return activeLimits()?.announced
}

export function subscribeCodexLimits(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function resetCodexLimitsForTesting(): void {
  byProfile.clear()
  listeners.clear()
}
