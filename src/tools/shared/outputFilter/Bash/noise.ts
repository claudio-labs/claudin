/**
 * What a command prints that says nothing about the run. `applyBashFilterToStdout`
 * drops it from a successful result before the pipeline sees the text, so the
 * cut and the marker are sized on what is left, and there is no marker for it:
 * nothing the model asked for is missing.
 *
 * Deleting text is what the rest of the floor does not do (`floor.ts`), so
 * each rule is as narrow as the case it was written for. Census of
 * 2026-12-07..25 on a Mac, 8,083 Bash and 1,219 Git calls:
 *
 * - progress a program redraws with `\r`: 79k chars, nearly all of it git's
 *   `Updating files:  12% (2715/22627)`, about 3k for each `git worktree add`.
 *
 * Over that corpus nothing either rule deleted read as an error.
 */
import { findErrorIndices } from "src/tools/shared/outputFilter/Bash/cutShape.js";

/** A `\r` with text after it on the line; one that ends the line is a CRLF. */
const REDRAWN_RE = /\r(?=[^\r\n])/;
const DIGITS_RE = /\d+/g;
const BLANKS_RE = /\s+/g;

/** A draw without what changes from one to the next: its numbers and its padding. */
function drawTemplate(draw: string): string {
  return draw.replace(DIGITS_RE, "#").replace(BLANKS_RE, " ").trim();
}

/**
 * The line without the draws the next one repeats, numbers and spacing aside.
 *
 * A terminal keeps only the last draw, and so do the Build and Container tools
 * (`stripProgressRewrites`, `stripCarriageRewrites`). Here an error printed
 * between two redraws would go with them, so a draw is dropped only when the
 * next one starts with the same text, and never when it reads as an error.
 */
function dropRedraws(line: string): string {
  const draws = line.split("\r");
  const templates = draws.map(drawTemplate);
  return draws
    .filter((draw, i) => {
      const next = templates[i + 1];
      return next === undefined || !next.startsWith(templates[i]!) || findErrorIndices([draw]).length > 0;
    })
    .join("\r");
}

export function dropNoise(text: string): string {
  if (!REDRAWN_RE.test(text)) return text;
  return text
    .split("\n")
    .map((line) => (REDRAWN_RE.test(line) ? dropRedraws(line) : line))
    .join("\n");
}
