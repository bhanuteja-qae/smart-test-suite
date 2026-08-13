#!/usr/bin/env node
/**
 * End-to-end check on the `vision` stage, without spending a token.
 *
 * Stands up a stub OpenAI-compatible endpoint and points the real `LlmClient` at
 * it. The stub is the interesting part: it *inspects the request* and fails the
 * check unless the images genuinely arrived — correct content-part shape, a
 * `data:` URI, base64 that decodes, and a real PNG header. Every one of those is
 * a way this could silently do nothing: a provider that ignores an unknown part
 * type returns a perfectly well-formed review of an image it never received, and
 * nothing downstream would ever notice.
 *
 * Also checks the things the stage promises: one review per route rather than
 * per page, a missing screenshot logged rather than fatal, and `advisory` present
 * in the artifact so it survives being read out of context.
 *
 *   node scripts/verify-vision-stage.mjs
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const dist = path.join(repo, 'packages', 'core', 'dist');

const { LlmClient } = await import(path.join(dist, 'llm', 'client.js'));
const { reviewScreenshots } = await import(path.join(dist, 'vision', 'review.js'));
const { configurePrompts } = await import(path.join(dist, 'llm', 'prompts.js'));

configurePrompts({ builtinDir: path.join(repo, 'prompts'), overrideDir: null, cache: false });

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

let failed = false;
function check(ok, message) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failed = true;
}

/* ---------------------------------------------------------------- fixtures */

// A real screenshot if one has been staged, otherwise a generated one. Either
// way the bytes travelling to the provider are a genuine PNG.
const staged = '/mnt/user-data/uploads/Smart test suite/smart-test-suite/data/projects/test3-ec94fb/screenshots';
const workdir = mkdtempSync(path.join(tmpdir(), 'sts-vision-'));
const shotDir = path.join(workdir, 'projects', 'demo', 'screenshots');
mkdirSync(shotDir, { recursive: true });

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function seedScreenshot(name, preferred) {
  const source = preferred !== undefined && existsSync(path.join(staged, preferred))
    ? readFileSync(path.join(staged, preferred))
    : ONE_PIXEL_PNG;
  writeFileSync(path.join(shotDir, name), source);
  return `/data/projects/demo/screenshots/${name}`;
}

function page(route, screenshotPath, title = route) {
  return {
    url: `https://demoqa.com${route}`,
    routePattern: route,
    title,
    statusCode: 200,
    depth: 1,
    discoveredVia: 'link',
    headings: [{ level: 1, text: title }],
    sections: [],
    state: null,
    interactions: [],
    landmarks: [],
    forms: [],
    interactive: [],
    outboundLinks: [],
    consoleErrors: [],
    failedRequests: [],
    webVitals: { lcpMs: 900, clsScore: 0.21, ttfbMs: 120 },
    screenshotPath,
  };
}

const inventory = {
  projectId: 'demo',
  seedUrl: 'https://demoqa.com/',
  crawledAt: new Date(0).toISOString(),
  endpoints: [],
  techSignals: [],
  robotsTxtFound: false,
  sitemapUrls: [],
  openApiSpecUrl: null,
  transitions: [],
  authFlows: [],
  stats: { pagesVisited: 5, pagesSkipped: 0, durationMs: 1 },
  pages: [
    page('/webtables', seedScreenshot('webtables.png', '0010-webtables.png'), 'Web Tables'),
    page('/text-box', seedScreenshot('text-box.png', '0007-text-box.png'), 'Text Box'),
    // Two pages sharing a route: only the first should be reviewed, because nine
    // near-identical book pages would spend nine images to learn one thing.
    page('/books', seedScreenshot('books-a.png'), 'Book Store'),
    page('/books', seedScreenshot('books-b.png'), 'Book Store'),
    // A recorded screenshot that is not on disk must be survivable.
    page('/missing', '/data/projects/demo/screenshots/never-written.png', 'Missing'),
  ],
};

/* -------------------------------------------------------------- stub server */

const seen = { requests: 0, images: [], routesMentioned: new Set(), textParts: 0 };

