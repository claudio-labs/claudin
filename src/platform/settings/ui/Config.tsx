// biome-ignore-all assist/source/organizeImports: internal-only import markers must not be reordered
import { Box, Text, useTheme, useThemeSetting, useTerminalFocus } from 'src/terminal/ink.js';
import type { KeyboardEvent } from 'src/terminal/ink/events/keyboard-event.js';
import * as React from 'react';
import { useState, useCallback } from 'react';
import { useKeybinding, useKeybindings } from 'src/terminal/keybindings/useKeybinding.js';
import figures from 'figures';
import { saveGlobalConfig, type OutputStyle } from 'src/platform/config/config.js';
import { getGlobalConfig, getAutoUpdaterDisabledReason, formatAutoUpdaterDisabledReason } from 'src/platform/config/config.js';
import { permissionModeTitle, type PermissionMode } from 'src/permissions/PermissionMode.js';
import { ThemePicker } from 'src/platform/ThemePicker.js';
import { useAppState, useSetAppState, useAppStateStore } from 'src/terminal/state/AppState.js';
import { ModelPicker } from 'src/providers/ui/ModelPicker.js';
import { AccountNicknameScreen } from 'src/providers/ui/screens/Accounts.js';
import { renameProviderProfile } from 'src/providers/presets/providerProfiles.js';
import { modelDisplayString, isOpus1mMergeEnabled } from 'src/providers/model/model.js';
import { isBilledAsExtraUsage } from 'src/providers/usage/extraUsage.js';
import { ClaudeMdExternalIncludesDialog } from 'src/platform/ClaudeMdExternalIncludesDialog.js';
import { ChannelDowngradeDialog, type ChannelDowngradeChoice } from 'src/platform/ChannelDowngradeDialog.js';
import { Dialog } from 'src/terminal/design-system/Dialog.js';
import { Select } from 'src/terminal/custom-select/index.js';
import { OutputStylePicker } from 'src/platform/OutputStylePicker.js';
import { LanguagePicker } from 'src/platform/LanguagePicker.js';
import { CollapseToolsPicker } from 'src/platform/settings/ui/CollapseToolsPicker.js';
import { collapsedTools } from 'src/agent/tools/collapseTools.js';
import { getExternalClaudeMdIncludes, getMemoryFiles, hasExternalClaudeMdIncludes } from 'src/memory/instructions/claudemd.js';
import { KeyboardShortcutHint } from 'src/terminal/design-system/KeyboardShortcutHint.js';
import { ConfigurableShortcutHint } from 'src/terminal/ConfigurableShortcutHint.js';
import { Byline } from 'src/terminal/design-system/Byline.js';
import { useTabHeaderFocus } from 'src/terminal/design-system/Tabs.js';
import { useIsInsideModal } from 'src/terminal/contexts/modalContext.js';
import { SearchBox } from 'src/terminal/SearchBox.js';
import { hasAccessToIDEExtensionDiffFeature } from 'src/platform/ide/ide.js';
import { getInitialSettings, getSettingsForSource, updateSettingsForSource } from 'src/platform/settings/settings.js';
import { getUserMsgOptIn } from 'src/platform/bootstrap/state.js';
import { DEFAULT_OUTPUT_STYLE_NAME } from 'src/agent/outputStyles/outputStyles.js';
import { isEnvTruthy } from 'src/shared/envUtils.js';
import type { LocalJSXCommandContext, CommandResultDisplay } from 'src/commands/commands.js';
import { useSearchInput } from 'src/terminal/hooks/useSearchInput.js';
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js';
import { isFastModeAvailable, isFastModeEnabled, isFastModeSupportedByModel } from 'src/providers/fastMode.js';
import { isFullscreenEnvEnabled } from 'src/terminal/render/fullscreen.js';
import { buildDisplayRows, countSettingRows, firstSelectableIndex, isSelectableRow, lastSelectableIndex, nextSelectableIndex, sectionJumpIndex } from 'src/platform/settings/ui/configGroups.js';
import { buildSettingsItems } from 'src/platform/settings/ui/configSettingsItems.js';
import { readConfigAccount } from 'src/platform/settings/ui/configAccount.js';
import { revertConfigChanges, summarizeConfigChanges } from 'src/platform/settings/ui/configCloseActions.js';
import { teammateModelDisplayString, THEME_LABELS } from 'src/platform/settings/ui/configLabels.js';
import { NotifChannelLabel } from 'src/platform/settings/ui/NotifChannelLabel.js';
type Props = {
  onClose: (result?: string, options?: {
    display?: CommandResultDisplay;
  }) => void;
  context: LocalJSXCommandContext;
  setTabsHidden: (hidden: boolean) => void;
  onIsSearchModeChange?: (inSearchMode: boolean) => void;
  contentHeight?: number;
};
type SubMenu = 'Theme' | 'Model' | 'TeammateModel' | 'ExternalIncludes' | 'OutputStyle' | 'ChannelDowngrade' | 'Language' | 'EnableAutoUpdates' | 'CollapseTools' | 'AccountNickname';
export function Config({
  onClose,
  context,
  setTabsHidden,
  onIsSearchModeChange,
  contentHeight
}: Props): React.ReactNode {
  const {
    headerFocused,
    focusHeader
  } = useTabHeaderFocus();
  const insideModal = useIsInsideModal();
  const [, setTheme] = useTheme();
  const themeSetting = useThemeSetting();
  const [globalConfig, setGlobalConfig] = useState(getGlobalConfig());
  const initialConfig = React.useRef(getGlobalConfig());
  const [settingsData, setSettingsData] = useState(getInitialSettings());
  const initialSettingsData = React.useRef(getInitialSettings());
  const [currentOutputStyle, setCurrentOutputStyle] = useState<OutputStyle>(settingsData?.outputStyle || DEFAULT_OUTPUT_STYLE_NAME);
  const initialOutputStyle = React.useRef(currentOutputStyle);
  const [currentLanguage, setCurrentLanguage] = useState<string | undefined>(settingsData?.language);
  const initialLanguage = React.useRef(currentLanguage);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [isSearchMode, setIsSearchMode] = useState(true);
  const isTerminalFocused = useTerminalFocus();
  // Snapshot the renderer at mount: the "Terminal UI renderer" row below can
  // flip isFullscreenEnvEnabled() mid-dialog, and gating a row on the live
  // value would insert/remove a row above the cursor and shift the selection.
  const [fullscreenAtMount] = useState(() => isFullscreenEnvEnabled());
  const {
    rows,
    columns
  } = useTerminalSize();
  // Label column. Every display row must paint exactly one line — a wrapped
  // label or value would make the slice() below overflow the pane and desync
  // the section headers from their settings — so the column shrinks on narrow
  // terminals to leave room for the value, and both sides truncate.
  const labelWidth = Math.max(24, Math.min(44, columns - 18));
  // contentHeight is set by Settings.tsx (same value passed to Tabs to fix
  // pane height across all tabs — prevents layout jank when switching).
  // Reserve ~10 rows for chrome (search box, gaps, footer, scroll hints).
  // Fallback calc for standalone rendering (tests).
  const paneCap = contentHeight ?? Math.min(Math.floor(rows * 0.8), 30);
  const maxVisible = Math.max(5, paneCap - 10);
  const mainLoopModel = useAppState(s => s.mainLoopModel);
  const verbose = useAppState(s_0 => s_0.verbose);
  const thinkingEnabled = useAppState(s_1 => s_1.thinkingEnabled);
  const isFastMode = useAppState(s_2 => isFastModeEnabled() ? s_2.fastMode : false);
  const promptSuggestionEnabled = useAppState(s_3 => s_3.promptSuggestionEnabled);
  const setAppState = useSetAppState();
  const [changes, setChanges] = useState<{
    [key: string]: unknown;
  }>({});
  const initialThinkingEnabled = React.useRef(thinkingEnabled);
  // Per-source settings snapshots for revert-on-escape. getInitialSettings()
  // returns merged-across-sources which can't tell us what to delete vs
  // restore; per-source snapshots + updateSettingsForSource's
  // undefined-deletes-key semantics can. Lazy-init via useState (no setter) to
  // avoid reading settings files on every render — useRef evaluates its arg
  // eagerly even though only the first result is kept.
  const [initialLocalSettings] = useState(() => getSettingsForSource('localSettings'));
  const [initialUserSettings] = useState(() => getSettingsForSource('userSettings'));
  const initialThemeSetting = React.useRef(themeSetting);
  // AppState fields Config may modify — snapshot once at mount.
  const store = useAppStateStore();
  const [initialAppState] = useState(() => {
    const s_4 = store.getState();
    return {
      mainLoopModel: s_4.mainLoopModel,
      mainLoopModelForSession: s_4.mainLoopModelForSession,
      verbose: s_4.verbose,
      thinkingEnabled: s_4.thinkingEnabled,
      fastMode: s_4.fastMode,
      promptSuggestionEnabled: s_4.promptSuggestionEnabled,
      isBriefOnly: s_4.isBriefOnly,
      replBridgeEnabled: s_4.replBridgeEnabled,
      replBridgeOutboundOnly: s_4.replBridgeOutboundOnly,
      settings: s_4.settings
    };
  });
  // Bootstrap state snapshot — userMsgOptIn is outside AppState, so
  // revertChanges needs to restore it separately. Without this, cycling
  // defaultView to 'chat' then Escape leaves the tool active while the
  // display filter reverts — the exact ambient-activation behavior this
  // PR's entitlement/opt-in split is meant to prevent.
  const [initialUserMsgOptIn] = useState(() => getUserMsgOptIn());
  // Set on first user-visible change; gates revertChanges() on Escape so
  // opening-then-closing doesn't trigger redundant disk writes.
  const isDirty = React.useRef(false);
  const [showThinkingWarning, setShowThinkingWarning] = useState(false);
  const [showSubmenu, setShowSubmenu] = useState<SubMenu | null>(null);
  const {
    query: searchQuery,
    setQuery: setSearchQuery,
    cursorOffset: searchCursorOffset
  } = useSearchInput({
    isActive: isSearchMode && showSubmenu === null && !headerFocused,
    onExit: () => setIsSearchMode(false),
    onExitUp: focusHeader,
    // Ctrl+C/D must reach Settings' useExitOnCtrlCD; 'd' also avoids
    // double-action (delete-char + exit-pending).
    passthroughCtrlKeys: ['c', 'd']
  });

  // Tell the parent when Config answers Esc itself so Settings cedes
  // confirm:no: in search mode (clear, then leave the search) and in the list
  // (revert, then close). Only the focused tab header leaves Esc to Settings'
  // close, which reverts nothing; in the list both used to listen and Settings
  // answered, so a toggled row stayed changed.
  const ownsEsc = !headerFocused;
  React.useEffect(() => {
    onIsSearchModeChange?.(ownsEsc);
  }, [ownsEsc, onIsSearchModeChange]);
  const isConnectedToIde = hasAccessToIDEExtensionDiffFeature(context.options.mcpClients);
  const isFileCheckpointingAvailable = !isEnvTruthy(process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING);
  const memoryFiles = React.use(getMemoryFiles(true));
  const shouldShowExternalIncludesToggle = hasExternalClaudeMdIncludes(memoryFiles);
  const autoUpdaterDisabledReason = getAutoUpdaterDisabledReason();
  const [anthropicAccount] = useState(readConfigAccount);
  const accountProfile = globalConfig.providerProfiles?.find(({
    id
  }) => id === anthropicAccount.profileId);
  function onChangeMainModelConfig(value: string | null): void {
    const previousModel = mainLoopModel;
    setAppState(prev => ({
      ...prev,
      mainLoopModel: value,
      mainLoopModelForSession: null
    }));
    setChanges(prev_0 => {
      const valStr = modelDisplayString(value) + (isBilledAsExtraUsage(value, false, isOpus1mMergeEnabled()) ? ' · Billed as extra usage' : '');
      if ('model' in prev_0) {
        const {
          model,
          ...rest
        } = prev_0;
        return {
          ...rest,
          model: valStr
        };
      }
      return {
        ...prev_0,
        model: valStr
      };
    });
  }
  const settingsItems = buildSettingsItems({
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
  });

  // Filter settings based on search query
  const filteredSettingsItems = React.useMemo(() => {
    if (!searchQuery) return settingsItems;
    const lowerQuery = searchQuery.toLowerCase();
    return settingsItems.filter(setting => {
      if (setting.id.toLowerCase().includes(lowerQuery)) return true;
      const searchableText = 'searchText' in setting ? setting.searchText : setting.label;
      return searchableText.toLowerCase().includes(lowerQuery);
    });
  }, [settingsItems, searchQuery]);

  // Section headers only while browsing: with a query the result stays a flat
  // list so match order isn't broken up by headers. Headers and their blank
  // separators are rows in this same array and every row is height 1, which is
  // what keeps the slice() below an honest height budget for the pane.
  // selectedIndex indexes THIS array, not filteredSettingsItems.
  const displayRows = React.useMemo(() => buildDisplayRows(filteredSettingsItems, {
    grouped: searchQuery === ''
  }), [filteredSettingsItems, searchQuery]);
  // Scroll hints count settings, not rows — a header scrolled out of view is
  // not a hidden setting.
  const hiddenAbove = countSettingRows(displayRows.slice(0, scrollOffset));
  const hiddenBelow = countSettingRows(displayRows.slice(scrollOffset + maxVisible));

  // Adjust selected index when filtered list shrinks, and keep the selected
  // item visible when maxVisible changes (e.g., terminal resize).
  React.useEffect(() => {
    if (selectedIndex >= displayRows.length) {
      const newIndex = Math.max(0, lastSelectableIndex(displayRows));
      setSelectedIndex(newIndex);
      setScrollOffset(Math.max(0, newIndex - maxVisible + 1));
      return;
    }
    // Cursor sitting on a header/spacer: at mount (selectedIndex starts at 0,
    // which is the first group's header) or when the group set changed under
    // it. Snap forward to the next real setting.
    if (!isSelectableRow(displayRows[selectedIndex])) {
      const snapped = Math.max(0, nextSelectableIndex(displayRows, selectedIndex, 1));
      setSelectedIndex(snapped);
      setScrollOffset(prev_20 => snapped >= prev_20 + maxVisible ? snapped - maxVisible + 1 : prev_20);
      return;
    }
    setScrollOffset(prev_21 => {
      if (selectedIndex < prev_21) return selectedIndex;
      if (selectedIndex >= prev_21 + maxVisible) return selectedIndex - maxVisible + 1;
      return prev_21;
    });
  }, [displayRows, selectedIndex, maxVisible]);

  // Keep the selected item visible within the scroll window.
  // Called synchronously from navigation handlers to avoid a render frame
  // where the selected item falls outside the visible window.
  const adjustScrollOffset = useCallback((newIndex_0: number) => {
    setScrollOffset(prev_22 => {
      if (newIndex_0 < prev_22) return newIndex_0;
      if (newIndex_0 >= prev_22 + maxVisible) return newIndex_0 - maxVisible + 1;
      return prev_22;
    });
  }, [maxVisible]);

  // Enter: keep all changes (already persisted by onChange handlers), close
  // with a summary of what changed.
  const handleSaveAndClose = useCallback(() => {
    // Submenu handling: each submenu has its own Enter/Esc — don't close
    // the whole panel while one is open.
    if (showSubmenu !== null) {
      return;
    }
    const formattedChanges = summarizeConfigChanges({
      changes,
      initialConfig,
      globalConfig,
      initialOutputStyle,
      currentOutputStyle,
      initialLanguage,
      currentLanguage,
      initialSettingsData,
      settingsData
    });
    if (formattedChanges.length > 0) {
      onClose(formattedChanges.join('\n'));
    } else {
      onClose('Config dialog dismissed', {
        display: 'system'
      });
    }
  }, [showSubmenu, changes, globalConfig, mainLoopModel, currentOutputStyle, currentLanguage, settingsData?.autoUpdatesChannel, isFastModeEnabled() ? (settingsData as Record<string, unknown> | undefined)?.fastMode : undefined, onClose]);

  // Restore all state stores to their mount-time snapshots. Changes are
  // applied to disk/AppState immediately on toggle, so "cancel" means
  // actively writing the old values back.
  const revertChanges = useCallback(() => {
    revertConfigChanges({
      themeSetting,
      initialThemeSetting,
      setTheme,
      initialConfig,
      initialLocalSettings,
      initialUserSettings,
      initialAppState,
      setAppState,
      initialUserMsgOptIn
    });
  }, [themeSetting, setTheme, initialLocalSettings, initialUserSettings, initialAppState, initialUserMsgOptIn, setAppState]);

  // Escape: revert all changes (if any) and close.
  const handleEscape = useCallback(() => {
    if (showSubmenu !== null) {
      return;
    }
    if (isDirty.current) {
      revertChanges();
    }
    onClose('Config dialog dismissed', {
      display: 'system'
    });
  }, [showSubmenu, revertChanges, onClose]);

  // Disable when submenu is open so the submenu's Dialog handles ESC, and in
  // search mode so the onKeyDown handler (which clears-then-exits search)
  // wins — otherwise Escape in search would jump straight to revert+close.
  useKeybinding('confirm:no', handleEscape, {
    context: 'Settings',
    isActive: showSubmenu === null && !isSearchMode && !headerFocused
  });
  // Save-and-close fires on Enter only when not in search mode (Enter there
  // exits search to the list — see the isSearchMode branch in handleKeyDown).
  useKeybinding('settings:close', handleSaveAndClose, {
    context: 'Settings',
    isActive: showSubmenu === null && !isSearchMode && !headerFocused
  });

  // Settings navigation and toggle actions via configurable keybindings.
  // Only active when not in search mode and no submenu is open.
  const toggleSetting = useCallback(() => {
    const row = displayRows[selectedIndex];
    // Headers and spacers are not selectable, but a stale index can still
    // point at one for a frame — never toggle through them.
    if (!isSelectableRow(row)) {
      return;
    }
    const setting_0 = row.item;
    if (!setting_0.onChange) {
      return;
    }
    if (setting_0.type === 'boolean') {
      isDirty.current = true;
      setting_0.onChange(!setting_0.value);
      if (setting_0.id === 'thinkingEnabled') {
        const newValue = !setting_0.value;
        const backToInitial = newValue === initialThinkingEnabled.current;
        if (backToInitial) {
          setShowThinkingWarning(false);
        } else if (context.messages.some(m_0 => m_0.type === 'assistant')) {
          setShowThinkingWarning(true);
        }
      }
      return;
    }
    if (setting_0.id === 'theme' || setting_0.id === 'model' || setting_0.id === 'teammateDefaultModel' || setting_0.id === 'showExternalIncludesDialog' || setting_0.id === 'outputStyle' || setting_0.id === 'language' || setting_0.id === 'collapseTools') {
      // managedEnum items open a submenu — isDirty is set by the submenu's
      // completion callback, not here (submenu may be cancelled).
      switch (setting_0.id) {
        case 'theme':
          setShowSubmenu('Theme');
          setTabsHidden(true);
          return;
        case 'model':
          setShowSubmenu('Model');
          setTabsHidden(true);
          return;
        case 'teammateDefaultModel':
          setShowSubmenu('TeammateModel');
          setTabsHidden(true);
          return;
        case 'showExternalIncludesDialog':
          setShowSubmenu('ExternalIncludes');
          setTabsHidden(true);
          return;
        case 'outputStyle':
          setShowSubmenu('OutputStyle');
          setTabsHidden(true);
          return;
        case 'language':
          setShowSubmenu('Language');
          setTabsHidden(true);
          return;
        case 'collapseTools':
          setShowSubmenu('CollapseTools');
          setTabsHidden(true);
          return;
      }
    }
    if (setting_0.id === 'anthropicAccount') {
      // Without an account in use there is nothing to name.
      if (accountProfile) {
        setShowSubmenu('AccountNickname');
        setTabsHidden(true);
      }
      return;
    }
    if (setting_0.id === 'autoUpdatesChannel') {
      if (autoUpdaterDisabledReason) {
        // Auto-updates are disabled - show enable dialog instead
        setShowSubmenu('EnableAutoUpdates');
        setTabsHidden(true);
        return;
      }
      const currentChannel = settingsData?.autoUpdatesChannel ?? 'latest';
      if (currentChannel === 'latest') {
        // Switching to stable - show downgrade dialog
        setShowSubmenu('ChannelDowngrade');
        setTabsHidden(true);
      } else {
        // Switching to latest - just do it and clear minimumVersion
        isDirty.current = true;
        updateSettingsForSource('userSettings', {
          autoUpdatesChannel: 'latest',
          minimumVersion: undefined
        });
        setSettingsData(prev_24 => ({
          ...prev_24,
          autoUpdatesChannel: 'latest',
          minimumVersion: undefined
        }));
      }
      return;
    }
    if (setting_0.type === 'enum') {
      isDirty.current = true;
      const currentIndex = setting_0.options.indexOf(setting_0.value);
      const nextIndex = (currentIndex + 1) % setting_0.options.length;
      setting_0.onChange(setting_0.options[nextIndex]!);
      return;
    }
  }, [accountProfile, autoUpdaterDisabledReason, displayRows, selectedIndex, settingsData?.autoUpdatesChannel, setTabsHidden]);
  const moveSelection = (delta: -1 | 1): void => {
    setShowThinkingWarning(false);
    // Skips header/spacer rows in both directions and clamps at the ends.
    const newIndex_1 = nextSelectableIndex(displayRows, selectedIndex, delta);
    if (newIndex_1 < 0) return;
    setSelectedIndex(newIndex_1);
    adjustScrollOffset(newIndex_1);
  };
  useKeybindings({
    'select:previous': () => {
      const firstIdx = firstSelectableIndex(displayRows);
      if (firstIdx < 0 || selectedIndex <= firstIdx) {
        // ↑ at top enters search mode so users can type-to-filter after
        // reaching the list boundary. Wheel-up (scroll:lineUp) clamps
        // instead — overshoot shouldn't move focus away from the list.
        setShowThinkingWarning(false);
        setIsSearchMode(true);
        setScrollOffset(0);
      } else {
        moveSelection(-1);
      }
    },
    'select:next': () => moveSelection(1),
    // Wheel. ScrollKeybindingHandler's scroll:line* returns false (not
    // consumed) when the ScrollBox content fits — which it always does
    // here because the list is paginated (slice). The event falls through
    // to this handler which navigates the list, clamping at boundaries.
    'scroll:lineUp': () => moveSelection(-1),
    'scroll:lineDown': () => moveSelection(1),
    'select:accept': toggleSetting,
    'settings:search': () => {
      setIsSearchMode(true);
      setSearchQuery('');
    }
  }, {
    context: 'Settings',
    isActive: showSubmenu === null && !isSearchMode && !headerFocused
  });

  // Combined key handling across search/list modes. Branch order mirrors
  // the original useInput gate priority: submenu and header short-circuit
  // first (their own handlers own input), then search vs. list.
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (showSubmenu !== null) return;
    if (headerFocused) return;
    // Search mode: Esc clears then exits, Enter/↓ moves to the list.
    if (isSearchMode) {
      if (e.key === 'escape') {
        e.preventDefault();
        if (searchQuery.length > 0) {
          setSearchQuery('');
        } else {
          setIsSearchMode(false);
        }
        return;
      }
      if (e.key === 'return' || e.key === 'down' || e.key === 'wheeldown') {
        e.preventDefault();
        setIsSearchMode(false);
        setSelectedIndex(Math.max(0, firstSelectableIndex(displayRows)));
        setScrollOffset(0);
      }
      return;
    }
    // List mode: left/right/tab cycle the selected option's value. These
    // keys used to switch tabs; now they only do so when the tab row is
    // explicitly focused (see headerFocused in Settings.tsx).
    if (e.key === 'left' || e.key === 'right' || e.key === 'tab') {
      e.preventDefault();
      toggleSetting();
      return;
    }
    // Section jump, handled here rather than as scroll:page{Up,Down}: those
    // actions live in the 'Scroll' context and ScrollKeybindingHandler's page
    // handlers ALWAYS consume (unlike its scroll:line*, which returns false
    // when the content fits — that's why the wheel reaches this component), so
    // a Settings-context handler never sees PgUp/PgDn. Brackets mirror
    // diff:previousSource/nextSource. With a search query there are no headers,
    // so this degrades to first/last match.
    if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      const target = sectionJumpIndex(displayRows, selectedIndex, e.key === '[' ? -1 : 1);
      if (target >= 0) {
        setShowThinkingWarning(false);
        setSelectedIndex(target);
        adjustScrollOffset(target);
      }
      return;
    }
    // Fallback: printable characters (other than those bound to actions)
    // enter search mode. Carve out j/k// — useKeybindings (still on the
    // useInput path) consumes these via stopImmediatePropagation, but
    // onKeyDown dispatches independently so we must skip them explicitly.
    if (e.ctrl || e.meta) return;
    if (e.key === 'j' || e.key === 'k' || e.key === '/') return;
    if (e.key.length === 1 && e.key !== ' ') {
      e.preventDefault();
      setIsSearchMode(true);
      setSearchQuery(e.key);
    }
  }, [showSubmenu, headerFocused, isSearchMode, searchQuery, setSearchQuery, toggleSetting, displayRows, selectedIndex, adjustScrollOffset]);
  return <Box flexDirection="column" width="100%" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      {showSubmenu === 'Theme' ? <>
          <ThemePicker onThemeSelect={setting_1 => {
        isDirty.current = true;
        setTheme(setting_1);
        // setTheme saves through the theme provider, not through this copy,
        // which the Enter summary compares against the mount-time config.
        setGlobalConfig({
          ...getGlobalConfig(),
          theme: setting_1
        });
        setShowSubmenu(null);
        setTabsHidden(false);
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} hideEscToCancel skipExitHandling={true} // Skip exit handling as Config already handles it
      />
          <Box>
            <Text dimColor italic>
              <Byline>
                <KeyboardShortcutHint shortcut="Enter" action="select" />
                <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
              </Byline>
            </Text>
          </Box>
        </> : showSubmenu === 'Model' ? <>
          <ModelPicker initial={mainLoopModel} onSelect={(model_0, _effort) => {
        isDirty.current = true;
        onChangeMainModelConfig(model_0);
        setShowSubmenu(null);
        setTabsHidden(false);
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} showFastModeNotice={isFastModeEnabled() ? isFastMode && isFastModeSupportedByModel(mainLoopModel) && isFastModeAvailable() : false} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </> : showSubmenu === 'TeammateModel' ? <>
          <ModelPicker initial={globalConfig.teammateDefaultModel ?? null} skipSettingsWrite headerText="Default model for newly spawned teammates. The leader can override via the tool call's model parameter." onSelect={(model_1, _effort_0) => {
        setShowSubmenu(null);
        setTabsHidden(false);
        // First-open-then-Enter from unset: picker highlights "Default"
        // (initial=null) and confirming would write null, silently
        // switching Opus-fallback → follow-leader. Treat as no-op.
        if (globalConfig.teammateDefaultModel === undefined && model_1 === null) {
          return;
        }
        isDirty.current = true;
        saveGlobalConfig(current_23 => current_23.teammateDefaultModel === model_1 ? current_23 : {
          ...current_23,
          teammateDefaultModel: model_1
        });
        setGlobalConfig({
          ...getGlobalConfig(),
          teammateDefaultModel: model_1
        });
        setChanges(prev_25 => ({
          ...prev_25,
          teammateDefaultModel: teammateModelDisplayString(model_1)
        }));
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </> : showSubmenu === 'ExternalIncludes' ? <>
          <ClaudeMdExternalIncludesDialog onDone={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} externalIncludes={getExternalClaudeMdIncludes(memoryFiles)} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="disable external includes" />
            </Byline>
          </Text>
        </> : showSubmenu === 'OutputStyle' ? <>
          <OutputStylePicker initialStyle={currentOutputStyle} onComplete={style => {
        isDirty.current = true;
        setCurrentOutputStyle(style ?? DEFAULT_OUTPUT_STYLE_NAME);
        setShowSubmenu(null);
        setTabsHidden(false);

        // Save to local settings
        updateSettingsForSource('localSettings', {
          outputStyle: style
        });
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </> : showSubmenu === 'Language' ? <>
          <LanguagePicker initialLanguage={currentLanguage} onComplete={language => {
        isDirty.current = true;
        setCurrentLanguage(language);
        setShowSubmenu(null);
        setTabsHidden(false);

        // Save to user settings
        updateSettingsForSource('userSettings', {
          language
        });
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </> : showSubmenu === 'CollapseTools' ? <>
          <CollapseToolsPicker folded={collapsedTools(globalConfig)} onComplete={uncollapsedTools => {
        isDirty.current = true;
        setShowSubmenu(null);
        setTabsHidden(false);
        // The list replaces what "Collapse edits" saved: undefined drops a key from the file.
        saveGlobalConfig(current_cet => ({
          ...current_cet,
          uncollapsedTools,
          collapseEditTools: undefined,
          collapseFileWritesEnabled: undefined
        }));
        setGlobalConfig({
          ...getGlobalConfig(),
          uncollapsedTools,
          collapseEditTools: undefined,
          collapseFileWritesEnabled: undefined
        });
      }} onCancel={() => {
        setShowSubmenu(null);
        setTabsHidden(false);
      }} />
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="confirm" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </> : showSubmenu === 'AccountNickname' && accountProfile ? <AccountNicknameScreen kind="claudeAiOauth" name={accountProfile.name} taken={(globalConfig.providerProfiles ?? []).filter(({
      id
    }) => id !== accountProfile.id).map(({
      name
    }) => name)} onRename={name_0 => {
      isDirty.current = true;
      setShowSubmenu(null);
      setTabsHidden(false);
      renameProviderProfile(accountProfile.id, name_0);
      setGlobalConfig(getGlobalConfig());
    }} onBack={() => {
      setShowSubmenu(null);
      setTabsHidden(false);
    }} /> : showSubmenu === 'EnableAutoUpdates' ? <Dialog title="Enable Auto-Updates" onCancel={() => {
      setShowSubmenu(null);
      setTabsHidden(false);
    }} hideBorder hideInputGuide>
          {autoUpdaterDisabledReason?.type !== 'config' ? <>
              <Text>
                {autoUpdaterDisabledReason?.type === 'env' ? 'Auto-updates are controlled by an environment variable and cannot be changed here.' : 'Auto-updates are disabled in development builds.'}
              </Text>
              {autoUpdaterDisabledReason?.type === 'env' && <Text dimColor>
                  Unset {autoUpdaterDisabledReason.envVar} to re-enable
                  auto-updates.
                </Text>}
            </> : <Select options={[{
        label: 'Enable with latest channel',
        value: 'latest'
      }, {
        label: 'Enable with stable channel',
        value: 'stable'
      }]} onChange={(channel: string) => {
        isDirty.current = true;
        setShowSubmenu(null);
        setTabsHidden(false);
        saveGlobalConfig(current_24 => ({
          ...current_24,
          autoUpdates: true
        }));
        setGlobalConfig({
          ...getGlobalConfig(),
          autoUpdates: true
        });
        updateSettingsForSource('userSettings', {
          autoUpdatesChannel: channel as 'latest' | 'stable',
          minimumVersion: undefined
        });
        setSettingsData(prev_26 => ({
          ...prev_26,
          autoUpdatesChannel: channel as 'latest' | 'stable',
          minimumVersion: undefined
        }));
      }} />}
        </Dialog> : showSubmenu === 'ChannelDowngrade' ? <ChannelDowngradeDialog currentVersion={MACRO.VERSION} onChoice={(choice: ChannelDowngradeChoice) => {
      setShowSubmenu(null);
      setTabsHidden(false);
      if (choice === 'cancel') {
        // User cancelled - don't change anything
        return;
      }
      isDirty.current = true;
      // Switch to stable channel
      const newSettings: {
        autoUpdatesChannel: 'stable';
        minimumVersion?: string;
      } = {
        autoUpdatesChannel: 'stable'
      };
      if (choice === 'stay') {
        // User wants to stay on current version until stable catches up
        newSettings.minimumVersion = MACRO.VERSION;
      }
      updateSettingsForSource('userSettings', newSettings);
      setSettingsData(prev_27 => ({
        ...prev_27,
        ...newSettings
      }));
    }} /> : <Box flexDirection="column" gap={1} marginY={insideModal ? undefined : 1}>
          <SearchBox query={searchQuery} isFocused={isSearchMode && !headerFocused} isTerminalFocused={isTerminalFocused} cursorOffset={searchCursorOffset} placeholder="Search settings…" />
          <Box flexDirection="column">
            {displayRows.length === 0 ? <Text dimColor italic>
                No settings match &quot;{searchQuery}&quot;
              </Text> : <>
                {hiddenAbove > 0 && <Text dimColor>
                    {figures.arrowUp} {hiddenAbove} more above
                  </Text>}
                {displayRows.slice(scrollOffset, scrollOffset + maxVisible).map((row_0, i) => {
            const actualIndex = scrollOffset + i;
            // Spacer: a real row (not marginTop) so one array index is one
            // painted line and the slice above stays a height budget.
            if (row_0.kind === 'spacer') {
              return <Text key={row_0.id}> </Text>;
            }
            // Two spaces align the label with the settings' "pointer + space".
            if (row_0.kind === 'header') {
              return <Text key={row_0.id} dimColor>
                        {'  '}{row_0.label}
                      </Text>;
            }
            const setting_2 = row_0.item;
            const isSelected = actualIndex === selectedIndex && !headerFocused && !isSearchMode;
            return <React.Fragment key={setting_2.id}>
                        <Box>
                          <Box width={labelWidth} flexShrink={0} paddingRight={1}>
                            <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                              {isSelected ? figures.pointer : ' '}{' '}
                              {setting_2.label}
                            </Text>
                          </Box>
                          <Box key={isSelected ? 'selected' : 'unselected'}>
                            {setting_2.type === 'boolean' ?
                              // The warning nests in the value's <Text>: as a
                              // sibling it is its own column, wraps inside it
                              // and makes this row two lines (ink-tui.md §10).
                              <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                {setting_2.value.toString()}
                                {showThinkingWarning && setting_2.id === 'thinkingEnabled' && <Text color="warning">
                                      {' '}
                                      Changing thinking mode mid-conversation
                                      will increase latency and may reduce
                                      quality.
                                    </Text>}
                              </Text> : setting_2.id === 'theme' ? <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                {THEME_LABELS[setting_2.value.toString()] ?? setting_2.value.toString()}
                              </Text> : setting_2.id === 'notifChannel' ? <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                <NotifChannelLabel value={setting_2.value.toString()} />
                              </Text> : setting_2.id === 'defaultPermissionMode' ? <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                {permissionModeTitle(setting_2.value as PermissionMode)}
                              </Text> : setting_2.id === 'autoUpdatesChannel' && autoUpdaterDisabledReason ?
                              // One line, not a stacked Box: the reason on its
                              // own row would make this entry two lines tall.
                              <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                disabled{' '}
                                <Text dimColor>
                                  ({formatAutoUpdaterDisabledReason(autoUpdaterDisabledReason)})
                                </Text>
                              </Text> : <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                                {setting_2.value.toString()}
                                {setting_2.type === 'managedEnum' && setting_2.note && <Text dimColor>
                                    {' '}
                                    ({setting_2.note})
                                  </Text>}
                              </Text>}
                          </Box>
                        </Box>
                      </React.Fragment>;
          })}
                {hiddenBelow > 0 && <Text dimColor>
                    {figures.arrowDown} {hiddenBelow} more below
                  </Text>}
              </>}
          </Box>
          {headerFocused ? <Text dimColor>
              <Byline>
                <KeyboardShortcutHint shortcut="←/→ tab" action="switch" />
                <KeyboardShortcutHint shortcut="↓" action="return" />
                <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="close" />
              </Byline>
            </Text> : isSearchMode ? <Text dimColor>
              <Byline>
                <Text>Type to filter</Text>
                <KeyboardShortcutHint shortcut="Enter/↓" action="select" />
                <KeyboardShortcutHint shortcut="↑" action="tabs" />
                <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="clear" />
              </Byline>
            </Text> : <Text dimColor>
              <Byline>
                <ConfigurableShortcutHint action="select:accept" context="Settings" fallback="Space" description="change" />
                <ConfigurableShortcutHint action="settings:close" context="Settings" fallback="Enter" description="save" />
                <ConfigurableShortcutHint action="settings:search" context="Settings" fallback="/" description="search" />
                <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
              </Byline>
            </Text>}
        </Box>}
    </Box>;
}
