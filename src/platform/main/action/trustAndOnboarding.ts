// Action handler — Block E: trust dialog + onboarding + login refresh +
// org validation. Extracted from src/platform/main.tsx (ROADMAP 11g Fase 7c.4).
//
// Only runs in the interactive path (`!isNonInteractiveSession`). Creates
// the Ink root + render handles, runs the trust/onboarding flow, gates
// remote-control entitlement, dispatches the snapshot-update dialog,
// refreshes auth-dependent caches after login, runs the provider auto-
// wizard, and finally validates force-login org membership.
//
// No profileCheckpoint(...) calls inside — Block E sits between
// `action_commands_loaded` and `action_mcp_configs_loaded` and neither
// boundary is moved.

import { feature } from 'bun:bundle';
import chalk from 'chalk';
import React from 'react';
import { refreshPolicyLimits } from 'src/platform/policyLimits/index.js';
import { refreshRemoteManagedSettings } from 'src/platform/remoteManagedSettings/index.js';
import { validateForceLoginOrg } from 'src/providers/auth/auth.js';
import { logForDebugging } from 'src/shared/debug.js';
import { resetUserCache } from 'src/shared/user.js';
import type { Root } from 'src/terminal/ink.js';
import type { FpsMetrics } from 'src/terminal/render/fpsTracker.js';
import type { StatsStore } from 'src/terminal/contexts/stats.js';
import type { ChannelEntry } from 'src/platform/bootstrap/state.js';
import type { InternalPermissionMode } from 'src/shared/types/permissions.js';
import { exitWithError, getRenderContext, showSetupDialog, showSetupScreens } from 'src/terminal/interactiveHelpers.js';
import { profileCheckpoint } from 'src/platform/startupProfiler.js';
import type { AgentDefinitionsBundle } from 'src/platform/main/action/setupAgent.js';
import type { StartupSurfaces } from 'src/platform/foreignConfig/startup.js';
import { findGitRoot } from 'src/vcs/git/git.js';

export type RunTrustAndOnboardingInput = {
  permissionMode: InternalPermissionMode;
  allowDangerouslySkipPermissions: boolean;
  commands: Awaited<ReturnType<typeof import('src/commands/commands.js').getCommands>>;
  devChannels: ChannelEntry[] | undefined;
  remoteControlOption: boolean | string | undefined;
  mainThreadAgentDefinition: AgentDefinitionsBundle['activeAgents'][number] | undefined;
  /** The session's `--agents`, kept when a harness choice reloads the agents. */
  cliAgents: AgentDefinitionsBundle['activeAgents'];
  currentCwd: string;
  prompt: string | undefined;
  inputPrompt: string | AsyncIterable<string>;
};

export type RunTrustAndOnboardingResult = {
  root: Root;
  getFpsMetrics: () => FpsMetrics | undefined;
  stats: StatsStore;
  remoteControl: boolean;
  prompt: string | undefined;
  inputPrompt: string | AsyncIterable<string>;
  /** The commands and agents read again after the harness question, when it changed them. */
  reloaded: StartupSurfaces | null;
};

/**
 * Block E. Interactive-only — the caller MUST gate on
 * `!isNonInteractiveSession` before invoking.
 */
