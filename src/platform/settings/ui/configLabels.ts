// Display labels for /config values (the teammate model, the theme names), moved out of Config.tsx.
import { modelDisplayString } from 'src/providers/model/model.js';
import { getHardcodedTeammateModelFallback } from 'src/agent/coordinator/swarm/teammateModel.js';
export function teammateModelDisplayString(value: string | null | undefined): string {
  if (value === undefined) {
    return modelDisplayString(getHardcodedTeammateModelFallback());
  }
  if (value === null) return "Default (leader's model)";
  return modelDisplayString(value);
}
export const THEME_LABELS: Record<string, string> = {
  auto: 'Auto (match terminal)',
  dark: 'Dark mode',
  light: 'Light mode',
  'dark-daltonized': 'Dark mode (colorblind-friendly)',
  'light-daltonized': 'Light mode (colorblind-friendly)',
  'dark-ansi': 'Dark mode (ANSI colors only)',
  'light-ansi': 'Light mode (ANSI colors only)',
  terminal: 'Terminal default (inherit colors)',
  dracula: 'Dracula',
  'catppuccin-mocha': 'Catppuccin Mocha (dark)',
  'catppuccin-latte': 'Catppuccin Latte (light)',
  'tokyo-night': 'Tokyo Night',
  nord: 'Nord',
  'gruvbox-dark': 'Gruvbox Dark'
};
