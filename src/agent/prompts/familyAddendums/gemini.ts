import { isBashPrefixShapesEnabled, isGeminiBatchEditsEnabled } from 'src/agent/prompts/steeringToggles.js'

export const GEMINI_ADDENDUM = `# Notes for this model

- After completing a code modification or file operation, do not provide a summary unless asked.
- Aim for fewer than 3 lines of text output per response whenever practical.
- Prefer non-interactive command flags (\`npm init -y\`, not \`npm init\`).
- If the user cancels a tool call, do not retry it; ask for the preferred path forward.`

/**
 * CLAUDIN_BASH_PREFIX_SHAPES=1 (steeringToggles.ts): the shapes that make an
 * "always allow" save a whole-command rule — which never matches again —
 * instead of a prefix one. Each shape named here is held to the rule engine in
 * gemini.test.ts (getSimpleCommandPrefix + the injection validator), so a
 * change that stops penalizing one turns this into a lie the test catches.
 * `xargs grep`, `sudo <subcommand>` and a plain `$VAR` are left out on
 * purpose: the engine gives those a prefix rule today.
 */
export const GEMINI_PREFIX_SHAPES_BULLET =
  'When the user chooses "always allow" for a Bash command, the rule is the first two words (`git commit:*`) only when the second is a subcommand; any other shape saves the whole command, which never matches again. Where practical, keep commands in that shape: call the binary directly rather than through `timeout`, `env` or `nice`; no `VAR=value` ahead of the binary; run `$(...)` substitutions as their own step and pass literal values instead of `${VAR}`.'

/**
 * CLAUDIN_GEMINI_BATCH_EDITS=1: the Anthropic addendum's clause
 * (ANTHROPIC_BATCHED_EDITS_ADDENDUM) in its default form, for a family that
 * gets only the harness bullet covering searches and reads.
 */
export const GEMINI_BATCHED_EDITS_BULLET =
  'When a change touches several files, land it as ONE Patch call with a section per file, and Read every one of those files first in a single message. One patch per file is the anti-pattern here, not the careful option.'

/** The addendum with its two opt-in levers: byte-identical to `GEMINI_ADDENDUM` when both are unset. */
export function getGeminiAddendum(): string {
  return [
    GEMINI_ADDENDUM,
    isBashPrefixShapesEnabled() ? GEMINI_PREFIX_SHAPES_BULLET : null,
    isGeminiBatchEditsEnabled() ? GEMINI_BATCHED_EDITS_BULLET : null,
  ]
    .filter(part => part !== null)
    .join('\n')
}
