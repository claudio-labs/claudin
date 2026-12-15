import { feature } from 'bun:bundle'
import { satisfies } from 'src/shared/semver.js'
import { isRunningWithBun } from 'src/platform/install/bundledMode.js'
import { getPlatform } from 'src/shared/proc/platform.js'
import type { KeybindingBlock } from 'src/terminal/keybindings/types.js'

/**
 * Default keybindings that match current Claude Code behavior.
 */

// Platform-specific image paste shortcut:
// - Windows: alt+v (ctrl+v is system paste)
// - Other platforms: ctrl+v
const IMAGE_PASTE_KEY = getPlatform() === 'windows' ? 'alt+v' : 'ctrl+v'

// Modifier-only chords (like shift+tab) may fail on Windows Terminal without VT mode
// See: https://github.com/microsoft/terminal/issues/879#issuecomment-618801651
// Node enabled VT mode in 24.2.0 / 22.17.0: https://github.com/nodejs/node/pull/58358
// Bun enabled VT mode in 1.2.23: https://github.com/oven-sh/bun/pull/21161
const SUPPORTS_TERMINAL_VT_MODE =
  getPlatform() !== 'windows' ||
  (isRunningWithBun()
    ? satisfies(process.versions.bun, '>=1.2.23')
    : satisfies(process.versions.node, '>=22.17.0 <23.0.0 || >=24.2.0'))

// Platform-specific mode cycle shortcut:
// - Windows without VT mode: meta+m (shift+tab doesn't work reliably)
// - Other platforms: shift+tab
const MODE_CYCLE_KEY = SUPPORTS_TERMINAL_VT_MODE ? 'shift+tab' : 'meta+m'

