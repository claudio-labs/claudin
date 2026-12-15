// Special characters that macOS Option+key produces, mapped to their
// keybinding equivalents, written as a Mac keyboard names the key. Used to
// detect Option+key shortcuts on macOS terminals that don't have "Option as
// Meta" enabled.
export const MACOS_OPTION_SPECIAL_CHARS = {
  '†': 'option+t', // Option+T -> thinking toggle
  π: 'option+p', // Option+P -> model picker
  ø: 'option+o', // Option+O -> fast mode
} as const satisfies Record<string, string>

export function isMacosOptionChar(
  char: string,
): char is keyof typeof MACOS_OPTION_SPECIAL_CHARS {
  return char in MACOS_OPTION_SPECIAL_CHARS
}