export async function runTrustAndOnboarding(
  input: RunTrustAndOnboardingInput,
): Promise<RunTrustAndOnboardingResult> {
  const {
    permissionMode,
    allowDangerouslySkipPermissions,
    commands,
    devChannels,
    remoteControlOption,
  } = input;
  let prompt = input.prompt;
  const inputPrompt = input.inputPrompt;

  profileCheckpoint('trust_onboarding_start');
  const renderCtx = getRenderContext(false);
  const getFpsMetrics = renderCtx.getFpsMetrics;
  const stats = renderCtx.stats;
  profileCheckpoint('trust_render_ctx_ready');
  const { createRoot } = await import('src/terminal/ink.js');
  profileCheckpoint('trust_ink_imported');
  const root = await createRoot(renderCtx.renderOptions);
  profileCheckpoint('trust_ink_root_created');

  const onboardingShown = await showSetupScreens(
    root,
    permissionMode,
    allowDangerouslySkipPermissions,
    commands,
    devChannels,
  );
  profileCheckpoint('trust_setup_screens_done');

  // A project set up for several other agents asks whose config to read.
  // After trust, and for every provider, unlike the dialogs above. Imported
  // here, as those are, so the picker and its inventory load only when a
  // session is interactive.
  const { askHarnessAtStartup } = await import('src/platform/foreignConfig/startup.js');
  const reloaded = await askHarnessAtStartup(
    <T>(render: (done: (result: T) => void) => React.ReactNode) => showSetupDialog<T>(root, render),
    input.currentCwd,
    findGitRoot(input.currentCwd) ?? input.currentCwd,
    input.cliAgents,
  );

  // Now that trust is established, resolve the --remote-control / --rc
  // entitlement gate.
  let remoteControl = false;
  if (feature('BRIDGE_MODE') && remoteControlOption !== undefined) {
    const { getBridgeDisabledReason } = await import('src/platform/bridge/bridgeEnabled.js');
    const disabledReason = await getBridgeDisabledReason();
    remoteControl = disabledReason === null;
    if (disabledReason) {
      process.stderr.write(chalk.yellow(`${disabledReason}\n--rc flag ignored.\n`));
    }
  }

  // Skip executing /login if we just completed onboarding for it
  if (onboardingShown && typeof prompt === 'string' && prompt.trim().toLowerCase() === '/login') {
    prompt = '';
  }
  if (onboardingShown) {
    // Refresh auth-dependent services now that the user has logged in during onboarding.
    // Keep in sync with the post-login logic in src/commands/login/ — this fork
    // only received the declaration (login.d.ts), not the implementation.
    void refreshRemoteManagedSettings();
    void refreshPolicyLimits();
    resetUserCache();
  }

  // Auto-wizard when no provider profile exists and Onboarding didn't
  // already render ProviderManager. Onboarding embeds ProviderManager as
  // its OAuth step on fresh installs; opening it again here would force
  // the user through provider selection twice when they intentionally
  // skipped during Onboarding.
  try {
    const { getActiveProviderProfile, getProviderProfiles } = await import('src/providers/presets/providerProfiles.js');
    const hasProfiles = getProviderProfiles().length > 0 || Boolean(getActiveProviderProfile());
    if (!hasProfiles && !onboardingShown) {
      const { showSetupDialog } = await import('src/terminal/interactiveHelpers.js');
      const { ProviderManager } = await import('src/providers/ui/ProviderManager.js');
      await showSetupDialog<void>(root, done => (
        React.createElement(ProviderManager, {
          mode: 'first-run' as const,
          onDone: () => done(),
        })
      ));
    }
  } catch (e) {
    logForDebugging(`[provider-wizard] auto-wizard failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Ctrl+L-style clear after the first-run wizard finishes. Disabled by
  // default (matches cli.tsx); opt in with CLAUDIN_CLEAR_ON_START=1. The
  // banner itself is rendered by Ink (<StartupBanner /> in REPL.tsx) so it
  // scrolls naturally into scrollback as content grows.
  try {
    const { tryGetActiveProvider } = await import('src/providers/presets/activeProvider.js');
    if (tryGetActiveProvider() && process.stdout.isTTY && process.env.CLAUDIN_CLEAR_ON_START === '1') {
      const { clearTerminal } = await import('src/terminal/ink/clearTerminal.js');
      process.stdout.write(clearTerminal);
    }
  } catch (e) {
    logForDebugging(`[startup-clear] failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  profileCheckpoint('trust_before_org_validation');
  const orgValidation = await validateForceLoginOrg();
  profileCheckpoint('trust_after_org_validation');
  if (!orgValidation.valid) {
    await exitWithError(root, orgValidation.message);
  }

  return {
    root,
    getFpsMetrics,
    stats,
    remoteControl,
    prompt,
    inputPrompt,
    reloaded,
  };
}
