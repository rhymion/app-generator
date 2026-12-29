# Content Security Policy

Every page response carries a Content Security Policy with a nonce created for that request. On a production server (Cloud Run, ECS, Container Apps, any `next start`) the browser **enforces** it: a script, style or file the policy does not allow is blocked. On Vercel the full policy is **report-only** (see "Vercel").

## Where it is enforced

`cspMode()` (`lib/csp.ts`) decides:

| Environment | Full policy | Why |
|-------------|-------------|-----|
| Production server that is not on Vercel (GCP, AWS, Azure, the Cypress test server) | enforced | |
| Vercel (`VERCEL` is set) | report-only | Next.js was seen to render its scripts without the nonce there |
| `next dev` | report-only | The development tooling inserts elements without a nonce |

`CSP_MODE=enforce` or `CSP_MODE=report-only` overrides the table; another value is ignored. `CSP_MODE=report-only` is the way back when the enforced policy blocks something in production: set it, read the log, widen the policy, remove it. It is read at run time, so it needs a restart but no rebuild.

A report-only response also carries a small enforced policy, `buildCspBaseline()`: `script-src-attr 'nonce-...'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. It cannot block a script file, an inline `<script>`, a style or a file. `script-src-attr` forbids inline event handlers (`onclick="..."`), which React never renders, and hands the nonce to Next.js (next section).

API routes, Auth.js routes and static files do not pass through this part of the proxy; they get `Content-Security-Policy: frame-ancestors 'none'` from `lib/security-headers.ts`. On a page the proxy's header replaces that one, so both page policies repeat `frame-ancestors`.

## An enforced header must carry the nonce

Next.js copies the proxy's **response** headers over the **request** headers of the page render (`next/dist/server/lib/router-utils/resolve-routes.js`). It takes the nonce for its own scripts from `Content-Security-Policy`, and from `Content-Security-Policy-Report-Only` only when the first is absent; there it reads the first directive whose name starts with `script-src`. So an enforced `Content-Security-Policy` without a nonce (for example only `frame-ancestors 'none'`) hides the policy that `setCspRequestHeaders()` put on the request, and every script is rendered without a nonce. Keep a `script-src*` directive with the nonce in every enforced page policy. `lib/csp.test.ts` checks both modes with Next.js's own parser.

### Vercel

Checked on 2026-12-29 on a production deployment from before the baseline carried the nonce: on the public pages the `<style>` elements of Material UI had the nonce (from `x-nonce`), and no `<script>` element had one. Enforcing `script-src` would have stopped those pages from starting, not only the login page. The log named only `/en/login` because its only visitor in the 14 days checked was a headless browser (`source: pptr`, Puppeteer) that opens the site right after each deployment, probably for Vercel's deployment screenshot. The `style-src-elem` reports with `source: pptr` are styles that browser inserts itself.

The likely cause is the `frame-ancestors` header of `next.config.ts` hiding the nonce as described above; this is not confirmed on Vercel. A local `next start` with `VERCEL=1` now renders every script with the nonce. After the next deployment, check:

```bash
curl -s https://<app>.vercel.app/en/login | grep -o '<script[^>]*>' | grep -vc nonce=   # 0 = every script has the nonce
```

When it prints 0 and the log shows no violation other than `source: pptr`, the `VERCEL` condition can be removed from `cspMode()`. Until then do not set `CSP_MODE=enforce` on Vercel. The full policy, once enforced, also blocks the Vercel Toolbar (`https://vercel.live`) unless its origins are allowed.

## How it works