export const DEFAULT_BINDINGS: KeybindingBlock[] = [
  {
    context: 'Global',
    bindings: {
      // ctrl+c and ctrl+d use special time-based double-press handling.
      // They ARE defined here so the resolver can find them.
      'ctrl+c': 'app:interrupt',
      'ctrl+d': 'app:exit',
      'ctrl+l': 'app:redraw',
      'ctrl+t': 'app:toggleTodos',
      'ctrl+o': 'app:toggleTranscript',
      'ctrl+shift+o': 'app:toggleTeammatePreview',
      'ctrl+r': 'history:search',
      // File navigation. cmd+ bindings only fire on kitty-protocol terminals;
      // ctrl+shift is the portable fallback.
      ...(feature('QUICK_SEARCH')
        ? {
            'ctrl+shift+f': 'app:globalSearch' as const,
            'cmd+shift+f': 'app:globalSearch' as const,
            'ctrl+shift+p': 'app:quickOpen' as const,
            'cmd+shift+p': 'app:quickOpen' as const,
          }
        : {}),
    },
  },
  {
    context: 'Chat',
    bindings: {
      escape: 'chat:cancel',
      // ctrl+x chord prefix avoids shadowing readline editing keys (ctrl+a/b/e/f/...).
      'ctrl+x ctrl+k': 'chat:killAgents',
      [MODE_CYCLE_KEY]: 'chat:cycleMode',
      'meta+p': 'chat:modelPicker',
      'meta+o': 'chat:fastMode',
      'meta+t': 'chat:thinkingToggle',
      // Cycle session effort up/down without opening the /effort picker.
      'shift+right': 'chat:increaseEffort',
      'shift+left': 'chat:decreaseEffort',
      enter: 'chat:submit',
      up: 'history:previous',
      down: 'history:next',
      // Editing shortcuts (defined here, migration in progress)
      // Undo has two bindings to support different terminal behaviors:
      // - ctrl+_ for legacy terminals (send \x1f control char)
      // - ctrl+shift+- for Kitty protocol (sends physical key with modifiers)
      'ctrl+_': 'chat:undo',
      'ctrl+shift+-': 'chat:undo',
      // ctrl+x ctrl+e is the readline-native edit-and-execute-command binding.
      'ctrl+x ctrl+e': 'chat:externalEditor',
      // ctrl+g / ctrl+e open the /diff reviewer and the /explorer file tree
      // (replacing the old typed gg/ee chords). These override readline's
      // end-of-line (ctrl+e — use the End key instead) and the single-key
      // external-editor shortcut — $EDITOR stays reachable on ctrl+x ctrl+e.
      // ctrl+g is a toggle: with the reviewer already up it closes it (the
      // mirror inside the panel is `diff:close`).
      'ctrl+g': 'chat:openDiff',
      'ctrl+e': 'chat:openExplorer',
      // Only while the prompt is empty (PromptInput gates the handler): with
      // text in it, ← still moves the cursor.
      left: 'chat:openSessions',
      'ctrl+s': 'chat:stash',
      // Side panel only: step INTO the panel on the right. ctrl+g opens and
      // closes the reviewer, so overloading it to mean "focus" as well would
      // have one key doing two jobs.
      'ctrl+right': 'chat:focusPanel',
      // macOS keeps ctrl+arrows for Spaces and Mission Control, so the terminal
      // never sends them there. Every pane-focus key has a ctrl+x chord beside
      // it, and the hints name the chord on macOS (focusKeyHint.ts).
      'ctrl+x right': 'chat:focusPanel',
      // Image paste shortcut (platform-specific key defined above)
      [IMAGE_PASTE_KEY]: 'chat:imagePaste',
      ...(feature('MESSAGE_ACTIONS')
        ? { 'shift+up': 'chat:messageActions' as const }
        : {}),
    },
  },
  {
    context: 'Autocomplete',
    bindings: {
      tab: 'autocomplete:accept',
      escape: 'autocomplete:dismiss',
      up: 'autocomplete:previous',
      down: 'autocomplete:next',
    },
  },
  {
    context: 'Settings',
    bindings: {
      // Settings menu uses escape only (not 'n') to dismiss
      escape: 'confirm:no',
      // Config panel list navigation (reuses Select actions)
      up: 'select:previous',
      down: 'select:next',
      k: 'select:previous',
      j: 'select:next',
      'ctrl+p': 'select:previous',
      'ctrl+n': 'select:next',
      // Toggle/activate the selected setting (space only — enter saves & closes)
      space: 'select:accept',
      // Save and close the config panel
      enter: 'settings:close',
      // Enter search mode
      '/': 'settings:search',
      // Retry loading usage data (only active on error)
      r: 'settings:retry',
      // Usage tab: switch the token-usage contribution window
      d: 'settings:usageDay',
      w: 'settings:usageWeek',
      // Usage tab: step through the registered providers (←/→ belong to the tab row)
      '[': 'settings:usagePrevProvider',
      ']': 'settings:usageNextProvider',
    },
  },
  {
    context: 'Confirmation',
    bindings: {
      y: 'confirm:yes',
      n: 'confirm:no',
      enter: 'confirm:yes',
      escape: 'confirm:no',
      // Navigation for dialogs with lists
      up: 'confirm:previous',
      down: 'confirm:next',
      tab: 'confirm:nextField',
      space: 'confirm:toggle',
      // Cycle modes (used in file permission dialogs and teams dialog)
      'shift+tab': 'confirm:cycleMode',
      // Toggle permission explanation in permission dialogs
      'ctrl+e': 'confirm:toggleExplanation',
      // Toggle permission debug info
      'ctrl+d': 'permission:toggleDebug',
    },
  },
  {
    context: 'Tabs',
    bindings: {
      // Tab cycling navigation
      tab: 'tabs:next',
      'shift+tab': 'tabs:previous',
      right: 'tabs:next',
      left: 'tabs:previous',
    },
  },
  {
    context: 'Transcript',
    bindings: {
      'ctrl+e': 'transcript:toggleShowAll',
      'ctrl+c': 'transcript:exit',
      escape: 'transcript:exit',
      // q — pager convention (less, tmux copy-mode). Transcript is a modal
      // reading view with no prompt, so q-as-literal-char has no owner.
      q: 'transcript:exit',
    },
  },
  {
    context: 'HistorySearch',
    bindings: {
      'ctrl+r': 'historySearch:next',
      escape: 'historySearch:accept',
      tab: 'historySearch:accept',
      'ctrl+c': 'historySearch:cancel',
      enter: 'historySearch:execute',
    },
  },
  {
    context: 'Task',
    bindings: {
      // Background running foreground tasks (bash commands, agents)
      // In tmux, users must press ctrl+b twice (tmux prefix escape)
      'ctrl+b': 'task:background',
    },
  },
  {
    context: 'ThemePicker',
    bindings: {
      'ctrl+t': 'theme:toggleSyntaxHighlighting',
    },
  },
  {
    context: 'Scroll',
    bindings: {
      pageup: 'scroll:pageUp',
      pagedown: 'scroll:pageDown',
      wheelup: 'scroll:lineUp',
      wheeldown: 'scroll:lineDown',
      'ctrl+home': 'scroll:top',
      'ctrl+end': 'scroll:bottom',
      // Selection copy. ctrl+shift+c is standard terminal copy.
      // cmd+c only fires on terminals using the kitty keyboard
      // protocol (kitty/WezTerm/ghostty/iTerm2) where the super
      // modifier actually reaches the pty — inert elsewhere.
      // Esc-to-clear and contextual ctrl+c are handled via raw
      // useInput so they can conditionally propagate.
      'ctrl+shift+c': 'selection:copy',
      'cmd+c': 'selection:copy',
    },
  },
  {
    context: 'Help',
    bindings: {
      escape: 'help:dismiss',
    },
  },
  // Attachment navigation (select dialog image attachments)
  {
    context: 'Attachments',
    bindings: {
      right: 'attachments:next',
      left: 'attachments:previous',
      backspace: 'attachments:remove',
      delete: 'attachments:remove',
      down: 'attachments:exit',
      escape: 'attachments:exit',
    },
  },
  // Footer indicator navigation (tasks, teams, diff, loop)
  {
    context: 'Footer',
    bindings: {
      up: 'footer:up',
      'ctrl+p': 'footer:up',
      down: 'footer:down',
      'ctrl+n': 'footer:down',
      right: 'footer:next',
      left: 'footer:previous',
      enter: 'footer:openSelected',
      // x stops/dismisses the selected task row (agent panel + task tree).
      // On the viewed-agent steering row the handler manually inserts 'x'
      // into the prompt input (preserving the typed-through feel of viewing
      // an agent), then consumes the key. On a tree header it's a no-op but
      // still consumed; only the global "no target" fall-through returns
      // false to let x type into the prompt as normal.
      x: 'footer:close',
      escape: 'footer:clearSelection',
    },
  },
  // Message selector (rewind dialog) navigation
  {
    context: 'MessageSelector',
    bindings: {
      up: 'messageSelector:up',
      down: 'messageSelector:down',
      k: 'messageSelector:up',
      j: 'messageSelector:down',
      'ctrl+p': 'messageSelector:up',
      'ctrl+n': 'messageSelector:down',
      'ctrl+up': 'messageSelector:top',
      'shift+up': 'messageSelector:top',
      'meta+up': 'messageSelector:top',
      'shift+k': 'messageSelector:top',
      'ctrl+down': 'messageSelector:bottom',
      'shift+down': 'messageSelector:bottom',
      'meta+down': 'messageSelector:bottom',
      'shift+j': 'messageSelector:bottom',
      enter: 'messageSelector:select',
    },
  },
  // PromptInput unmounts while cursor active — no key conflict.
  ...(feature('MESSAGE_ACTIONS')
    ? [
        {
          context: 'MessageActions' as const,
          bindings: {
            up: 'messageActions:prev' as const,
            down: 'messageActions:next' as const,
            k: 'messageActions:prev' as const,
            j: 'messageActions:next' as const,
            // meta = cmd on macOS; super for kitty keyboard-protocol — bind both.
            'meta+up': 'messageActions:top' as const,
            'meta+down': 'messageActions:bottom' as const,
            'super+up': 'messageActions:top' as const,
            'super+down': 'messageActions:bottom' as const,
            // Mouse selection extends on shift+arrow (ScrollKeybindingHandler:573) when present —
            // correct layered UX: esc clears selection, then shift+↑ jumps.
            'shift+up': 'messageActions:prevUser' as const,
            'shift+down': 'messageActions:nextUser' as const,
            escape: 'messageActions:escape' as const,
            'ctrl+c': 'messageActions:ctrlc' as const,
            // Mirror MESSAGE_ACTIONS. Not imported — would pull React/ink into this config module.
            enter: 'messageActions:enter' as const,
            c: 'messageActions:c' as const,
            p: 'messageActions:p' as const,
          },
        },
      ]
    : []),
  // Diff dialog navigation
  {
    context: 'DiffDialog',
    bindings: {
      escape: 'diff:dismiss',
      // The mirror of the Chat-context ctrl+g, which cannot be reached from
      // inside the panel (the dialog resolves against DiffDialog/Global, and
      // nothing registers Chat as active). Unlike Esc it closes outright rather
      // than peeling selection → focus → dialog: a toggle that sometimes only
      // dropped a selection would not read as a toggle.
      'ctrl+g': 'diff:close',
      // ←/→ move focus between the list (Files/Log) and the diff/content pane;
      // [ / ] cycle the Local Changes source (working tree / turns / stashes).
      left: 'diff:focusList',
      right: 'diff:focusContent',
      '[': 'diff:previousSource',
      ']': 'diff:nextSource',
      up: 'diff:previousFile',
      down: 'diff:nextFile',
      enter: 'diff:viewDetails',
      tab: 'diff:nextTab',
      r: 'diff:refresh',
      a: 'diff:expandAll',
      // Side panel only: step back OUT to the chat prompt on the left, the
      // mirror of the ctrl+right that stepped in.
      'ctrl+left': 'diff:focusPrompt',
      // The ctrl+x chords stand in for the ctrl+arrows on macOS (see Chat).
      'ctrl+x left': 'diff:focusPrompt',
      // The Local sections are stacked, so focus moves vertically too. Plain
      // ↑/↓ are taken — they move the diff cursor, which is how a selection is
      // extended — hence the modifier. (`ctrl+up`/`ctrl+down` are otherwise
      // only bound under MessageSelector, a context that is never active here.)
      'ctrl+up': 'diff:focusSectionUp',
      'ctrl+down': 'diff:focusSectionDown',
      'ctrl+x up': 'diff:focusSectionUp',
      'ctrl+x down': 'diff:focusSectionDown',
      // Start / clear a visual line selection in the diff pane.
      v: 'diff:select',
      // Revert the working-tree hunk under the diff cursor (asks first).
      x: 'diff:revertHunk',
    },
  },
  // /explorer: move between the file tree and the editor. After Chat on
  // purpose: Chat handlers stay registered under every dialog
  // (useCancelRequest), so `ctrl+x right` matches chat:focusPanel too, and
  // the later block wins the tie.
  {
    context: 'Explorer',
    bindings: {
      'ctrl+right': 'explorer:focusEditor',
      'ctrl+left': 'explorer:focusTree',
      // For macOS, which keeps ctrl+arrows (see Chat).
      'ctrl+x right': 'explorer:focusEditor',
      'ctrl+x left': 'explorer:focusTree',
    },
  },
  // Model picker effort cycling (internal-only)
  {
    context: 'ModelPicker',
    bindings: {
      left: 'modelPicker:decreaseEffort',
      right: 'modelPicker:increaseEffort',
    },
  },
  // Select component navigation (used by /model, /resume, permission prompts, etc.)
  {
    context: 'Select',
    bindings: {
      up: 'select:previous',
      down: 'select:next',
      j: 'select:next',
      k: 'select:previous',
      'ctrl+n': 'select:next',
      'ctrl+p': 'select:previous',
      enter: 'select:accept',
      escape: 'select:cancel',
      // Only SearchableSelect registers handlers for these two, so a plain
      // Select still sees '/' and ctrl+f as unhandled input.
      '/': 'select:search',
      'ctrl+f': 'select:toggleFavorite',
    },
  },
  // Plugin dialog actions (manage, browse, discover plugins)
  // Navigation (select:*) uses the Select context above
  {
    context: 'Plugin',
    bindings: {
      space: 'plugin:toggle',
      i: 'plugin:install',
    },
  },
  // Memory-directory browser actions (/memory → Private/Team memory)
  // Navigation (select:*) uses the Select context above. Both are plain
  // letters, so the browser stands them down while the search box has focus.
  {
    context: 'Memory',
    bindings: {
      o: 'memory:openFolder',
      d: 'memory:delete',
    },
  },
]
