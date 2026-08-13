import type { BrowserContext, Page } from 'playwright';
import type { PageState } from '../types/index.js';

/**
 * Capture the state a selector cannot see: storage, cookies, and the structured
 * accessibility tree.
 *
 * Never throws — this is supplementary detail, and a page that forbids storage
 * access (or a browser that declines an ARIA snapshot) must not fail a crawl
 * that otherwise succeeded.
 */

/** Storage values are never recorded; only the shape, so nothing sensitive persists. */
const READ_STORAGE = `(() => {
  function shapeOf(raw) {
    if (raw === null) return { type: 'null', length: 0 };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { type: 'string', length: raw.length }; }
    if (Array.isArray(parsed)) return { type: 'array', length: parsed.length };
    if (parsed !== null && typeof parsed === 'object') return { type: 'object', length: Object.keys(parsed).length };
    return { type: typeof parsed, length: raw.length };
  }
  function read(store) {
    const out = [];
    try {
      for (let i = 0; i < store.length && i < 50; i += 1) {
        const key = store.key(i);
        if (key === null) continue;
        const shape = shapeOf(store.getItem(key));
        out.push({ key: key.slice(0, 120), type: shape.type, length: shape.length });
      }
    } catch { /* storage blocked by policy */ }
    return out;
  }
  return { local: read(window.localStorage), session: read(window.sessionStorage) };
})()`;

/** Whole-page ARIA trees get large; this keeps one page's snapshot bounded. */
const MAX_ARIA_CHARS = 6_000;

export async function capturePageState(page: Page, context: BrowserContext): Promise<PageState> {
  const state: PageState = {
    localStorageKeys: [],
    sessionStorageKeys: [],
    cookies: [],
    ariaSnapshot: null,
  };

  try {
    const storage = (await page.evaluate(READ_STORAGE)) as {
      local: PageState['localStorageKeys'];
      session: PageState['sessionStorageKeys'];
    };
    state.localStorageKeys = storage.local;
    state.sessionStorageKeys = storage.session;
  } catch {
    /* storage unavailable on this origin */
  }

  try {
    const url = page.url();
    const cookies = await context.cookies(url);
    state.cookies = cookies.slice(0, 30).map((cookie) => ({
      name: cookie.name,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: String(cookie.sameSite ?? 'None'),
    }));
  } catch {
    /* cookie access failed */
  }

  try {
    // Playwright's own accessibility tree: roles, accessible names and states, in
    // the same vocabulary getByRole uses. This is the surface for asserting
    // aria-pressed/checked/expanded rather than pixels.
    const snapshot = await page.locator('body').ariaSnapshot();
    state.ariaSnapshot = snapshot.length > MAX_ARIA_CHARS ? `${snapshot.slice(0, MAX_ARIA_CHARS)}\n# …truncated` : snapshot;
  } catch {
    /* ariaSnapshot unsupported or the page detached */
  }

  return state;
}