- `proxy.ts` calls `generateNonce()` (`lib/csp.ts`, 128 random bits) for each page request and builds the policy with `cspFromEnv()`. Before next-intl runs, `setCspRequestHeaders()` puts the nonce (`x-nonce`) and the policy on the request headers; next-intl copies them into the forwarded request. `setCspResponseHeaders()` sets the response headers according to `cspMode()`.
- `app/layout.tsx` reads `x-nonce` and passes it to `AppRouterCacheProvider` (`options.nonce`), so the `<style>` tags that Material UI (Emotion) inserts carry the nonce.
- `app/layout.tsx` also passes the nonce to `CspNonceProvider` (`components/_standard/CspNonceProvider.tsx`). Client components read it with `useCspNonce()`. Libraries that render their own inline `<style>` outside Emotion need it. MUI X DataGrid is one: it renders its CSS-variables block as a separate `<style>` element and stamps it with its `nonce` prop. Every DataGrid wrapper (`DataGridClient`, `FieldsDataGrid`, `OrderedFieldsDataGrid`, `FieldsViewGrid`) passes `nonce={useCspNonce()}`. A grid without that prop loses that `<style>` (`style-src-elem` / `inline`, Issue #1382).
- The provider keeps the first nonce it receives. The browser checks inline elements against the policy of the first document load, and a later server re-render (`router.refresh()`, a Server Action) carries a new nonce that this policy does not list.

The full policy:

| Directive | Value |
|-----------|-------|
| `default-src` | `'self'` |
| `script-src` | `'self'`, the nonce, `CSP_EXTRA_SCRIPT_SRC` (and `'unsafe-eval'` in `next dev` only) |
| `style-src` | `'self'`, the nonce |
| `style-src-attr` | `'unsafe-inline'` (React renders `style={{ ... }}` as style attributes) |
| `img-src` | `'self'`, `data:`, `blob:`, `CSP_EXTRA_STORAGE_SRC` |
| `media-src` | `'self'`, `blob:`, `CSP_EXTRA_STORAGE_SRC` |
| `connect-src` | `'self'`, `CSP_EXTRA_STORAGE_SRC` |
| `font-src` | `'self'`, `data:` |
| `object-src` | `'none'` |
| `base-uri` | `'none'` |
| `form-action` | `'self'` |
| `frame-ancestors` | `'none'` |
| `report-uri` | `/api/security/csp-report` |

## Violation reports

`POST /api/security/csp-report` accepts the `application/csp-report` and `application/reports+json` formats without a session. It is rate limited per IP (`csp:report`, 120 per minute), accepts bodies up to 16 KiB and answers 204. It logs one `[csp:violation]` warning through `lib/logger.ts` per report with only `directive`, `blocked`, `page`, `source` and `disposition`. `blocked` and `page` keep scheme, host and path. `source` is the origin (scheme, host and port) of the report's `source-file` (`sourceFile` in the Reporting API format): the code that caused the violation. It is left out when the report has no source file. Query strings, fragments, referrers, the path of the source file, line and column numbers and script samples are dropped (`lib/csp-report.ts`).

`source` tells the causes of a violation apart:

- the app's own origin: the page or one of its scripts. An inline `blocked` with the app's origin is an inline `<script>` / `<style>` in the page without the request nonce, or one that a script on the page inserted.
- another host (for example `https://vercel.live`, the Vercel Toolbar on preview deployments): a third-party script. Allow it in the policy, or turn it off.
- `chrome-extension://<id>`, `moz-extension://<id>`, `safari-web-extension://<id>`: a browser extension of the visitor. The policy cannot prevent it; leave such reports out when reading the log.

The browser does not always attribute an inline element to the code that inserted it. It can report the document URL instead, so the app's own origin does not rule out an extension. Open the page with extensions off to tell the two apart.

`disposition` is `enforce` when the browser blocked the element and `report` when it only reported it. After deploying an app with hand-written pages or external origins, look for `enforce` in the log.

Known violation: for a URL that matches no route, Next.js renders its built-in 404 page with an inline `<style>` that has no nonce. The page stays readable without it.

## Widening the policy

The enforced policy blocks every external origin that is not listed. Attachments need no entry: the app streams them from its own origin with every storage backend. An external image URL stored in a record and shown as an image does.

Set the origins in the environment (space- or comma-separated; entries that are not plain schemes or origins are dropped):

- `CSP_EXTRA_SCRIPT_SRC` — origins of external scripts (an analytics tag, a payment widget).
- `CSP_EXTRA_STORAGE_SRC` — origins that serve or receive files (for example `https://storage.googleapis.com` for a GCS bucket, or the Vercel Blob host). Added to `img-src`, `media-src` and `connect-src`.

`scripts/gcp-deploy.sh` passes both, and `CSP_MODE`, from `.env.production.local` to the Cloud Run service. On another platform set them as environment variables of the container.

A hand-written page that needs more (an iframe, a font host) edits `buildCsp()` in `lib/csp.ts`. A hand-written inline `<script>` or `<style>` must carry the request nonce: read it with `(await headers()).get(CSP_NONCE_HEADER)` in a Server Component and pass it as the `nonce` attribute (`<Script nonce={nonce}>`). In a Client Component, use `useCspNonce()` from `components/_standard/CspNonceProvider.tsx`. Any new `<DataGrid>` (or another library with a `nonce` prop) must receive it.

## Tests

`lib/csp.test.ts`, `lib/csp-report.test.ts`, `app/api/security/csp-report/route.test.ts` and `cypress/e2e/csp_report_only.cy.ts` (the enforced header on public and signed-in pages, the nonce on every inline script, the DataGrid `<style>` on a list page carrying the document nonce, the report route). `components/_standard/CspNonceProvider.test.tsx` and the DataGrid wrapper tests check that the nonce reaches the grid's `<style>`.

Two things to know when testing this in Cypress:

- Cypress strips CSP headers from the pages it visits, so a `securitypolicyviolation` listener in a Cypress spec never fires and nothing is blocked: a green UI spec does not prove that a page works under the policy. Open a new page in a real browser against `npm run test:e2e:start` and look for violations in the console. For a single element, compare its `nonce` property with the nonce Next.js stamped on its own scripts (`script[nonce]`). Read the property, not the attribute, because browsers hide the attribute value.
- MUI X DataGrid renders nothing on the server (`GridRoot` returns `null` during SSR). Its `<style>` exists only after the page loads in the browser, so a `cy.request` check of the served HTML cannot see it.