const server = await new Promise((resolve) => {
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'stub-vision' }] }));
        return;
      }

      seen.requests += 1;
      const payload = JSON.parse(body);
      const parts = payload.messages?.[0]?.content ?? [];

      // The check that matters: did the images actually travel?
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part.type === 'text') {
            seen.textParts += 1;
            for (const match of part.text.matchAll(/screenshotPath: (\S+)/g)) seen.routesMentioned.add(match[1]);
          }
          if (part.type === 'image_url') {
            const url = part.image_url?.url ?? '';
            const base64 = url.startsWith('data:image/png;base64,') ? url.slice('data:image/png;base64,'.length) : null;
            const bytes = base64 === null ? null : Buffer.from(base64, 'base64');
            seen.images.push({
              hasDataUri: base64 !== null,
              isPng: bytes !== null && bytes.subarray(0, 4).equals(PNG_MAGIC),
              bytes: bytes?.byteLength ?? 0,
            });
          }
        }
      }

      // Answer with a report shaped like the schema, naming the routes the
      // request actually carried, so route filtering downstream is exercised.
      const routes = [...seen.routesMentioned]
        .map((p) => path.basename(p, '.png'))
        .map((name) => (name === 'webtables' ? '/webtables' : name === 'text-box' ? '/text-box' : '/books'));
      const pages = [...new Set(routes)].map((route) => ({
        routePattern: route,
        screenshotPath: `/data/projects/demo/screenshots${route}.png`,
        impression: `Stub review of ${route}.`,
        observations: [
          {
            summary: 'bottom banner covers sidebar navigation',
            where: 'left sidebar, lower half',
            evidence: 'measured',
            basis: 'occludedByAd: a "Links" is covered by iframe#google_ads_iframe_2',
            impact: 'blocks-use',
            guideline: 'An advertisement must never sit on top of links',
          },
          {
            summary: 'sidebar labels are cut off by their containers',
            where: 'left sidebar',
            evidence: 'observed',
            basis: 'the word "Elements" runs past the grey box and over the chevron',
            impact: 'degrades-use',
            guideline: null,
          },
        ],
        adPlacement: { verdict: 'covers-content', reasoning: 'Stub reasoning.' },
      }));
      // A route that was never in this batch: the stage must drop it.
      pages.push({
        routePattern: '/hallucinated',
        screenshotPath: 'nope.png',
        impression: 'A page the model invented.',
        observations: [],
        adPlacement: null,
      });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  projectId: 'demo',
                  generatedAt: new Date(0).toISOString(),
                  model: 'stub-vision',
                  viewport: { width: 1280, height: 720 },
                  pages,
                  siteWidePatterns: ['Sidebar labels are clipped on every page.'],
                }),
              },
            },
          ],
        }),
      );
    });
  });
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

/* -------------------------------------------------------------------- run */

const logs = [];
try {
  const client = new LlmClient({
    baseUrl,
    apiKey: 'stub',
    model: 'stub-vision',
    contextBudget: 600_000,
    maxOutputTokens: 32_000,
    temperature: 0.2,
    maxRetries: 0,
  });

  const report = await reviewScreenshots(
    inventory,
    client,
    { dataDir: workdir, pagesPerBatch: 2, viewport: { width: 1280, height: 720 } },
    (level, message) => logs.push(`${level}: ${message}`),
  );

  check(seen.requests > 0, `the stage called the provider (${seen.requests} request(s))`);
  check(seen.images.length > 0, `images were attached (${seen.images.length} part(s))`);
  check(
    seen.images.every((i) => i.hasDataUri),
    'every image part is a data: URI — no provider can fetch a local path',
  );
  check(
    seen.images.every((i) => i.isPng),
    'every attached payload decodes to a real PNG, not an empty or corrupted buffer',
  );
  check(
    seen.images.some((i) => i.bytes > 50_000),
    `a full-size screenshot survived the round trip (largest ${Math.max(...seen.images.map((i) => i.bytes))} bytes)`,
  );
  check(
    seen.textParts >= seen.images.length,
    'each image is preceded by a caption naming its route, so a batch cannot be misattributed',
  );

  const routes = report.pages.map((p) => p.routePattern);
  check(!routes.includes('/hallucinated'), 'a review for a page not in the batch was dropped');
  check(new Set(routes).size === routes.length, 'no route was reviewed twice');
  check(!routes.includes('/missing'), 'a page whose screenshot is absent from disk was skipped, not fatal');
  check(
    logs.some((l) => l.startsWith('warn') && l.includes('cannot read')),
    'the missing screenshot was reported in the log rather than swallowed',
  );
  check(
    report.advisory.startsWith('Advisory only.'),
    'the artifact carries its own advisory notice, so it survives being read out of context',
  );
  check(report.siteWidePatterns.length > 0, 'site-wide patterns are collected across batches');
  check(
    logs.some((l) => l.includes('measured') && l.includes('judgement')),
    'the log breaks findings down by evidence tier',
  );
} finally {
  server.close();
  rmSync(workdir, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
