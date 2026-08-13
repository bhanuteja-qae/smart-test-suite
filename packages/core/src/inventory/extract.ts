import type { Page } from 'playwright';
import type { FieldModel, FormModel, PageSection, SelectorCandidate } from '../types/index.js';

/** Everything the crawler pulls out of a loaded document in one `page.evaluate` round trip. */
export interface ExtractedPage {
  title: string;
  headings: Array<{ level: number; text: string }>;
  sections: PageSection[];
  landmarks: string[];
  forms: FormModel[];
  interactive: SelectorCandidate[];
  links: string[];
  techSignals: string[];
  /** Custom elements that appear to use a closed shadow root — unreachable. */
  closedShadowRoots: number;
}

/**
 * Runs {@link inPageExtract} inside the browser.
 *
 * The extractor is serialised into the page, so it must stay completely
 * self-contained — every helper lives inside the function body and no
 * module-scope binding may be referenced from it.
 */
/** Frames beyond this are almost always ads or trackers, not application UI. */
const MAX_FRAMES = 5;

export async function extractPage(page: Page): Promise<ExtractedPage> {
  const main = await page.evaluate(inPageExtract);

  // Child frames are separate documents: nothing inside one is reachable from
  // `page`, so their controls were entirely absent from the inventory and
  // therefore unreachable by codegen. Each candidate found here is re-emitted
  // scoped to the frame that owns it.
  const frames = page.frames().filter((frame) => frame !== page.mainFrame());
  for (const frame of frames.slice(0, MAX_FRAMES)) {
    const scope = await frameSelector(frame).catch(() => null);
    if (scope === null) continue;

    const sub = await frame.evaluate(inPageExtract).catch(() => null);
    if (sub === null) continue;

    for (const candidate of sub.interactive) {
      main.interactive.push({ ...candidate, frame: scope });
    }
    for (const form of sub.forms) {
      main.forms.push({
        ...form,
        id: `${scope}::${form.id}`,
        fields: form.fields.map((field) => ({
          ...field,
          selectors: field.selectors.map((selector) => ({ ...selector, frame: scope })),
        })),
        submit: form.submit === null ? null : { ...form.submit, frame: scope },
      });
    }
    main.sections.push(...sub.sections);
    main.closedShadowRoots += sub.closedShadowRoots;
  }

  return main;
}

/**
 * A `frameLocator` argument identifying this frame.
 *
 * Prefers name, then id, then the src path — anything stable enough that the
 * generated test still finds the frame on a later run. Cross-origin frames are
 * skipped: asserting on third-party content is almost always wrong, and their
 * document is not ours to model.
 */
async function frameSelector(frame: import('playwright').Frame): Promise<string | null> {
  const element = await frame.frameElement();
  const [name, id, src] = await Promise.all([
    element.getAttribute('name'),
    element.getAttribute('id'),
    element.getAttribute('src'),
  ]);
  await element.dispose();

  if (id !== null && id.length > 0) return `frameLocator('#${id}')`;
  if (name !== null && name.length > 0) return `frameLocator('iframe[name="${name}"]')`;
  if (src !== null && src.length > 0) {
    try {
      // Same-origin only; a cross-origin frame is not ours to assert on.
      if (new URL(src, frame.url()).origin !== new URL(frame.url()).origin) return null;
    } catch {
      return null;
    }
    return `frameLocator('iframe[src="${src}"]')`;
  }
  return null;
}

