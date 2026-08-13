# Oracle self-test fixtures

Two pages, served locally by `scripts/verify-health-battery.mjs`.

`clean.html` is the **false-positive control**. It is a perfectly ordinary page
that must produce zero findings. It deliberately contains a `console.warn`,
because warnings are routine — deprecation notices, dev-mode chatter — and a
battery that treats them as defects is a battery whose output nobody trusts.
If the clean page ever fails, the generator has started crying wolf, and that is
a more serious regression than missing a defect.

`dirty.html` is the **detection control**. It seeds one instance of each
mechanically-detectable defect class the battery claims to cover:

| Seeded defect | Oracle it should trip |
|---|---|
| `null.someProperty` at load | uncaught JavaScript error |
| `<script src="/does-not-exist.js">` | 404 on a resource the page asked for |
| `fetch('/api/missing')` | 404 + the console error it produces |
| `<img src="missing-image.png">` | image loaded with zero intrinsic width |
| `{{user.displayName}}`, `[object Object]`, `NaN` in body text | leaked template placeholder |
| three elements sharing `id="dupe"` | duplicate DOM id |
| `<meta charset="iso-8859-1">` | document encoding is not UTF-8 |

Mixed content is not seeded here: it only exists on an `https` document, and the
fixture server is plain `http`. That the check stays quiet in this run is itself
the correct result.

Adding a defect class to `generator/health.ts` means adding a specimen here.
A check with no specimen is a check nobody has ever seen fire.
