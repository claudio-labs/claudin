// The /config rows (buildSettingsItems), moved out of Config() in Config.tsx; Config calls it once per render.
import { feature } from 'bun:bundle';
import type * as React from 'react';
import { Text } from 'src/terminal/ink.js';
import { type AutoUpdaterDisabledReason, type GlobalConfig, type OutputStyle, type ProviderProfile, getCurrentProjectConfig, getGlobalConfig, getRemoteControlAtStartup, saveGlobalConfig } from 'src/platform/config/config.js';
import { normalizeApiKeyForConfig } from 'src/providers/auth/authPortable.js';
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js';
import { permissionModeFromString, toExternalPermissionMode, isExternalPermissionMode, EXTERNAL_PERMISSION_MODES, PERMISSION_MODES, type ExternalPermissionMode, type PermissionMode } from 'src/permissions/PermissionMode.js';
import { transitionPlanAutoMode } from 'src/permissions/permissionSetup.js';
import { logError } from 'src/shared/log.js';
import { isBridgeEnabled } from 'src/platform/bridge/bridgeEnabled.js';
import { collapsedEditTools, formatCollapsedEditTools } from 'src/agent/tools/collapseEditTools.js';
import { isSupportedTerminal } from 'src/platform/ide/ide.js';
import { updateSettingsForSource } from 'src/platform/settings/settings.js';
import type { SettingsJson } from 'src/platform/settings/types.js';
import { isAgentSwarmsEnabled } from 'src/agent/coordinator/agentSwarmsEnabled.js';
import { getCliTeammateModeOverride, clearCliTeammateModeOverride } from 'src/agent/coordinator/swarm/backends/teammateModeSnapshot.js';
import { clearFastModeCooldown, FAST_MODE_MODEL_DISPLAY, isFastModeAvailable, isFastModeEnabled, getFastModeModel } from 'src/providers/fastMode.js';
import { isFullscreenEnvEnabled, isFullscreenForcedByEnv } from 'src/terminal/render/fullscreen.js';
import { FRAME_RATE_OPTIONS, type FrameRateSetting, getEffectiveFrameRate, isFrameRateForcedByEnv } from 'src/terminal/render/renderCadence.js';
import { hasNerdFontGlyphs, isNerdFontForcedByEnv, NERD_FONT_ICONS_OPTIONS, type NerdFontIconsSetting } from 'src/terminal/terminalFont.js';
import type { AppState } from 'src/terminal/state/AppStateStore.js';
import type { ThemeSetting } from 'src/terminal/theme/theme.js';
import type { ConfigAccount } from 'src/platform/settings/ui/configAccount.js';
import { teammateModelDisplayString } from 'src/platform/settings/ui/configLabels.js';
const NO_CLAUDE_AI_LOGIN = 'no claude.ai login, /provider signs in';
type SettingBase = {
  id: string;
  label: string;
} | {
  id: string;
  label: React.ReactNode;
  searchText: string;
};
type Setting = (SettingBase & {
  value: boolean;
  onChange(value: boolean): void;
  type: 'boolean';
}) | (SettingBase & {
  value: string;
  options: string[];
  onChange(value: string): void;
  type: 'enum';
}) | (SettingBase & {
  // For enums that are set by a custom component, we don't need to pass options,
  // but we still need a value to display in the top-level config menu
  value: string;
  onChange(value: string): void;
  type: 'managedEnum';
  /** Shown dim after the value, in parentheses. */
  note?: string;
});
type SettingsItemsDeps = {
  globalConfig: GlobalConfig;
  setGlobalConfig: React.Dispatch<React.SetStateAction<GlobalConfig>>;
  settingsData: SettingsJson;
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>;
  setChanges: React.Dispatch<React.SetStateAction<{
    [key: string]: unknown;
  }>>;
  setAppState: (f: (prev: AppState) => AppState) => void;
  thinkingEnabled: AppState['thinkingEnabled'];
  isFastMode: AppState['fastMode'];
  promptSuggestionEnabled: AppState['promptSuggestionEnabled'];
  isFileCheckpointingAvailable: boolean;
  verbose: AppState['verbose'];
  fullscreenAtMount: boolean;
  autoUpdaterDisabledReason: AutoUpdaterDisabledReason | null;
  themeSetting: ThemeSetting;
  setTheme: (setting: ThemeSetting) => void;
  currentOutputStyle: OutputStyle;
  currentLanguage: string | undefined;
  mainLoopModel: AppState['mainLoopModel'];
  onChangeMainModelConfig: (value: string | null) => void;
  isConnectedToIde: boolean;
  shouldShowExternalIncludesToggle: boolean;
  anthropicAccount: ConfigAccount;
  /** The profile of `anthropicAccount`, with the name it has now. */
  accountProfile: ProviderProfile | undefined;
};
export function buildSettingsItems({
  globalConfig,
  setGlobalConfig,
  settingsData,
  setSettingsData,
  setChanges,
  setAppState,
  thinkingEnabled,
  isFastMode,
  promptSuggestionEnabled,
  isFileCheckpointingAvailable,
  verbose,
  fullscreenAtMount,
  autoUpdaterDisabledReason,
  themeSetting,
  setTheme,
  currentOutputStyle,
  currentLanguage,
  mainLoopModel,
  onChangeMainModelConfig,
  isConnectedToIde,
  shouldShowExternalIncludesToggle,
  anthropicAccount,
  accountProfile
}: SettingsItemsDeps): Setting[] {
  function onChangeVerbose(value_0: boolean): void {
    // Update the global config to persist the setting
    saveGlobalConfig(current => ({
      ...current,
      verbose: value_0
    }));
    setGlobalConfig({
      ...getGlobalConfig(),
      verbose: value_0
    });

    // Update the app state for immediate UI feedback
    setAppState(prev_1 => ({
      ...prev_1,
      verbose: value_0
    }));
    setChanges(prev_2 => {
      if ('verbose' in prev_2) {
        const {
          verbose: verbose_0,
          ...rest_0
        } = prev_2;
        return rest_0;
      }
      return {
        ...prev_2,
        verbose: value_0
      };
    });
  }

  // TODO: Add MCP servers
  const settingsItems: Setting[] = [
  // Global settings
  {
    id: 'autoCompactEnabled',
    label: 'Auto-compact',
    value: globalConfig.autoCompactEnabled,
    type: 'boolean' as const,
    onChange(autoCompactEnabled: boolean) {
      saveGlobalConfig(current_0 => ({
        ...current_0,
        autoCompactEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        autoCompactEnabled
      });
    }
  }, {
    id: 'thinkingHistoryRedactionEnabled',
    label: 'Thinking history redaction',
    value: globalConfig.thinkingHistoryRedactionEnabled,
    type: 'boolean' as const,
    onChange(thinkingHistoryRedactionEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        thinkingHistoryRedactionEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        thinkingHistoryRedactionEnabled
      });
    }
  }, {
    id: 'narrationHistoryRedactionEnabled',
    label: 'Narration history redaction',
    value: globalConfig.narrationHistoryRedactionEnabled,
    type: 'boolean' as const,
    onChange(narrationHistoryRedactionEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        narrationHistoryRedactionEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        narrationHistoryRedactionEnabled
      });
    }
  }, {
    id: 'showCacheStats',
    label: 'Cache stats display',
    value: globalConfig.showCacheStats,
    options: ['off', 'compact', 'full'],
    type: 'enum' as const,
    onChange(mode: string) {
      // toggleSetting steps a stored value it cannot find in the options to
      // options[0] ('off'); an unknown stored value lands on compact instead.
      const stored: string = globalConfig.showCacheStats;
      const step = stored === 'off' || stored === 'compact' || stored === 'full' ? mode : 'compact';
      const showCacheStats = (step === 'off' || step === 'compact' || step === 'full' ? step : 'compact') as 'off' | 'compact' | 'full';
      saveGlobalConfig(current_cs => ({
        ...current_cs,
        showCacheStats
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        showCacheStats
      });
    }
  }, {
    id: 'toolResultSummarizerEnabled',
    label: 'Tool result compaction (Grep/Glob)',
    value: globalConfig.toolResultSummarizerEnabled,
    type: 'boolean' as const,
    onChange(toolResultSummarizerEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        toolResultSummarizerEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        toolResultSummarizerEnabled
      });
    }
  }, {
    id: 'bashOutputFilterEnabled',
    label: 'Bash output filter',
    value: globalConfig.bashOutputFilterEnabled !== false,
    type: 'boolean' as const,
    onChange(bashOutputFilterEnabled: boolean) {
      // Only the master flag: it already gates everything (user filters
      // included), so forcing bashOutputFilterUserEnabled here would clobber
      // a deliberate "built-ins on, user filters off" choice.
      saveGlobalConfig(current => ({
        ...current,
        bashOutputFilterEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        bashOutputFilterEnabled
      });
    }
  }, {
    id: 'bashOutputFilterCapEnabled',
    label: 'Bash output line cap',
    value: globalConfig.bashOutputFilterCapEnabled !== false,
    type: 'boolean' as const,
    onChange(bashOutputFilterCapEnabled: boolean) {
      // Narrows the head/tail cut only — the rest of the filter keeps running.
      // A separate key rather than a mode of the toggle above because the cut is
      // the one stage that can drop the line the user needed, and giving it up
      // should not cost them the lossless stages as well.
      saveGlobalConfig(current => ({
        ...current,
        bashOutputFilterCapEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        bashOutputFilterCapEnabled
      });
    }
  }, {
    id: 'autoBackgroundAgentsEnabled',
    label: 'Auto-background agents',
    value: globalConfig.autoBackgroundAgentsEnabled === true,
    type: 'boolean' as const,
    onChange(autoBackgroundAgentsEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        autoBackgroundAgentsEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        autoBackgroundAgentsEnabled
      });
    }
  }, {
    id: 'repeatedFailureHintEnabled',
    label: 'Repeated-failure hint',
    value: globalConfig.repeatedFailureHintEnabled !== false,
    type: 'boolean' as const,
    onChange(repeatedFailureHintEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        repeatedFailureHintEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        repeatedFailureHintEnabled
      });
    }
  }, {
    id: 'collapseEditTools',
    label: 'Collapse edits',
    value: formatCollapsedEditTools(collapsedEditTools(globalConfig)),
    type: 'managedEnum' as const,
    onChange: () => {} // handled by CollapseEditToolsPicker submenu
  }, {
    id: 'workflowsDefaultBackground',
    label: 'Workflows run in background',
    value: globalConfig.workflowsDefaultBackground === true,
    type: 'boolean' as const,
    onChange(workflowsDefaultBackground: boolean) {
      saveGlobalConfig(current_wf => ({
        ...current_wf,
        workflowsDefaultBackground
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        workflowsDefaultBackground
      });
    }
  }, {
    id: 'crossSessionInbound',
    label: 'Messages from other sessions',
    value: settingsData?.crossSessionInbound ?? 'default',
    options: ['default', 'accept', 'hold', 'refuse'],
    type: 'enum' as const,
    onChange(value: string) {
      // 'default' clears the key: deliver when both sessions share a
      // permission class, hold for you when they do not.
      const crossSessionInbound = value === 'accept' || value === 'hold' || value === 'refuse' ? value : undefined;
      const result = updateSettingsForSource('userSettings', {
        crossSessionInbound
      });
      if (result.error) {
        logError(result.error);
        return;
      }
      setSettingsData(prev_xs => ({
        ...prev_xs,
        crossSessionInbound
      }));
      setChanges(prev_xs => ({
        ...prev_xs,
        crossSessionInbound: value
      }));
    }
  }, {
    id: 'inlineImagesMode',
    label: 'Inline terminal images',
    value: globalConfig.inlineImagesMode ?? 'auto',
    options: ['auto', 'enable', 'disable'],
    type: 'enum' as const,
    onChange(mode: string) {
      const inlineImagesMode = (mode === 'auto' || mode === 'enable' || mode === 'disable' ? mode : 'auto') as 'auto' | 'enable' | 'disable';
      saveGlobalConfig(current_ii => ({
        ...current_ii,
        inlineImagesMode
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        inlineImagesMode
      });
    }
  }, {
    id: 'spinnerTipsEnabled',
    label: 'Show tips',
    value: settingsData?.spinnerTipsEnabled ?? true,
    type: 'boolean' as const,
    onChange(spinnerTipsEnabled: boolean) {
      updateSettingsForSource('localSettings', {
        spinnerTipsEnabled
      });
      // Update local state to reflect the change immediately
      setSettingsData(prev_3 => ({
        ...prev_3,
        spinnerTipsEnabled
      }));
    }
  }, {
    id: 'prefersReducedMotion',
    label: 'Reduce motion',
    value: settingsData?.prefersReducedMotion ?? false,
    type: 'boolean' as const,
    onChange(prefersReducedMotion: boolean) {
      updateSettingsForSource('localSettings', {
        prefersReducedMotion
      });
      setSettingsData(prev_4 => ({
        ...prev_4,
        prefersReducedMotion
      }));
      // Sync to AppState so components react immediately
      setAppState(prev_5 => ({
        ...prev_5,
        settings: {
          ...prev_5.settings,
          prefersReducedMotion
        }
      }));
    }
  }, {
    id: 'thinkingEnabled',
    label: 'Thinking mode',
    value: thinkingEnabled ?? true,
    type: 'boolean' as const,
    onChange(enabled: boolean) {
      setAppState(prev_6 => ({
        ...prev_6,
        thinkingEnabled: enabled
      }));
      updateSettingsForSource('userSettings', {
        alwaysThinkingEnabled: enabled ? undefined : false
      });
    }
  },
  // Fast mode toggle (internal-only, eliminated from external builds)
  ...(isFastModeEnabled() && isFastModeAvailable() ? [{
    id: 'fastMode',
    label: `Fast mode (${FAST_MODE_MODEL_DISPLAY} only)`,
    value: !!isFastMode,
    type: 'boolean' as const,
    onChange(enabled_0: boolean) {
      clearFastModeCooldown();
      updateSettingsForSource('userSettings', {
        fastMode: enabled_0 ? true : undefined
      });
      if (enabled_0) {
        setAppState(prev_7 => ({
          ...prev_7,
          mainLoopModel: getFastModeModel(),
          mainLoopModelForSession: null,
          fastMode: true
        }));
        setChanges(prev_8 => ({
          ...prev_8,
          model: getFastModeModel(),
          'Fast mode': 'ON'
        }));
      } else {
        setAppState(prev_9 => ({
          ...prev_9,
          fastMode: false
        }));
        setChanges(prev_10 => ({
          ...prev_10,
          'Fast mode': 'OFF'
        }));
      }
    }
  }] : []), {
    id: 'promptSuggestionEnabled',
    label: 'Prompt suggestions',
    value: promptSuggestionEnabled,
    type: 'boolean' as const,
    onChange(enabled_1: boolean) {
      setAppState(prev_11 => ({
        ...prev_11,
        promptSuggestionEnabled: enabled_1
      }));
      updateSettingsForSource('userSettings', {
        promptSuggestionEnabled: enabled_1 ? undefined : false
      });
    }
  },
  ...(isFileCheckpointingAvailable ? [{
    id: 'fileCheckpointingEnabled',
    label: 'Rewind code (checkpoints)',
    value: globalConfig.fileCheckpointingEnabled,
    type: 'boolean' as const,
    onChange(enabled_3: boolean) {
      saveGlobalConfig(current_2 => ({
        ...current_2,
        fileCheckpointingEnabled: enabled_3
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        fileCheckpointingEnabled: enabled_3
      });
    }
  }] : []), {
    id: 'verbose',
    label: 'Verbose output',
    value: verbose,
    type: 'boolean',
    onChange: onChangeVerbose
  }, {
    id: 'terminalProgressBarEnabled',
    label: 'Terminal progress bar',
    value: globalConfig.terminalProgressBarEnabled,
    type: 'boolean' as const,
    onChange(terminalProgressBarEnabled: boolean) {
      saveGlobalConfig(current_3 => ({
        ...current_3,
        terminalProgressBarEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        terminalProgressBarEnabled
      });
    }
  }, {
    id: 'showTurnDuration',
    label: 'Show turn duration',
    value: globalConfig.showTurnDuration,
    type: 'boolean' as const,
    onChange(showTurnDuration: boolean) {
      saveGlobalConfig(current_5 => ({
        ...current_5,
        showTurnDuration
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        showTurnDuration
      });
    }
  }, {
    id: 'defaultPermissionMode',
    label: 'Default permission mode',
    value: settingsData?.permissions?.defaultMode || 'default',
    options: (() => {
      const priorityOrder: PermissionMode[] = ['default', 'plan'];
      const allModes: readonly PermissionMode[] = feature('TRANSCRIPT_CLASSIFIER') ? PERMISSION_MODES : EXTERNAL_PERMISSION_MODES;
      const excluded: PermissionMode[] = ['bypassPermissions'];
      if (!feature('TRANSCRIPT_CLASSIFIER')) {
        excluded.push('auto');
      }
      return [...priorityOrder, ...allModes.filter(m => !priorityOrder.includes(m) && !excluded.includes(m))];
    })(),
    type: 'enum' as const,
    onChange(mode: string) {
      const parsedMode = permissionModeFromString(mode);
      // Internal modes (e.g. auto) are stored directly
      const validatedMode = isExternalPermissionMode(parsedMode) ? toExternalPermissionMode(parsedMode) : parsedMode;
      const result = updateSettingsForSource('userSettings', {
        permissions: {
          ...settingsData?.permissions,
          defaultMode: validatedMode as ExternalPermissionMode
        }
      });
      if (result.error) {
        logError(result.error);
        return;
      }

      // Update local state to reflect the change immediately.
      // validatedMode is typed as the wide PermissionMode union but at
      // runtime is always a PERMISSION_MODES member (the options dropdown
      // is built from that array above), so this narrowing is sound.
      setSettingsData(prev_12 => ({
        ...prev_12,
        permissions: {
          ...prev_12?.permissions,
          defaultMode: validatedMode as (typeof PERMISSION_MODES)[number]
        }
      }));
      // Track changes
      setChanges(prev_13 => ({
        ...prev_13,
        defaultPermissionMode: mode
      }));
    }
  }, ...(feature('TRANSCRIPT_CLASSIFIER') ? [{
    id: 'useAutoModeDuringPlan',
    label: 'Use auto mode during plan',
    value: (settingsData as {
      useAutoModeDuringPlan?: boolean;
    } | undefined)?.useAutoModeDuringPlan ?? true,
    type: 'boolean' as const,
    onChange(useAutoModeDuringPlan: boolean) {
      updateSettingsForSource('userSettings', {
        useAutoModeDuringPlan
      });
      setSettingsData(prev_14 => ({
        ...prev_14,
        useAutoModeDuringPlan
      }));
      // Internal writes suppress the file watcher, so
      // applySettingsChange won't fire. Reconcile directly so
      // mid-plan toggles take effect immediately.
      setAppState(prev_15 => {
        const next = transitionPlanAutoMode(prev_15.toolPermissionContext);
        if (next === prev_15.toolPermissionContext) return prev_15;
        return {
          ...prev_15,
          toolPermissionContext: next
        };
      });
      setChanges(prev_16 => ({
        ...prev_16,
        'Use auto mode during plan': useAutoModeDuringPlan
      }));
    }
  }] : []), {
    id: 'respectGitignore',
    label: 'Respect .gitignore in file picker',
    value: globalConfig.respectGitignore,
    type: 'boolean' as const,
    onChange(respectGitignore: boolean) {
      saveGlobalConfig(current_6 => ({
        ...current_6,
        respectGitignore
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        respectGitignore
      });
    }
  }, {
    id: 'copyFullResponse',
    // Label + the 2-col pointer prefix must fit the width={44} label column
    // in Config.tsx, or the row wraps to two lines and overflows the paginated window.
    label: 'Always copy full response (skip /copy)',
    searchText: 'Always copy full response skip /copy picker',
    value: globalConfig.copyFullResponse,
    type: 'boolean' as const,
    onChange(copyFullResponse: boolean) {
      saveGlobalConfig(current_7 => ({
        ...current_7,
        copyFullResponse
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        copyFullResponse
      });
    }
  },
  // Copy-on-select is only meaningful with in-app selection (fullscreen
  // alt-screen mode). In inline mode the terminal emulator owns selection.
  ...(fullscreenAtMount ? [{
    id: 'copyOnSelect',
    label: 'Copy on select',
    value: globalConfig.copyOnSelect ?? true,
    type: 'boolean' as const,
    onChange(copyOnSelect: boolean) {
      saveGlobalConfig(current_8 => ({
        ...current_8,
        copyOnSelect
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        copyOnSelect
      });
    }
  }] : []), {
    id: 'terminalRenderer',
    // CLAUDIN_NO_FLICKER pins the renderer — say so rather than leaving
    // a row that ignores every keypress.
    label: isFullscreenForcedByEnv() ? 'Terminal UI renderer (env)' : 'Terminal UI renderer',
    searchText: 'terminal ui renderer fullscreen flicker-free alt-screen',
    // Effective renderer, not just the stored flag: reflects the env override
    // and the auto-fullscreen path so the row never claims "default" while
    // alt-screen is actually running.
    value: isFullscreenEnvEnabled() ? 'fullscreen' : 'default',
    options: ['default', 'fullscreen'],
    type: 'enum' as const,
    onChange(renderer: string) {
      const flickerFreeMode = renderer === 'fullscreen';
      saveGlobalConfig(current => ({
        ...current,
        flickerFreeMode
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        flickerFreeMode
      });
    }
  }, {
    id: 'frameRate',
    // CLAUDIN_FPS pins the rate — say so rather than leaving a row that ignores
    // every keypress. The resolved rate rides in the label so `auto` says what
    // it actually picked (60fps).
    label: isFrameRateForcedByEnv() ? `Frame rate (env, ${getEffectiveFrameRate()}fps)` : `Frame rate (${getEffectiveFrameRate()}fps)`,
    searchText: 'frame rate fps animation smoothness gpu terminal refresh',
    value: globalConfig.renderFrameRate ?? 'auto',
    options: [...FRAME_RATE_OPTIONS],
    type: 'enum' as const,
    onChange(renderFrameRate: string) {
      saveGlobalConfig(currentFrameRate => ({
        ...currentFrameRate,
        renderFrameRate: renderFrameRate as FrameRateSetting
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        renderFrameRate: renderFrameRate as FrameRateSetting
      });
    }
  },
  {
    id: 'nerdFontIcons',
    // CLAUDIN_NERD_FONT pins the answer — say so, and show what `auto`
    // resolved to, the way the Frame rate row does.
    label: `Nerd Font icons (${isNerdFontForcedByEnv() ? 'env, ' : ''}${hasNerdFontGlyphs() ? 'on' : 'off'})`,
    searchText: 'nerd font icons glyphs powerline devicons terminal font',
    value: globalConfig.nerdFontIcons ?? 'auto',
    options: [...NERD_FONT_ICONS_OPTIONS],
    type: 'enum' as const,
    onChange(nerdFontIcons: string) {
      saveGlobalConfig(current => ({
        ...current,
        nerdFontIcons: nerdFontIcons as NerdFontIconsSetting
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        nerdFontIcons: nerdFontIcons as NerdFontIconsSetting
      });
    }
  },
  // autoUpdates setting is hidden - use DISABLE_AUTOUPDATER env var to control
  autoUpdaterDisabledReason ? {
    id: 'autoUpdatesChannel',
    label: 'Auto-update channel',
    value: 'disabled',
    type: 'managedEnum' as const,
    onChange() {}
  } : {
    id: 'autoUpdatesChannel',
    label: 'Auto-update channel',
    value: settingsData?.autoUpdatesChannel ?? 'latest',
    type: 'managedEnum' as const,
    onChange() {
      // Handled via toggleSetting -> 'ChannelDowngrade'
    }
  }, {
    id: 'theme',
    label: 'Theme',
    value: themeSetting,
    type: 'managedEnum',
    onChange: setTheme
  }, {
    id: 'notifChannel',
    label: 'Notifications',
    value: globalConfig.preferredNotifChannel,
    options: ['auto', 'iterm2', 'terminal_bell', 'iterm2_with_bell', 'kitty', 'ghostty', 'os_native', 'notifications_disabled'],
    type: 'enum',
    onChange(notifChannel: GlobalConfig['preferredNotifChannel']) {
      saveGlobalConfig(current_9 => ({
        ...current_9,
        preferredNotifChannel: notifChannel
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        preferredNotifChannel: notifChannel
      });
    }
  }, {
    id: 'outputStyle',
    label: 'Output style',
    value: currentOutputStyle,
    type: 'managedEnum' as const,
    onChange: () => {} // handled by OutputStylePicker submenu
  }, {
    id: 'language',
    label: 'Language',
    value: currentLanguage ?? 'Default (English)',
    type: 'managedEnum' as const,
    onChange: () => {} // handled by LanguagePicker submenu
  }, {
    id: 'editorMode',
    label: 'Editor mode',
    // Convert 'emacs' to 'normal' for backward compatibility
    value: globalConfig.editorMode === 'emacs' ? 'normal' : globalConfig.editorMode || 'normal',
    options: ['normal', 'vim'],
    type: 'enum',
    onChange(value_1: string) {
      saveGlobalConfig(current_13 => ({
        ...current_13,
        editorMode: value_1 as GlobalConfig['editorMode']
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        editorMode: value_1 as GlobalConfig['editorMode']
      });
    }
  }, {
    id: 'prStatusFooterEnabled',
    label: 'Show PR/MR status footer',
    value: globalConfig.prStatusFooterEnabled ?? true,
    type: 'boolean' as const,
    onChange(enabled_4: boolean) {
      saveGlobalConfig(current_14 => {
        if (current_14.prStatusFooterEnabled === enabled_4) return current_14;
        return {
          ...current_14,
          prStatusFooterEnabled: enabled_4
        };
      });
      setGlobalConfig({
        ...getGlobalConfig(),
        prStatusFooterEnabled: enabled_4
      });
    }
  }, {
    id: 'model',
    label: 'Model',
    value: mainLoopModel === null ? 'Default (recommended)' : mainLoopModel,
    type: 'managedEnum' as const,
    onChange: onChangeMainModelConfig
  }, ...(isConnectedToIde ? [{
    id: 'diffTool',
    label: 'Diff tool',
    value: globalConfig.diffTool ?? 'auto',
    options: ['terminal', 'auto'],
    type: 'enum' as const,
    onChange(diffTool: string) {
      saveGlobalConfig(current_15 => ({
        ...current_15,
        diffTool: diffTool as GlobalConfig['diffTool']
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        diffTool: diffTool as GlobalConfig['diffTool']
      });
    }
  }] : []), ...(!isSupportedTerminal() ? [{
    id: 'autoConnectIde',
    label: 'Auto-connect to IDE (external terminal)',
    value: globalConfig.autoConnectIde ?? false,
    type: 'boolean' as const,
    onChange(autoConnectIde: boolean) {
      saveGlobalConfig(current_16 => ({
        ...current_16,
        autoConnectIde
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        autoConnectIde
      });
    }
  }] : []), ...(isSupportedTerminal() ? [{
    id: 'autoInstallIdeExtension',
    label: 'Auto-install IDE extension',
    value: globalConfig.autoInstallIdeExtension ?? true,
    type: 'boolean' as const,
    onChange(autoInstallIdeExtension: boolean) {
      saveGlobalConfig(current_17 => ({
        ...current_17,
        autoInstallIdeExtension
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        autoInstallIdeExtension
      });
    }
  }] : []),
  // Without a claude.ai login there are no connectors to turn on or off.
  anthropicAccount.signedIn ? {
    id: 'claudeAiConnectorsEnabled',
    label: 'claude.ai connectors',
    searchText: 'claude.ai connectors mcp servers gmail drive calendar',
    value: globalConfig.claudeAiConnectorsEnabled !== false,
    type: 'boolean' as const,
    onChange(claudeAiConnectorsEnabled: boolean) {
      saveGlobalConfig(current => ({
        ...current,
        claudeAiConnectorsEnabled
      }));
      setGlobalConfig({
        ...getGlobalConfig(),
        claudeAiConnectorsEnabled
      });
    }
  } : {
    id: 'claudeAiConnectorsEnabled',
    label: 'claude.ai connectors',
    searchText: 'claude.ai connectors mcp servers gmail drive calendar',
    value: 'disabled',
    note: NO_CLAUDE_AI_LOGIN,
    type: 'managedEnum' as const,
    onChange() {}
  }, {
    id: 'anthropicAccount',
    label: 'Anthropic account',
    searchText: 'anthropic account nickname alias claude.ai login',
    ...(!anthropicAccount.signedIn ? {
      value: 'disabled',
      note: NO_CLAUDE_AI_LOGIN
    } : accountProfile ? {
      value: accountProfile.name,
      note: anthropicAccount.email
    } : {
      value: 'none',
      note: 'this project uses no claude.ai login'
    }),
    type: 'managedEnum' as const,
    onChange() {} // handled by the AccountNickname submenu
  },
  // Teammate mode (only shown when agent swarms are enabled)
  ...(isAgentSwarmsEnabled() ? (() => {
    const cliOverride = getCliTeammateModeOverride();
    const label = cliOverride ? `Teammate mode [overridden: ${cliOverride}]` : 'Teammate mode';
    return [{
      id: 'teammateMode',
      label,
      value: globalConfig.teammateMode ?? 'auto',
      options: ['auto', 'tmux', 'in-process'],
      type: 'enum' as const,
      onChange(mode_0: string) {
        if (mode_0 !== 'auto' && mode_0 !== 'tmux' && mode_0 !== 'in-process') {
          return;
        }
        // Clear CLI override and set new mode (pass mode to avoid race condition)
        clearCliTeammateModeOverride(mode_0);
        saveGlobalConfig(current_19 => ({
          ...current_19,
          teammateMode: mode_0
        }));
        setGlobalConfig({
          ...getGlobalConfig(),
          teammateMode: mode_0
        });
      }
    }, {
      id: 'teammateDefaultModel',
      label: 'Default teammate model',
      value: teammateModelDisplayString(globalConfig.teammateDefaultModel),
      type: 'managedEnum' as const,
      onChange() {}
    }];
  })() : []),
  // Remote at startup toggle — gated on build flag + GrowthBook + policy
  ...(feature('BRIDGE_MODE') && isBridgeEnabled() ? [{
    id: 'remoteControlAtStartup',
    label: 'Enable Remote Control for all sessions',
    value: globalConfig.remoteControlAtStartup === undefined ? 'default' : String(globalConfig.remoteControlAtStartup),
    options: ['true', 'false', 'default'],
    type: 'enum' as const,
    onChange(selected_0: string) {
      if (selected_0 === 'default') {
        // Unset the config key so it falls back to the platform default
        saveGlobalConfig(current_20 => {
          if (current_20.remoteControlAtStartup === undefined) return current_20;
          const next_0 = {
            ...current_20
          };
          delete next_0.remoteControlAtStartup;
          return next_0;
        });
        setGlobalConfig({
          ...getGlobalConfig(),
          remoteControlAtStartup: undefined
        });
      } else {
        const enabled_6 = selected_0 === 'true';
        saveGlobalConfig(current_21 => {
          if (current_21.remoteControlAtStartup === enabled_6) return current_21;
          return {
            ...current_21,
            remoteControlAtStartup: enabled_6
          };
        });
        setGlobalConfig({
          ...getGlobalConfig(),
          remoteControlAtStartup: enabled_6
        });
      }
      // Sync to AppState so useReplBridge reacts immediately
      const resolved = getRemoteControlAtStartup();
      setAppState(prev_20 => {
        if (prev_20.replBridgeEnabled === resolved && !prev_20.replBridgeOutboundOnly) return prev_20;
        return {
          ...prev_20,
          replBridgeEnabled: resolved,
          replBridgeOutboundOnly: false
        };
      });
    }
  }] : []), ...(shouldShowExternalIncludesToggle ? [{
    id: 'showExternalIncludesDialog',
    label: 'External CLAUDE.md includes',
    value: (() => {
      const projectConfig = getCurrentProjectConfig();
      if (projectConfig.hasClaudeMdExternalIncludesApproved) {
        return 'true';
      } else {
        return 'false';
      }
    })(),
    type: 'managedEnum' as const,
    onChange() {
      // Will be handled by toggleSetting function
    }
  }] : []), ...((() => {
    const activeProfile = tryGetActiveProvider();
    const profileApiKey =
      activeProfile?.transport === 'anthropic' ? activeProfile.apiKey?.trim() : undefined;
    if (!profileApiKey) return [] as const;
    return [{
    id: 'apiKey',
    label: <Text>
                Use custom API key:{' '}
                <Text bold>
                  {normalizeApiKeyForConfig(profileApiKey)}
                </Text>
              </Text>,
    searchText: 'Use custom API key',
    value: Boolean(globalConfig.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(profileApiKey))),
    type: 'boolean' as const,
    onChange(useCustomKey: boolean) {
      saveGlobalConfig(current_22 => {
        const updated = {
          ...current_22
        };
        if (!updated.customApiKeyResponses) {
          updated.customApiKeyResponses = {
            approved: [],
            rejected: []
          };
        }
        if (!updated.customApiKeyResponses.approved) {
          updated.customApiKeyResponses = {
            ...updated.customApiKeyResponses,
            approved: []
          };
        }
        if (!updated.customApiKeyResponses.rejected) {
          updated.customApiKeyResponses = {
            ...updated.customApiKeyResponses,
            rejected: []
          };
        }
        {
          const truncatedKey = normalizeApiKeyForConfig(profileApiKey);
          if (useCustomKey) {
            updated.customApiKeyResponses = {
              ...updated.customApiKeyResponses,
              approved: [...(updated.customApiKeyResponses.approved ?? []).filter(k => k !== truncatedKey), truncatedKey],
              rejected: (updated.customApiKeyResponses.rejected ?? []).filter(k_0 => k_0 !== truncatedKey)
            };
          } else {
            updated.customApiKeyResponses = {
              ...updated.customApiKeyResponses,
              approved: (updated.customApiKeyResponses.approved ?? []).filter(k_1 => k_1 !== truncatedKey),
              rejected: [...(updated.customApiKeyResponses.rejected ?? []).filter(k_2 => k_2 !== truncatedKey), truncatedKey]
            };
          }
        }
        return updated;
      });
      setGlobalConfig(getGlobalConfig());
    }
  }];
  })())];
  return settingsItems;
}