/* eslint-disable-next-line complexity -- single self-contained browser payload */
export function inPageExtract(): ExtractedPage {
  const MAX_INTERACTIVE = 120;
  const MAX_LINKS = 400;
  const MAX_FORMS = 25;
  const MAX_FIELDS = 80;
  const MAX_HEADINGS = 80;
  const MAX_INDEXED_ELEMENTS = 6000;

  // --------------------------------------------------------------- utilities

  function clean(value: string | null | undefined): string {
    return (value ?? '').replace(/\s+/g, ' ').trim();
  }

  function truncate(value: string, max: number): string {
    return value.length > max ? value.slice(0, max) : value;
  }

  /** Playwright expressions are emitted with single quotes. */
  function quote(value: string): string {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }

  function escapeIdent(value: string): string {
    const css = (window as unknown as { CSS?: { escape?: (v: string) => string } }).CSS;
    if (css && typeof css.escape === 'function') return css.escape(value);
    return value.replace(/([^\w-])/g, '\\$1');
  }

  function isVisible(el: Element): boolean {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el instanceof HTMLElement && el.hidden) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rects = el.getClientRects();
    if (rects.length === 0) return false;
    return true;
  }

  function tagOf(el: Element): string {
    return el.tagName.toLowerCase();
  }

  function attr(el: Element, name: string): string | null {
    const value = el.getAttribute(name);
    return value === null ? null : value;
  }

  function inputType(el: Element): string {
    return clean(attr(el, 'type') ?? 'text').toLowerCase() || 'text';
  }

  // ------------------------------------------------------------------- roles

  function isTopLevelLandmark(el: Element): boolean {
    let node: Element | null = el.parentElement;
    while (node) {
      const tag = tagOf(node);
      if (tag === 'article' || tag === 'aside' || tag === 'main' || tag === 'nav' || tag === 'section') {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  }

  /** Tags that only expose their role once they carry an accessible name. */
  function namedOnly(el: Element): string | null {
    const name =
      referencedText(el, 'aria-labelledby') || clean(attr(el, 'aria-label')) || clean(attr(el, 'title'));
    return name.length > 0 ? tagOf(el) : null;
  }

  function implicitRole(el: Element): string | null {
    const tag = tagOf(el);
    switch (tag) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : null;
      case 'button':
        return 'button';
      case 'summary':
        // No mapped role in Chromium; the wrapping <details> is the `group`.
        return null;
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'header':
        return isTopLevelLandmark(el) ? 'banner' : null;
      case 'footer':
        return isTopLevelLandmark(el) ? 'contentinfo' : null;
      case 'aside':
        return 'complementary';
      case 'form':
        // A <form> only exposes the `form` role once it has an accessible name.
        return namedOnly(el);
      case 'search':
        // <search> has no mapped role in current Chromium.
        return null;
      case 'article':
        return 'article';
      case 'dialog':
        return 'dialog';
      case 'details':
      case 'fieldset':
        return 'group';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
        return 'cell';
      case 'th':
        // `columnheader`/`rowheader`/`cell` depends on scope and table
        // structure — too ambiguous to claim, so fall back to a CSS selector.
        return null;
      case 'ul':
      case 'ol':
        return 'list';
      case 'li':
        return 'listitem';
      case 'option':
        return 'option';
      case 'progress':
        return 'progressbar';
      case 'output':
        return 'status';
      case 'img':
        return attr(el, 'alt') === '' ? 'presentation' : 'img';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'textarea':
        return 'textbox';
      case 'select': {
        const size = Number.parseInt(attr(el, 'size') ?? '0', 10);
        return el.hasAttribute('multiple') || size > 1 ? 'listbox' : 'combobox';
      }
      case 'section':
        return namedOnly(el) === null ? null : 'region';
      case 'input': {
        const type = inputType(el);
        // Verified against Chromium's mapping as Playwright's role engine sees it.
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
        if (type === 'file') return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'hidden') return null;
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      }
      default:
        return null;
    }
  }

  function roleOf(el: Element): string | null {
    const explicit = clean(attr(el, 'role'));
    if (explicit.length > 0) {
      const first = explicit.split(' ')[0];
      if (first !== undefined && first.length > 0) return first.toLowerCase();
    }
    return implicitRole(el);
  }

  function isFormControl(el: Element): boolean {
    const tag = tagOf(el);
    return tag === 'input' || tag === 'select' || tag === 'textarea';
  }

  /** Text of the `<label>` elements bound to a control, explicit or wrapping. */
  function labelTextFor(el: Element): string {
    const id = attr(el, 'id');
    if (id !== null && id.length > 0) {
      const labels = document.querySelectorAll(`label[for="${escapeIdent(id)}"]`);
      const texts: string[] = [];
      labels.forEach((label) => {
        const text = clean(label.textContent);
        if (text.length > 0) texts.push(text);
      });
      if (texts.length > 0) return truncate(texts.join(' '), 200);
    }
    const wrapping = el.closest('label');
    if (wrapping) {
      const clone = wrapping.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('input, select, textarea').forEach((node) => {
        node.remove();
      });
      const text = clean(clone.textContent);
      if (text.length > 0) return truncate(text, 200);
    }
    return '';
  }

  /** `getByLabel()` also honours aria-label / aria-labelledby. */
  function labelStringFor(el: Element): string {
    const labelledBy = referencedText(el, 'aria-labelledby');
    if (labelledBy.length > 0) return labelledBy;
    const ariaLabel = clean(attr(el, 'aria-label'));
    if (ariaLabel.length > 0) return truncate(ariaLabel, 200);
    return labelTextFor(el);
  }

  function referencedText(el: Element, attribute: string): string {
    const ids = clean(attr(el, attribute));
    if (ids.length === 0) return '';
    const texts: string[] = [];
    for (const id of ids.split(' ')) {
      if (id.length === 0) continue;
      const target = document.getElementById(id);
      if (!target) continue;
      const text = clean(target.textContent) || clean(target.getAttribute('value'));
      if (text.length > 0) texts.push(text);
    }
    return truncate(texts.join(' '), 200);
  }

  /**
   * Approximate accname computation: aria-labelledby -> aria-label -> control
   * label -> value/alt/placeholder/title -> text content.
   */
  function accessibleName(el: Element): string {
    const labelledBy = referencedText(el, 'aria-labelledby');
    if (labelledBy.length > 0) return labelledBy;

    const ariaLabel = clean(attr(el, 'aria-label'));
    if (ariaLabel.length > 0) return truncate(ariaLabel, 200);

    const tag = tagOf(el);

    if (tag === 'input') {
      const type = inputType(el);
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const value = clean(attr(el, 'value'));
        if (value.length > 0) return value;
        if (type === 'submit') return 'Submit';
        if (type === 'reset') return 'Reset';
        return '';
      }
      if (type === 'image') {
        const alt = clean(attr(el, 'alt'));
        if (alt.length > 0) return alt;
        return 'Submit';
      }
    }

    if (isFormControl(el)) {
      const label = labelTextFor(el);
      if (label.length > 0) return label;
      const placeholder = clean(attr(el, 'placeholder'));
      if (placeholder.length > 0) return placeholder;
      return clean(attr(el, 'title'));
    }

    if (tag === 'img' || tag === 'area') {
      const alt = clean(attr(el, 'alt'));
      if (alt.length > 0) return truncate(alt, 200);
      return clean(attr(el, 'title'));
    }

    const text = clean(el.textContent);
    if (text.length > 0) return truncate(text, 200);

    // Icon-only controls: fall back to a nested image's alt text or the title.
    const img = el.querySelector('img[alt], svg title, [aria-label]');
    if (img) {
      const nested = clean(attr(img, 'alt') ?? attr(img, 'aria-label') ?? img.textContent);
      if (nested.length > 0) return truncate(nested, 200);
    }
    return clean(attr(el, 'title'));
  }

  // ------------------------------------------------------- selector indexing

  interface IndexEntry {
    role: string | null;
    name: string;
    label: string;
    placeholder: string;
    testId: string;
    ownText: string;
    /** True when no descendant element also carries the same own-text. */
    smallestTextHolder: boolean;
    isControl: boolean;
  }

  /**
   * Query across shadow boundaries.
   *
   * `document.querySelectorAll` stops at the shadow root, so every element inside
   * a web component was invisible to the inventory — and codegen may only use
   * inventoried selectors, which made those components structurally unreachable.
   *
   * The emitted selector expressions need no special form: Playwright's
   * getByRole/getByLabel pierce open shadow roots by themselves, so a candidate
   * found in here is addressable from `page` exactly as written. Closed roots
   * are genuinely inaccessible and are counted, not worked around.
   */
  let closedRoots = 0;

  function shadowHosts(root: Document | ShadowRoot | Element): ShadowRoot[] {
    const roots: ShadowRoot[] = [];
    let hosts: NodeListOf<Element>;
    try {
      hosts = root.querySelectorAll('*');
    } catch {
      return roots;
    }
    for (const host of Array.from(hosts)) {
      if (host.shadowRoot !== null) {
        roots.push(host.shadowRoot);
      } else if (host.tagName.includes('-') && host.children.length === 0 && clean(host.textContent).length === 0) {
        // A custom element with no light children and no text is most likely a
        // closed shadow root: reachable by neither this walk nor a locator.
        closedRoots += 1;
      }
    }
    return roots;
  }

  function deepQueryAll(selector: string): Element[] {
    const out: Element[] = [];
    const queue: Array<Document | ShadowRoot> = [document];
    const seen = new Set<Document | ShadowRoot>();

    while (queue.length > 0) {
      const root = queue.shift();
      if (root === undefined || seen.has(root)) continue;
      seen.add(root);
      try {
        for (const el of Array.from(root.querySelectorAll(selector))) out.push(el);
      } catch {
        /* invalid selector for this root */
      }
      for (const nested of shadowHosts(root)) queue.push(nested);
    }
    return out;
  }

  const index: IndexEntry[] = [];
  const indexed = new Map<Element, IndexEntry>();

  function buildIndex(): void {
    const all = deepQueryAll('*');
    const limit = Math.min(all.length, MAX_INDEXED_ELEMENTS);
    for (let i = 0; i < limit; i += 1) {
      const el = all[i];
      if (el === undefined) continue;
      const tag = tagOf(el);
      if (tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link' || tag === 'head') continue;
      // Playwright locators ignore hidden elements, so the index must too.
      if (!isVisible(el)) continue;

      const ownText = clean(el.textContent);
      let smallest = true;
      if (ownText.length > 0) {
        for (const child of Array.from(el.children)) {
          if (clean(child.textContent) === ownText) {
            smallest = false;
            break;
          }
        }
      }
      const entry: IndexEntry = {
        role: roleOf(el),
        name: accessibleName(el),
        label: isFormControl(el) || el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')
          ? labelStringFor(el)
          : '',
        placeholder: clean(attr(el, 'placeholder')),
        testId: clean(attr(el, 'data-testid')),
        ownText,
        smallestTextHolder: smallest,
        isControl: isFormControl(el),
      };
      index.push(entry);
      indexed.set(el, entry);
    }
  }

  function entryFor(el: Element): IndexEntry {
    const existing = indexed.get(el);
    if (existing) return existing;
    const ownText = clean(el.textContent);
    return {
      role: roleOf(el),
      name: accessibleName(el),
      label: labelStringFor(el),
      placeholder: clean(attr(el, 'placeholder')),
      testId: clean(attr(el, 'data-testid')),
      ownText,
      smallestTextHolder: true,
      isControl: isFormControl(el),
    };
  }

  function contains(haystack: string, needle: string): boolean {
    return haystack.toLowerCase().includes(needle.toLowerCase());
  }

  /** `getByRole(role, { name })` — name matching is substring + case-insensitive. */
  function countRole(role: string, name: string): number {
    let count = 0;
    for (const entry of index) {
      if (entry.role !== role) continue;
      if (name.length > 0 && !contains(entry.name, name)) continue;
      count += 1;
    }
    return count;
  }

  function countLabel(label: string): number {
    let count = 0;
    for (const entry of index) {
      if (entry.label.length === 0) continue;
      if (contains(entry.label, label)) count += 1;
    }
    return count;
  }

  function countPlaceholder(placeholder: string): number {
    let count = 0;
    for (const entry of index) {
      if (entry.placeholder.length === 0) continue;
      if (contains(entry.placeholder, placeholder)) count += 1;
    }
    return count;
  }

  function countTestId(testId: string): number {
    let count = 0;
    for (const entry of index) {
      if (entry.testId === testId) count += 1;
    }
    return count;
  }

  /** `getByText()` resolves to the smallest element holding the text. */
  function countText(text: string): number {
    let count = 0;
    for (const entry of index) {
      if (!entry.smallestTextHolder || entry.ownText.length === 0) continue;
      if (contains(entry.ownText, text)) count += 1;
    }
    return count;
  }

  function countCss(selector: string): number {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  }

  /** A structurally unique CSS path, used as the last-resort selector. */
  function cssPath(el: Element): string {
    const id = attr(el, 'id');
    if (id !== null && id.length > 0) {
      const selector = `#${escapeIdent(id)}`;
      if (countCss(selector) === 1) return selector;
    }
    const parts: string[] = [];
    let node: Element | null = el;
    let guard = 0;
    while (node !== null && guard < 12) {
      guard += 1;
      const tag = tagOf(node);
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      const nodeId = attr(node, 'id');
      if (nodeId !== null && nodeId.length > 0 && countCss(`#${escapeIdent(nodeId)}`) === 1) {
        parts.unshift(`#${escapeIdent(nodeId)}`);
        break;
      }
      const parent: Element | null = node.parentElement;
      if (parent === null) {
        parts.unshift(tag);
        break;
      }
      const sameTag: Element[] = [];
      for (const child of Array.from(parent.children)) {
        if (tagOf(child) === tag) sameTag.push(child);
      }
      if (sameTag.length > 1) {
        parts.unshift(`${tag}:nth-of-type(${sameTag.indexOf(node) + 1})`);
      } else {
        parts.unshift(tag);
      }
      node = parent;
    }
    return parts.join(' > ');
  }

  /** Short, stable attribute selectors that are nicer than a positional path. */
  function stableCssCandidates(el: Element): string[] {
    const out: string[] = [];
    const tag = tagOf(el);
    const id = attr(el, 'id');
    if (id !== null && id.length > 0) out.push(`#${escapeIdent(id)}`);
    for (const name of ['data-test', 'data-test-id', 'data-cy', 'data-qa', 'name']) {
      const value = attr(el, name);
      if (value !== null && value.length > 0) out.push(`${tag}[${name}="${value.replace(/"/g, '\\"')}"]`);
    }
    return out;
  }

  /**
   * Builds the ranked selector list for one element.
   *
   * Only candidates proven to resolve to exactly one element are emitted, with
   * the exception of the positional CSS path which is always included as a
   * fallback so that every element stays addressable. `matchCount` is always
   * the real measured count.
   */
  function candidatesFor(el: Element): SelectorCandidate[] {
    const entry = entryFor(el);
    const out: SelectorCandidate[] = [];
    const seen = new Set<string>();

    // `frame` is filled in by the caller in extractPage when this extraction ran
    // inside a child frame; from the main document it is always null.
    function push(candidate: Omit<SelectorCandidate, 'frame'>): void {
      if (seen.has(candidate.expression)) return;
      seen.add(candidate.expression);
      out.push({ ...candidate, frame: null });
    }

    if (entry.role !== null && entry.name.length > 0) {
      const name = truncate(entry.name, 120);
      const matchCount = countRole(entry.role, name);
      if (matchCount === 1) {
        push({
          strategy: 'role',
          expression: `getByRole(${quote(entry.role)}, { name: ${quote(name)} })`,
          priority: 1,
          matchCount,
        });
      }
    } else if (entry.role !== null) {
      const matchCount = countRole(entry.role, '');
      if (matchCount === 1) {
        push({ strategy: 'role', expression: `getByRole(${quote(entry.role)})`, priority: 1, matchCount });
      }
    }

    if (entry.label.length > 0) {
      const label = truncate(entry.label, 120);
      const matchCount = countLabel(label);
      if (matchCount === 1) {
        push({ strategy: 'label', expression: `getByLabel(${quote(label)})`, priority: 2, matchCount });
      }
    }

    if (entry.testId.length > 0) {
      const matchCount = countTestId(entry.testId);
      if (matchCount === 1) {
        push({ strategy: 'testId', expression: `getByTestId(${quote(entry.testId)})`, priority: 3, matchCount });
      }
    }

    if (entry.placeholder.length > 0) {
      const placeholder = truncate(entry.placeholder, 120);
      const matchCount = countPlaceholder(placeholder);
      if (matchCount === 1) {
        push({
          strategy: 'placeholder',
          expression: `getByPlaceholder(${quote(placeholder)})`,
          priority: 4,
          matchCount,
        });
      }
    }

    if (entry.ownText.length > 0 && entry.ownText.length <= 80 && entry.smallestTextHolder) {
      const matchCount = countText(entry.ownText);
      if (matchCount === 1) {
        push({ strategy: 'text', expression: `getByText(${quote(entry.ownText)})`, priority: 5, matchCount });
      }
    }

    for (const selector of stableCssCandidates(el)) {
      const matchCount = countCss(selector);
      if (matchCount === 1) {
        push({ strategy: 'css', expression: `locator(${quote(selector)})`, priority: 6, matchCount });
      }
    }

    const path = cssPath(el);
    if (path.length > 0) {
      push({ strategy: 'css', expression: `locator(${quote(path)})`, priority: 6, matchCount: countCss(path) });
    }

    out.sort((a, b) => a.priority - b.priority);
    return out;
  }

  function bestCandidate(el: Element): SelectorCandidate | null {
    const candidates = candidatesFor(el);
    return candidates[0] ?? null;
  }

  // ------------------------------------------------------------------- forms

  function constraintsOf(el: Element): Record<string, string> {
    const constraints: Record<string, string> = {};
    for (const name of ['pattern', 'minlength', 'maxlength', 'min', 'max', 'step', 'accept', 'multiple']) {
      const value = attr(el, name);
      if (value !== null) constraints[name] = value;
    }
    return constraints;
  }

  function optionsOf(el: Element): Array<{ value: string; label: string }> {
    const options: Array<{ value: string; label: string }> = [];
    if (tagOf(el) === 'select') {
      el.querySelectorAll('option').forEach((option) => {
        options.push({
          value: option.getAttribute('value') ?? clean(option.textContent),
          label: clean(option.textContent) || (option.getAttribute('value') ?? ''),
        });
      });
    }
    return options;
  }

  function fieldNameOf(el: Element): string {
    const name = clean(attr(el, 'name'));
    if (name.length > 0) return name;
    const id = clean(attr(el, 'id'));
    if (id.length > 0) return id;
    const label = labelStringFor(el);
    if (label.length > 0) return label;
    const placeholder = clean(attr(el, 'placeholder'));
    if (placeholder.length > 0) return placeholder;
    return tagOf(el);
  }

  function isRequired(el: Element): boolean {
    return el.hasAttribute('required') || attr(el, 'aria-required') === 'true';
  }

  function fieldOf(el: Element): FieldModel {
    const tag = tagOf(el);
    const type = tag === 'input' ? inputType(el) : tag;
    const label = labelStringFor(el);
    const placeholder = clean(attr(el, 'placeholder'));
    return {
      name: fieldNameOf(el),
      label: label.length > 0 ? label : null,
      type,
      required: isRequired(el),
      placeholder: placeholder.length > 0 ? placeholder : null,
      constraints: constraintsOf(el),
      options: optionsOf(el),
      selectors: candidatesFor(el),
    };
  }

  function isSubmitLike(el: Element): boolean {
    const tag = tagOf(el);
    if (tag === 'button') {
      const type = clean(attr(el, 'type') ?? 'submit').toLowerCase();
      return type === 'submit' || type === '';
    }
    if (tag === 'input') {
      const type = inputType(el);
      return type === 'submit' || type === 'image';
    }
    return false;
  }

  function collectControls(root: ParentNode): Element[] {
    const controls: Element[] = [];
    root.querySelectorAll('input, select, textarea').forEach((el) => {
      controls.push(el);
    });
    return controls;
  }

  function buildFields(controls: Element[]): FieldModel[] {
    const fields: FieldModel[] = [];
    const radioGroups = new Map<string, Element[]>();

    for (const control of controls) {
      if (fields.length >= MAX_FIELDS) break;
      const tag = tagOf(control);
      if (tag === 'input') {
        const type = inputType(control);
        if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
          continue;
        }
        if (type === 'radio') {
          const name = clean(attr(control, 'name'));
          const key = name.length > 0 ? name : `radio-${radioGroups.size}`;
          const bucket = radioGroups.get(key);
          if (bucket) bucket.push(control);
          else radioGroups.set(key, [control]);
          continue;
        }
      }
      if (!isVisible(control) && !isRequired(control)) continue;
      fields.push(fieldOf(control));
    }

    radioGroups.forEach((group, name) => {
      if (fields.length >= MAX_FIELDS) return;
      const first = group[0];
      if (first === undefined) return;
      const options: Array<{ value: string; label: string }> = [];
      for (const radio of group) {
        options.push({
          value: radio.getAttribute('value') ?? '',
          label: labelStringFor(radio) || (radio.getAttribute('value') ?? ''),
        });
      }
      // A radio group is named by its fieldset legend when it has one; the
      // individual option labels live in `options`.
      const fieldset = first.closest('fieldset');
      const legend = fieldset === null ? null : fieldset.querySelector('legend');
      const groupLabel = legend === null ? labelStringFor(first) : clean(legend.textContent);
      fields.push({
        name,
        label: groupLabel.length > 0 ? groupLabel : null,
        type: 'radio',
        required: group.some((radio) => isRequired(radio)),
        placeholder: null,
        constraints: {},
        options,
        selectors: candidatesFor(first),
      });
    });

    return fields;
  }

  function findSubmit(root: ParentNode): SelectorCandidate | null {
    const buttons: Element[] = [];
    root
      .querySelectorAll('button, input[type="submit"], input[type="image"], input[type="button"], [role="button"]')
      .forEach((el) => {
        buttons.push(el);
      });
    const submit = buttons.find((el) => isSubmitLike(el) && isVisible(el)) ?? buttons.find((el) => isVisible(el));
    if (submit === undefined) return null;
    return bestCandidate(submit);
  }

  function resolveAction(form: Element): string | null {
    const action = attr(form, 'action');
    if (action === null) return null;
    try {
      return new URL(action, document.baseURI).toString();
    } catch {
      return action;
    }
  }

  function buildForms(): FormModel[] {
    const forms: FormModel[] = [];
    const claimed = new Set<Element>();
    const formElements = deepQueryAll('form').slice(0, MAX_FORMS);

    formElements.forEach((form, formIndex) => {
      const controls = collectControls(form);
      for (const control of controls) claimed.add(control);
      const method = clean(attr(form, 'method') ?? 'get').toLowerCase() || 'get';
      const id = clean(attr(form, 'id')) || clean(attr(form, 'name')) || `form-${formIndex}`;
      const name = clean(attr(form, 'name'));
      forms.push({
        id,
        name: name.length > 0 ? name : null,
        action: resolveAction(form),
        method,
        fields: buildFields(controls),
        submit: findSubmit(form),
        mutating: method !== 'get',
      });
    });

    // Controls that live outside any <form> (typical of React/Vue apps) are
    // grouped into one synthetic form so they still get modelled.
    if (forms.length < MAX_FORMS) {
      const orphans = collectControls(document).filter((el) => {
        if (claimed.has(el)) return false;
        if (tagOf(el) === 'input' && inputType(el) === 'hidden') return false;
        return isVisible(el);
      });
      if (orphans.length > 0) {
        const container = commonAncestor(orphans) ?? document.body;
        const submit = container ? findSubmit(container) : null;
        const hasPassword = orphans.some((el) => tagOf(el) === 'input' && inputType(el) === 'password');
        // No method attribute to read: assume a mutating submit when the group
        // looks like a real form, so codegen stays behind the allowWrites gate.
        const mutating = hasPassword || submit !== null;
        forms.push({
          id: 'implicit-form-0',
          name: null,
          action: null,
          method: mutating ? 'post' : 'get',
          fields: buildFields(orphans),
          submit,
          mutating,
        });
      }
    }

    return forms;
  }

  function commonAncestor(elements: Element[]): Element | null {
    const first = elements[0];
    if (first === undefined) return null;
    let ancestor: Element | null = first.parentElement;
    while (ancestor !== null) {
      const current = ancestor;
      if (elements.every((el) => current.contains(el))) return current;
      ancestor = ancestor.parentElement;
    }
    return document.body;
  }

  // ------------------------------------------------------ page-level details

  function buildHeadings(): Array<{ level: number; text: string }> {
    const headings: Array<{ level: number; text: string }> = [];
    deepQueryAll('h1, h2, h3, h4, h5, h6, [role="heading"]').forEach((el) => {
      if (headings.length >= MAX_HEADINGS) return;
      if (!isVisible(el)) return;
      const tag = tagOf(el);
      let level = Number.parseInt(tag.slice(1), 10);
      if (!Number.isFinite(level) || level < 1 || level > 6) {
        level = Number.parseInt(attr(el, 'aria-level') ?? '2', 10);
      }
      if (!Number.isFinite(level) || level < 1) level = 2;
      if (level > 6) level = 6;
      const text = truncate(clean(el.textContent), 200);
      if (text.length === 0) return;
      headings.push({ level, text });
    });
    return headings;
  }

  /**
   * A heading plus the prose that belongs to it.
   *
   * Container strategy first: if the heading sits in a `section`/`article`/
   * `fieldset`/`li`/`div` that contains no *other* heading, that container is the
   * section and its text is the prose. Otherwise fall back to walking forward
   * through siblings until the next heading of the same or higher level.
   *
   * Nested heading text is removed so the prose does not just echo the title.
   */
  function buildSections(): Array<{
    heading: string;
    level: number;
    text: string;
    controls: string[];
  }> {
    const MAX_SECTIONS = 40;
    const MAX_SECTION_CHARS = 400;
    const MAX_TOTAL_CHARS = 2000;
    const MAX_CONTROLS = 8;
    const CONTAINERS = new Set(['SECTION', 'ARTICLE', 'FIELDSET', 'LI', 'DIV', 'MAIN', 'ASIDE']);

    const out: Array<{ heading: string; level: number; text: string; controls: string[] }> = [];
    let budget = MAX_TOTAL_CHARS;

    const headingEls = deepQueryAll('h1, h2, h3, h4, h5, h6, [role="heading"]');

    for (const el of headingEls) {
      if (out.length >= MAX_SECTIONS || budget <= 0) break;
      if (!isVisible(el)) continue;

      const headingText = truncate(clean(el.textContent), 160);
      if (headingText.length === 0) continue;

      const tag = tagOf(el);
      let level = Number.parseInt(tag.slice(1), 10);
      if (!Number.isFinite(level) || level < 1 || level > 6) {
        level = Number.parseInt(attr(el, 'aria-level') ?? '2', 10);
      }
      if (!Number.isFinite(level) || level < 1) level = 2;
      if (level > 6) level = 6;

      // Nearest ancestor that owns this heading alone.
      let container: Element | null = null;
      for (let node = el.parentElement; node !== null; node = node.parentElement) {
        if (!CONTAINERS.has(node.tagName)) continue;
        if (node.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').length === 1) {
          container = node;
          break;
        }
        break;
      }

      let prose = '';
      const controls: string[] = [];

      if (container !== null) {
        const clone = container.cloneNode(true) as Element;
        clone.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').forEach((h) => h.remove());
        prose = clean(clone.textContent);
        container
          .querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"]')
          .forEach((control) => {
            if (controls.length >= MAX_CONTROLS) return;
            const name = truncate(accessibleName(control), 60);
            if (name.length > 0 && !controls.includes(name)) controls.push(name);
          });
      } else {
        // No clean container: take following siblings until the next heading.
        const parts: string[] = [];
        for (let node = el.nextElementSibling; node !== null; node = node.nextElementSibling) {
          const nextTag = tagOf(node);
          if (/^h[1-6]$/.test(nextTag) || node.getAttribute('role') === 'heading') break;
          // Stop at a sibling that owns its own heading, otherwise a page-level h1
          // absorbs every section beneath it and duplicates the whole document.
          if (node.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]') !== null) break;
          parts.push(clean(node.textContent));
          if (parts.join(' ').length > MAX_SECTION_CHARS) break;
        }
        prose = clean(parts.join(' '));
      }

      if (prose.length === 0 && controls.length === 0) continue;

      const text = truncate(prose, Math.min(MAX_SECTION_CHARS, budget));
      budget -= text.length;
      out.push({ heading: headingText, level, text, controls });
    }

    return out;
  }

  function buildLandmarks(): string[] {
    const landmarkRoles = new Set([
      'banner',
      'navigation',
      'main',
      'contentinfo',
      'complementary',
      'search',
      'form',
      'region',
    ]);
    const out: string[] = [];
    const seen = new Set<string>();
    document
      .querySelectorAll('header, nav, main, footer, aside, form, section, search, [role]')
      .forEach((el) => {
        if (out.length >= 30) return;
        if (!isVisible(el)) return;
        const role = roleOf(el);
        if (role === null || !landmarkRoles.has(role)) return;
        // Landmarks are named by aria-label(ledby)/title only — never by their
        // text content, which would drag the whole section body in.
        const name = truncate(
          referencedText(el, 'aria-labelledby') || clean(attr(el, 'aria-label')) || clean(attr(el, 'title')),
          60,
        );
        const label = name.length > 0 && name.length <= 60 ? `${role}: ${name}` : role;
        if (seen.has(label)) return;
        seen.add(label);
        out.push(label);
      });
    return out;
  }

  function buildLinks(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    deepQueryAll('a[href]').forEach((anchor) => {
      if (out.length >= MAX_LINKS) return;
      const raw = anchor.getAttribute('href') ?? '';
      if (raw.startsWith('#') || raw.startsWith('javascript:') || raw.startsWith('mailto:') || raw.startsWith('tel:')) {
        return;
      }
      let resolved: URL;
      try {
        resolved = new URL(raw, document.baseURI);
      } catch {
        return;
      }
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      const href = resolved.toString();
      if (seen.has(href)) return;
      seen.add(href);
      out.push(href);
    });
    return out;
  }

  function buildInteractive(): SelectorCandidate[] {
    const selector = [
      // Headings are not interactive, but they are the single most valuable
      // thing to assert on ("the page loaded and shows its title"). Codegen may
      // only use selectors that appear here, so omitting them made the entire
      // smoke-test category impossible to generate. h4-h6 are left out: rarely
      // worth asserting and they bloat the candidate list.
      'h1',
      'h2',
      'h3',
      '[role="heading"]',
      'a[href]',
      'button',
      'input[type="button"]',
      'input[type="submit"]',
      'input[type="reset"]',
      'input[type="image"]',
      'summary',
      'select',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
      '[role="checkbox"]',
      '[role="switch"]',
      '[role="combobox"]',
      '[role="dialog"]',
      '[role="alertdialog"]',
      'dialog[open]',
      '[contenteditable="true"]',
    ].join(', ');

    const out: SelectorCandidate[] = [];
    const seen = new Set<string>();
    deepQueryAll(selector).forEach((el) => {
      if (out.length >= MAX_INTERACTIVE) return;
      if (!isVisible(el)) return;
      const candidate = bestCandidate(el);
      if (candidate === null) return;
      if (seen.has(candidate.expression)) return;
      seen.add(candidate.expression);
      out.push(candidate);
    });
    return out;
  }

  function buildTechSignals(): string[] {
    const signals = new Set<string>();
    const win = window as unknown as Record<string, unknown>;
    const html = document.documentElement.outerHTML.slice(0, 200_000);

    if (win['__NEXT_DATA__'] !== undefined || document.getElementById('__next') !== null) signals.add('next.js');
    if (win['__NUXT__'] !== undefined || document.getElementById('__nuxt') !== null) signals.add('nuxt');
    if (win['___gatsby'] !== undefined || document.getElementById('___gatsby') !== null) signals.add('gatsby');
    if (win['__remixContext'] !== undefined) signals.add('remix');
    if (win['__sveltekit'] !== undefined || /__sveltekit/.test(html)) signals.add('sveltekit');
    if (document.querySelector('astro-island') !== null) signals.add('astro');
    if (
      win['React'] !== undefined ||
      win['__REACT_DEVTOOLS_GLOBAL_HOOK__'] !== undefined ||
      document.querySelector('[data-reactroot], [data-reactid]') !== null ||
      /_reactRootContainer|__reactContainer/.test(html)
    ) {
      signals.add('react');
    }
    if (win['Vue'] !== undefined || document.querySelector('[data-v-app], [data-server-rendered]') !== null) {
      signals.add('vue');
    }
    if (document.querySelector('[ng-version], [ng-app], app-root') !== null || win['ng'] !== undefined) {
      signals.add('angular');
    }
    if (win['jQuery'] !== undefined || win['$'] !== undefined) signals.add('jquery');
    if (win['Shopify'] !== undefined || /cdn\.shopify\.com/.test(html)) signals.add('shopify');
    if (/wp-content|wp-includes/.test(html)) signals.add('wordpress');
    if (/\/_next\//.test(html)) signals.add('next.js');
    if (win['dataLayer'] !== undefined || win['gtag'] !== undefined) signals.add('google-analytics');
    if (win['Sentry'] !== undefined) signals.add('sentry');
    if (win['Stripe'] !== undefined || /js\.stripe\.com/.test(html)) signals.add('stripe');
    if (document.querySelector('[data-testid]') !== null) signals.add('has-testids');

    const generator = document.querySelector('meta[name="generator"]');
    if (generator) {
      const content = clean(generator.getAttribute('content'));
      if (content.length > 0) signals.add(`generator:${truncate(content, 60)}`);
    }
    return Array.from(signals);
  }

  // ------------------------------------------------------------------- build

  buildIndex();

  return {
    title: clean(document.title),
    headings: buildHeadings(),
    sections: buildSections(),
    landmarks: buildLandmarks(),
    forms: buildForms(),
    interactive: buildInteractive(),
    links: buildLinks(),
    techSignals: buildTechSignals(),
    closedShadowRoots: closedRoots,
  };
}
