import { readFile, writeFile } from 'node:fs/promises';
import type { LlmClient } from '../llm/client.js';
import { render } from '../llm/prompts.js';
import { HealSuggestion } from '../types/plan.js';
import { parseGenerated } from '../generator/merge.js';

/**
 * Selector repair (prompt `06-heal-selector.md`).
 *
 * Healing is advisory: {@link suggestFix} proposes a replacement with an honest
 * confidence, and {@link applyFix} writes it into a spec only inside the
 * generated markers, leaving an audit comment behind. Nothing here decides on
 * its own that a suggestion is good enough to apply — that is the caller's call,
 * and low-confidence suggestions are meant for human review.
 */

export interface HealRequest {
  /** The locator expression that stopped resolving, e.g. `getByRole('button', { name: 'Save' })`. */
  failingLocator: string;
  /** What the assertion was trying to prove, and the step it belonged to. */
  intent: string;
  /** Current DOM around where the element used to be. */
  domSnippet: string;
  /** The Playwright error text. */
  error: string;
}

/** Most DOM we hand the model; a whole page would drown the signal. */
const MAX_SNIPPET_CHARS = 12_000;
const MAX_ERROR_CHARS = 2_000;

/** A healed selector may never be CSS or XPath, whatever the model suggests. */
const FORBIDDEN = [/\blocator\s*\(/, /xpath\s*=/i, /^\s*[.#[]/];

export async function suggestFix(args: HealRequest, llm: LlmClient): Promise<HealSuggestion> {
  const prompt = await render('06-heal-selector', {
    failingLocator: args.failingLocator,
    assertionIntent: args.intent,
    errorMessage: clip(args.error, MAX_ERROR_CHARS),
    domSnippet: clip(args.domSnippet, MAX_SNIPPET_CHARS),
  });

  const suggestion = await llm.completeJson([{ role: 'user', content: prompt }], HealSuggestion);
  const replacement = suggestion.replacement.trim().replace(/^page\./, '').replace(/;$/, '');

  const rejected = FORBIDDEN.find((pattern) => pattern.test(replacement));
  if (rejected !== undefined) {
    // Never surface a CSS/XPath repair as usable: force it to the bottom of the
    // confidence scale so callers treat it as "needs a human".
    return {
      replacement,
      confidence: 0,
      rationale: `Rejected: the suggested replacement uses a CSS or XPath selector, which generated code forbids. ${suggestion.rationale}`,
    };
  }

  return { ...suggestion, replacement };
}

/**
 * Replace `oldExpr` with `newExpr` in `specPath`, but only inside
 * `// @generated-start` / `// @generated-end` regions, and append a
 * `// @healed <ISO ts>: was <oldExpr>` line to every block that changed.
 *
 * Hand-written code outside the markers is never touched. Throws when the
 * expression does not occur inside any generated block, so a caller can tell
 * "healed" from "silently did nothing".
 */
export async function applyFix(specPath: string, oldExpr: string, newExpr: string): Promise<void> {
  if (oldExpr === '') throw new Error('applyFix: oldExpr must not be empty');
  if (oldExpr === newExpr) throw new Error('applyFix: oldExpr and newExpr are identical');

  const source = await readFile(specPath, 'utf8');
  const parsed = parseGenerated(source);
  const timestamp = new Date().toISOString();
  const note = `// @healed ${timestamp}: was ${oneLine(oldExpr)}`;

  let replacements = 0;
  const out: string[] = [];

  for (const segment of parsed.segments) {
    if (segment.kind === 'text') {
      out.push(...segment.lines);
      continue;
    }

    let changedHere = 0;
    const lines = segment.lines.map((line) => {
      if (/@generated-(?:start|end)\b/.test(line)) return line;
      if (!line.includes(oldExpr)) return line;
      changedHere += line.split(oldExpr).length - 1;
      return line.split(oldExpr).join(newExpr);
    });

    if (changedHere > 0) {
      replacements += changedHere;
      const endIndex = lines.findIndex((line) => /@generated-end\b/.test(line));
      const indent = /^([ \t]*)/.exec(lines[endIndex] ?? '')?.[1] ?? '';
      if (endIndex >= 0) lines.splice(endIndex, 0, `${indent}${note}`);
      else lines.push(note);
    }

    out.push(...lines);
  }

  if (replacements === 0) {
    throw new Error(
      `applyFix: ${JSON.stringify(oldExpr)} does not occur inside a generated block in ${specPath}`,
    );
  }

  await writeFile(specPath, out.join('\n'), 'utf8');
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n<!-- truncated ${value.length - max} chars -->`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}
