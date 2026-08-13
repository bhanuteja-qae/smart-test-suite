/**
 * Marker-aware merge, so regeneration never clobbers hand edits.
 *
 * Generated code lives between `// @generated-start <id>` and
 * `// @generated-end <id>`. Everything else in the file — helpers, extra tests,
 * comments, a tweaked assertion someone added below the block — belongs to the
 * human and is preserved verbatim.
 *
 * Rules:
 *  - a block id present in both files: the incoming version wins;
 *  - a block id only in the incoming file: appended at the end;
 *  - a block id only in the existing file: left alone (a stale generated test is
 *    a smaller problem than one silently deleted);
 *  - text outside every marker: kept exactly as it was, except that imports the
 *    incoming blocks need and the file lacks are added to the existing import
 *    header (merged into an existing import of the same module where possible).
 */

const START = /^[ \t]*\/\/[ \t]*@generated-start[ \t]+(\S+)[ \t]*$/;
const END = /^[ \t]*\/\/[ \t]*@generated-end[ \t]+(\S+)[ \t]*$/;
const IMPORT_LINE = /^[ \t]*(?:import|export)\b.*\bfrom\b.*;[ \t]*$/;
const NAMED_IMPORT = /^[ \t]*import[ \t]+(type[ \t]+)?\{([^}]*)\}[ \t]*from[ \t]*(['"])(.*?)\3[ \t]*;[ \t]*$/;

/** A run of lines that is either one generated block or the text between blocks. */
export interface Segment {
  kind: 'text' | 'block';
  /** The marker id, for `block` segments. */
  id: string | null;
  lines: string[];
}

export interface ParsedFile {
  segments: Segment[];
  /** Block id -> its lines, markers included. */
  blocks: Map<string, string[]>;
  /** Lines before the first marker. */
  header: string[];
}

/** Split a file into generated blocks and the text between them. */
export function parseGenerated(source: string): ParsedFile {
  const lines = source.split('\n');
  const segments: Segment[] = [];
  const blocks = new Map<string, string[]>();

  let text: string[] = [];
  let block: string[] | null = null;
  let blockId: string | null = null;

  for (const line of lines) {
    const startMatch = START.exec(line);
    if (block === null && startMatch !== null) {
      if (text.length > 0) segments.push({ kind: 'text', id: null, lines: text });
      text = [];
      blockId = startMatch[1] ?? '';
      block = [line];
      continue;
    }

    if (block !== null) {
      block.push(line);
      const endMatch = END.exec(line);
      if (endMatch !== null && (blockId === null || endMatch[1] === blockId)) {
        const id = blockId ?? '';
        segments.push({ kind: 'block', id, lines: block });
        if (!blocks.has(id)) blocks.set(id, block);
        block = null;
        blockId = null;
      }
      continue;
    }

    text.push(line);
  }

  // An unterminated block is treated as ordinary text: better to leave a broken
  // file untouched than to guess where the author meant it to end.
  if (block !== null) text.push(...block);
  if (text.length > 0) segments.push({ kind: 'text', id: null, lines: text });

  const firstMarker = segments.findIndex((segment) => segment.kind === 'block');
  const header =
    firstMarker <= 0
      ? (segments[0]?.kind === 'text' ? (segments[0]?.lines ?? []) : [])
      : segments.slice(0, firstMarker).flatMap((segment) => segment.lines);

  return { segments, blocks, header };
}

export function mergeGenerated(existing: string | null, incoming: string): string {
  if (existing === null) return incoming;
  if (existing.trim() === '') return incoming;

  const incomingFile = parseGenerated(incoming);
  const existingFile = parseGenerated(existing);

  // Nothing to splice into: an existing file with no markers at all is entirely
  // hand-written, so the generated file is appended rather than merged over it.
  if (existingFile.blocks.size === 0) {
    const appended = incomingFile.segments
      .filter((segment) => segment.kind === 'block')
      .flatMap((segment) => segment.lines);
    if (appended.length === 0) return existing;
    const withImports = mergeImports(existing.split('\n'), incomingFile.header);
    return [...trimTrailingBlank(withImports), '', ...appended, ''].join('\n');
  }

  const consumed = new Set<string>();
  const out: string[] = [];

  for (const segment of existingFile.segments) {
    if (segment.kind === 'text') {
      out.push(...segment.lines);
      continue;
    }
    const id = segment.id ?? '';
    const replacement = incomingFile.blocks.get(id);
    if (replacement === undefined) {
      out.push(...segment.lines);
      continue;
    }
    consumed.add(id);
    out.push(...replacement);
  }

  const added: string[] = [];
  for (const [id, lines] of incomingFile.blocks) {
    if (consumed.has(id)) continue;
    added.push('', ...lines);
  }

  const merged = mergeImports(out, incomingFile.header);
  const body = added.length === 0 ? merged : [...trimTrailingBlank(merged), ...added, ''];
  return body.join('\n');
}

/**
 * Add the incoming header's import statements to `lines` when they are missing.
 * An import of a module the file already imports is merged into that statement
 * rather than duplicated, which would be a `Duplicate identifier` error.
 */
function mergeImports(lines: string[], incomingHeader: readonly string[]): string[] {
  const out = [...lines];

  for (const raw of incomingHeader) {
    if (!IMPORT_LINE.test(raw)) continue;
    if (out.some((line) => normalise(line) === normalise(raw))) continue;

    const incomingImport = parseNamedImport(raw);
    if (incomingImport !== null) {
      const targetIndex = out.findIndex((line) => {
        const parsed = parseNamedImport(line);
        return (
          parsed !== null && parsed.module === incomingImport.module && parsed.typeOnly === incomingImport.typeOnly
        );
      });
      if (targetIndex >= 0) {
        const target = parseNamedImport(out[targetIndex] ?? '');
        if (target !== null) {
          const names = [...new Set([...target.names, ...incomingImport.names])].sort();
          out[targetIndex] =
            `import ${target.typeOnly ? 'type ' : ''}{ ${names.join(', ')} } from '${target.module}';`;
        }
        continue;
      }
    }

    // Some other import from a module the file already pulls in (default or
    // namespace form): leave the existing statement alone.
    const module = moduleOf(raw);
    if (module !== null && out.some((line) => IMPORT_LINE.test(line) && moduleOf(line) === module)) continue;

    out.splice(lastImportIndex(out) + 1, 0, raw);
  }

  return out;
}

interface NamedImport {
  typeOnly: boolean;
  names: string[];
  module: string;
}

function parseNamedImport(line: string): NamedImport | null {
  const match = NAMED_IMPORT.exec(line);
  if (match === null) return null;
  const names = (match[2] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return { typeOnly: match[1] !== undefined, names, module: match[4] ?? '' };
}

function moduleOf(line: string): string | null {
  const match = /from[ \t]*(['"])(.*?)\1/.exec(line);
  return match?.[2] ?? null;
}

function lastImportIndex(lines: readonly string[]): number {
  let index = -1;
  for (const [position, line] of lines.entries()) {
    if (IMPORT_LINE.test(line)) index = position;
  }
  return index;
}

function trimTrailingBlank(lines: readonly string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && (out[out.length - 1] ?? '').trim() === '') out.pop();
  return out;
}

function normalise(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/**
 * Replace chosen blocks in `incoming` with the versions already on disk.
 *
 * Marker-based merge protects text *outside* generated regions, but an assertion
 * a human fixed *inside* one was silently overwritten on every regeneration — so
 * the tool discarded exactly the edits that mattered most. Blocks listed here are
 * treated as human-owned and carried through untouched.
 */
export function preserveBlocks(
  incoming: string,
  existing: string,
  blockIds: ReadonlySet<string>,
): string {
  if (blockIds.size === 0) return incoming;

  const existingFile = parseGenerated(existing);
  const out: string[] = [];

  for (const segment of parseGenerated(incoming).segments) {
    if (segment.kind === 'block' && segment.id !== null && blockIds.has(segment.id)) {
      const kept = existingFile.blocks.get(segment.id);
      if (kept !== undefined) {
        out.push(...kept);
        continue;
      }
    }
    out.push(...segment.lines);
  }

  return out.join('\n');
}
