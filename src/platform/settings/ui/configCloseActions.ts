// What closing /config does: the Enter summary and the Esc revert, moved out of Config.tsx's handleSaveAndClose and revertChanges.
import { feature } from 'bun:bundle';
import type * as React from 'react';
import chalk from 'chalk';
import { type GlobalConfig, type OutputStyle, saveGlobalConfig } from 'src/platform/config/config.js';
import { normalizeApiKeyForConfig } from 'src/providers/auth/authPortable.js';
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js';
import { transitionPlanAutoMode } from 'src/permissions/permissionSetup.js';
import { collapsedEditTools, formatCollapsedEditTools } from 'src/agent/tools/collapseEditTools.js';
import { updateSettingsForSource } from 'src/platform/settings/settings.js';
import type { SettingsJson } from 'src/platform/settings/types.js';
import { getUserMsgOptIn, setUserMsgOptIn } from 'src/platform/bootstrap/state.js';
import type { AppState } from 'src/terminal/state/AppStateStore.js';
import type { ThemeSetting } from 'src/terminal/theme/theme.js';
type ConfigChangeSummaryDeps = {
  changes: {
    [key: string]: unknown;
  };
  initialConfig: React.RefObject<GlobalConfig>;
  globalConfig: GlobalConfig;
  initialOutputStyle: React.RefObject<OutputStyle>;
  currentOutputStyle: OutputStyle;
  initialLanguage: React.RefObject<string | undefined>;
  currentLanguage: string | undefined;
  initialSettingsData: React.RefObject<SettingsJson>;
  settingsData: SettingsJson;
};
export function summarizeConfigChanges({
  changes,
  initialConfig,
  globalConfig,
  initialOutputStyle,
  currentOutputStyle,
  initialLanguage,
  currentLanguage,
  initialSettingsData,
  settingsData
}: ConfigChangeSummaryDeps): string[] {
  // Log any changes that were made
  // TODO: Make these proper messages
  const formattedChanges: string[] = Object.entries(changes).map(([key, value_2]) => {
    return `Set ${key} to ${chalk.bold(value_2)}`;
  });
  // Check for API key changes.
  const activeProfile_save = tryGetActiveProvider();
  const profileApiKey_save =
    activeProfile_save?.transport === 'anthropic' ? activeProfile_save.apiKey?.trim() : undefined;
  const effectiveApiKey = profileApiKey_save;
  const initialUsingCustomKey = Boolean(effectiveApiKey && initialConfig.current.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(effectiveApiKey)));
  const currentUsingCustomKey = Boolean(effectiveApiKey && globalConfig.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(effectiveApiKey)));
  if (initialUsingCustomKey !== currentUsingCustomKey) {
    formattedChanges.push(`${currentUsingCustomKey ? 'Enabled' : 'Disabled'} custom API key`);
  }
  if (globalConfig.theme !== initialConfig.current.theme) {
    formattedChanges.push(`Set theme to ${chalk.bold(globalConfig.theme)}`);
  }
  if (globalConfig.preferredNotifChannel !== initialConfig.current.preferredNotifChannel) {
    formattedChanges.push(`Set notifications to ${chalk.bold(globalConfig.preferredNotifChannel)}`);
  }
  if (currentOutputStyle !== initialOutputStyle.current) {
    formattedChanges.push(`Set output style to ${chalk.bold(currentOutputStyle)}`);
  }
  if (currentLanguage !== initialLanguage.current) {
    formattedChanges.push(`Set response language to ${chalk.bold(currentLanguage ?? 'Default (English)')}`);
  }
  if (globalConfig.editorMode !== initialConfig.current.editorMode) {
    formattedChanges.push(`Set editor mode to ${chalk.bold(globalConfig.editorMode || 'emacs')}`);
  }
  if (globalConfig.diffTool !== initialConfig.current.diffTool) {
    formattedChanges.push(`Set diff tool to ${chalk.bold(globalConfig.diffTool)}`);
  }
  if (globalConfig.autoConnectIde !== initialConfig.current.autoConnectIde) {
    formattedChanges.push(`${globalConfig.autoConnectIde ? 'Enabled' : 'Disabled'} auto-connect to IDE`);
  }
  if (globalConfig.autoInstallIdeExtension !== initialConfig.current.autoInstallIdeExtension) {
    formattedChanges.push(`${globalConfig.autoInstallIdeExtension ? 'Enabled' : 'Disabled'} auto-install IDE extension`);
  }
  if (globalConfig.claudeAiConnectorsEnabled !== initialConfig.current.claudeAiConnectorsEnabled) {
    formattedChanges.push(`${globalConfig.claudeAiConnectorsEnabled !== false ? 'Enabled' : 'Disabled'} claude.ai connectors (applies on restart)`);
  }
  for (const { id, name } of globalConfig.providerProfiles ?? []) {
    const before = initialConfig.current.providerProfiles?.find(profile => profile.id === id);
    if (before && before.name !== name) {
      formattedChanges.push(`Renamed account ${before.name} to ${chalk.bold(name)}`);
    }
  }
  if (globalConfig.autoCompactEnabled !== initialConfig.current.autoCompactEnabled) {
    formattedChanges.push(`${globalConfig.autoCompactEnabled ? 'Enabled' : 'Disabled'} auto-compact`);
  }
  if (globalConfig.thinkingHistoryRedactionEnabled !== initialConfig.current.thinkingHistoryRedactionEnabled) {
    formattedChanges.push(`${globalConfig.thinkingHistoryRedactionEnabled ? 'Enabled' : 'Disabled'} thinking history redaction`);
  }
  if (globalConfig.narrationHistoryRedactionEnabled !== initialConfig.current.narrationHistoryRedactionEnabled) {
    formattedChanges.push(`${globalConfig.narrationHistoryRedactionEnabled ? 'Enabled' : 'Disabled'} narration history redaction`);
  }
  if (globalConfig.toolResultSummarizerEnabled !== initialConfig.current.toolResultSummarizerEnabled) {
    formattedChanges.push(`${globalConfig.toolResultSummarizerEnabled ? 'Enabled' : 'Disabled'} tool result compaction`);
  }
  if (globalConfig.autoBackgroundAgentsEnabled !== initialConfig.current.autoBackgroundAgentsEnabled) {
    formattedChanges.push(`${globalConfig.autoBackgroundAgentsEnabled === true ? 'Enabled' : 'Disabled'} auto-background agents`);
  }
  if (globalConfig.workflowsDefaultBackground !== initialConfig.current.workflowsDefaultBackground) {
    formattedChanges.push(`${globalConfig.workflowsDefaultBackground === true ? 'Enabled' : 'Disabled'} workflows run in background`);
  }
  if (globalConfig.bashOutputFilterEnabled !== initialConfig.current.bashOutputFilterEnabled) {
    formattedChanges.push(`${globalConfig.bashOutputFilterEnabled !== false ? 'Enabled' : 'Disabled'} bash output filter`);
  }
  if (globalConfig.bashOutputFilterCapEnabled !== initialConfig.current.bashOutputFilterCapEnabled) {
    formattedChanges.push(`${globalConfig.bashOutputFilterCapEnabled !== false ? 'Enabled' : 'Disabled'} bash output line cap`);
  }
  if (globalConfig.repeatedFailureHintEnabled !== initialConfig.current.repeatedFailureHintEnabled) {
    formattedChanges.push(`${globalConfig.repeatedFailureHintEnabled !== false ? 'Enabled' : 'Disabled'} repeated-failure hint`);
  }
  const collapsedEdits = formatCollapsedEditTools(collapsedEditTools(globalConfig));
  if (collapsedEdits !== formatCollapsedEditTools(collapsedEditTools(initialConfig.current))) {
    formattedChanges.push(`Set collapse edits to ${chalk.bold(collapsedEdits)}`);
  }
  if (globalConfig.respectGitignore !== initialConfig.current.respectGitignore) {
    formattedChanges.push(`${globalConfig.respectGitignore ? 'Enabled' : 'Disabled'} respect .gitignore in file picker`);
  }
  if (globalConfig.copyFullResponse !== initialConfig.current.copyFullResponse) {
    formattedChanges.push(`${globalConfig.copyFullResponse ? 'Enabled' : 'Disabled'} always copy full response`);
  }
  if (globalConfig.copyOnSelect !== initialConfig.current.copyOnSelect) {
    formattedChanges.push(`${globalConfig.copyOnSelect ? 'Enabled' : 'Disabled'} copy on select`);
  }
  if (globalConfig.flickerFreeMode !== initialConfig.current.flickerFreeMode) {
    formattedChanges.push(`Set terminal UI renderer to ${chalk.bold(globalConfig.flickerFreeMode ? 'fullscreen' : 'default')}`);
  }
  if (globalConfig.renderFrameRate !== initialConfig.current.renderFrameRate) {
    formattedChanges.push(`Set frame rate to ${chalk.bold(globalConfig.renderFrameRate ?? 'auto')} (applies on restart)`);
  }
  if (globalConfig.nerdFontIcons !== initialConfig.current.nerdFontIcons) {
    formattedChanges.push(`Set Nerd Font icons to ${chalk.bold(globalConfig.nerdFontIcons ?? 'auto')}`);
  }
  if (globalConfig.terminalProgressBarEnabled !== initialConfig.current.terminalProgressBarEnabled) {
    formattedChanges.push(`${globalConfig.terminalProgressBarEnabled ? 'Enabled' : 'Disabled'} terminal progress bar`);
  }
  if (globalConfig.showTurnDuration !== initialConfig.current.showTurnDuration) {
    formattedChanges.push(`${globalConfig.showTurnDuration ? 'Enabled' : 'Disabled'} turn duration`);
  }
  if (globalConfig.remoteControlAtStartup !== initialConfig.current.remoteControlAtStartup) {
    const remoteLabel = globalConfig.remoteControlAtStartup === undefined ? 'Reset Remote Control to default' : `${globalConfig.remoteControlAtStartup ? 'Enabled' : 'Disabled'} Remote Control for all sessions`;
    formattedChanges.push(remoteLabel);
  }
  if (settingsData?.autoUpdatesChannel !== initialSettingsData.current?.autoUpdatesChannel) {
    formattedChanges.push(`Set auto-update channel to ${chalk.bold(settingsData?.autoUpdatesChannel ?? 'latest')}`);
  }
  return formattedChanges;
}
type ConfigRevertDeps = {
  themeSetting: ThemeSetting;
  initialThemeSetting: React.RefObject<ThemeSetting>;
  setTheme: (setting: ThemeSetting) => void;
  initialConfig: React.RefObject<GlobalConfig>;
  initialLocalSettings: SettingsJson | null;
  initialUserSettings: SettingsJson | null;
  initialAppState: Pick<AppState, 'mainLoopModel' | 'mainLoopModelForSession' | 'verbose' | 'thinkingEnabled' | 'fastMode' | 'promptSuggestionEnabled' | 'isBriefOnly' | 'replBridgeEnabled' | 'replBridgeOutboundOnly' | 'settings'>;
  setAppState: (f: (prev: AppState) => AppState) => void;
  initialUserMsgOptIn: boolean;
};
export function revertConfigChanges({
  themeSetting,
  initialThemeSetting,
  setTheme,
  initialConfig,
  initialLocalSettings,
  initialUserSettings,
  initialAppState,
  setAppState,
  initialUserMsgOptIn
}: ConfigRevertDeps): void {
  // Theme: restores ThemeProvider React state. Must run before the global
  // config overwrite since setTheme internally calls saveGlobalConfig with
  // a partial update — we want the full snapshot to be the last write.
  if (themeSetting !== initialThemeSetting.current) {
    setTheme(initialThemeSetting.current);
  }
  // Global config: full overwrite from snapshot. saveGlobalConfig skips if
  // the returned ref equals current (test mode checks ref; prod writes to
  // disk but content is identical).
  saveGlobalConfig(() => initialConfig.current);
  // Settings files: restore each key Config may have touched. undefined
  // deletes the key (updateSettingsForSource customizer at settings.ts:368).
  const il = initialLocalSettings;
  updateSettingsForSource('localSettings', {
    spinnerTipsEnabled: il?.spinnerTipsEnabled,
    prefersReducedMotion: il?.prefersReducedMotion,
    defaultView: il?.defaultView,
    outputStyle: il?.outputStyle
  });
  const iu = initialUserSettings;
  updateSettingsForSource('userSettings', {
    alwaysThinkingEnabled: iu?.alwaysThinkingEnabled,
    fastMode: iu?.fastMode,
    promptSuggestionEnabled: iu?.promptSuggestionEnabled,
    autoUpdatesChannel: iu?.autoUpdatesChannel,
    minimumVersion: iu?.minimumVersion,
    language: iu?.language,
    crossSessionInbound: iu?.crossSessionInbound,
    ...(feature('TRANSCRIPT_CLASSIFIER') ? {
      useAutoModeDuringPlan: (iu as {
        useAutoModeDuringPlan?: boolean;
      } | undefined)?.useAutoModeDuringPlan
    } : {}),
    // ThemePicker's Ctrl+T writes this key directly — include it so the
    // disk state reverts along with the in-memory AppState.settings restore.
    syntaxHighlightingDisabled: iu?.syntaxHighlightingDisabled,
    // permissions: the defaultMode onChange (configSettingsItems.tsx) spreads the MERGED
    // settingsData.permissions into userSettings — project/policy allow/deny
    // arrays can leak to disk. Spread the full initial snapshot so the
    // mergeWith array-customizer (settings.ts:375) replaces leaked arrays.
    // Explicitly include defaultMode so undefined triggers the customizer's
    // delete path even when iu.permissions lacks that key.
    permissions: iu?.permissions === undefined ? undefined : {
      ...iu.permissions,
      defaultMode: iu.permissions.defaultMode
    }
  });
  // AppState: batch-restore all possibly-touched fields.
  const ia = initialAppState;
  setAppState(prev_23 => ({
    ...prev_23,
    mainLoopModel: ia.mainLoopModel,
    mainLoopModelForSession: ia.mainLoopModelForSession,
    verbose: ia.verbose,
    thinkingEnabled: ia.thinkingEnabled,
    fastMode: ia.fastMode,
    promptSuggestionEnabled: ia.promptSuggestionEnabled,
    isBriefOnly: ia.isBriefOnly,
    replBridgeEnabled: ia.replBridgeEnabled,
    replBridgeOutboundOnly: ia.replBridgeOutboundOnly,
    settings: ia.settings,
    // Reconcile auto-mode state after useAutoModeDuringPlan revert above —
    // the onChange handler may have activated/deactivated auto mid-plan.
    toolPermissionContext: transitionPlanAutoMode(prev_23.toolPermissionContext)
  }));
  // Bootstrap state: restore userMsgOptIn. Only touched by the defaultView
  // onChange (configSettingsItems.tsx), so no feature() guard needed here (that path only
  // exists when showDefaultViewPicker is true).
  if (getUserMsgOptIn() !== initialUserMsgOptIn) {
    setUserMsgOptIn(initialUserMsgOptIn);
  }
}
