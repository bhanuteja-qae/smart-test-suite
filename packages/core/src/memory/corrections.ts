import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CorrectionLog } from '../types/memory.js';
import type { Correction } from '../types/memory.js';
import type { PageNode } from '../types/site.js';
import { parseGenerated } from '../generator/merge.js';

/**
 * Persistent memory of human corrections.
 *
 * Deliberately narrow. This stores *observations* — what a human changed, on a
 * page in a known state — and never inferences or cross-site priors. A belief
 * carried from one site to another is precisely the plausible-guess failure the
 * rest of the architecture exists to prevent.
 */

const FILE = 'memory/corrections.json';

/**
 * Fingerprint of everything about a page a generated test could depend on.
 *
 * Screenshots, vitals and console output are excluded: they vary run to run
 * without the page meaningfully changing, and would expire every correction on
 * every crawl.
 */
export function hashPage(page: PageNode): string {
  const material = JSON.stringify({
    route: page.routePattern,
    title: page.title,
    headings: page.headings,
    sections: page.sections.map((s) => [s.heading, s.text]),
    interactive: page.interactive.map((s) => s.expression).sort(),
    forms: page.forms.map((f) => [f.id, f.method, f.fields.map((x) => x.name).sort()]),
  });
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

export async function loadCorrections(projectDir: string, projectId: string): Promise<CorrectionLog> {
  try {
    const raw = await readFile(path.join(projectDir, FILE), 'utf8');
    const parsed = CorrectionLog.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    /* no memory yet */
  }
  return { projectId, corrections: [], lastGenerated: {} };
}

export async function saveCorrections(projectDir: string, log: CorrectionLog): Promise<void> {
  const target = path.join(projectDir, FILE);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(log, null, 2)}\n`, 'utf8');
}

/**
 * Compare what is on disk against what this tool last generated, and record any
 * block a human changed.
 *
 * Returns the block ids that were edited. The caller must not overwrite those —
 * clobbering a human fix is how the tool used to discard review effort even when
 * the merge markers were working as designed (merge protected text *outside*
 * markers; an assertion corrected *inside* one was silently replaced).
 */
export function detectEdits(
  relativePath: string,
  onDisk: string | null,
  log: CorrectionLog,
  context: { route: string; pageHash: string; caseIdFor: (blockId: string) => string },
): { editedBlockIds: Set<string>; recorded: Correction[] } {
  const editedBlockIds = new Set<string>();
  const recorded: Correction[] = [];
  if (onDisk === null) return { editedBlockIds, recorded };

  const parsed = parseGenerated(onDisk);
  for (const [blockId, lines] of parsed.blocks) {
    const key = `${relativePath}#${blockId}`;
    const previous = log.lastGenerated[key];
    if (previous === undefined) continue;

    const current = lines.join('\n');
    if (normalise(current) === normalise(previous)) continue;

    editedBlockIds.add(blockId);
    // One correction per block: the newest edit supersedes any earlier one.
    const existing = log.corrections.findIndex((c) => c.id === key);
    const correction: Correction = {
      id: key,
      route: context.route,
      caseId: context.caseIdFor(blockId),
      wrong: previous,
      right: current,
      reason: existing >= 0 ? (log.corrections[existing]?.reason ?? '') : '',
      pageHash: context.pageHash,
      recordedAt: new Date().toISOString(),
      status: 'active',
    };
    if (existing >= 0) log.corrections[existing] = correction;
    else log.corrections.push(correction);
    recorded.push(correction);
  }

  return { editedBlockIds, recorded };
}

/** Trailing whitespace and blank-line differences are not corrections. */
function normalise(source: string): string {
  return source
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Mark every correction whose page has changed as stale.
 *
 * A correction is evidence about a page as it was. Feeding a stale one to a model
 * would be worse than having no memory: a confident instruction that is no longer
 * true. Returns how many were expired.
 */
export function expireStale(log: CorrectionLog, hashByRoute: ReadonlyMap<string, string>): number {
  let expired = 0;
  for (const correction of log.corrections) {
    const current = hashByRoute.get(correction.route);
    const stale = current !== undefined && current !== correction.pageHash;
    if (stale && correction.status === 'active') {
      correction.status = 'stale';
      expired += 1;
    }
  }
  return expired;
}

/** Active corrections for a route, newest first, for the codegen prompt. */
export function correctionsForRoute(log: CorrectionLog, route: string, limit = 5): Correction[] {
  return log.corrections
    .filter((c) => c.route === route && c.status === 'active')
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .slice(0, limit);
}
