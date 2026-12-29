/**
 * Content Security Policy with a per-request nonce.
 *
 * proxy.ts creates a nonce for every page request and sends the policy built here. The policy is
 * enforced on a production server, and only reported on Vercel and in `next dev` (cspMode()).
 * Violations are posted to `/api/security/csp-report` in both modes.
 * See docs/knowledge/content-security-policy.md.
 */

/** Request header that carries the nonce from proxy.ts to the root layout. */
export const CSP_NONCE_HEADER = 'x-nonce';

/** Route that receives violation reports. */
export const CSP_REPORT_PATH = '/api/security/csp-report';

/** Environment variable: extra origins for `script-src` (analytics tags, payment widgets, ...). */
export const CSP_EXTRA_SCRIPT_SRC_ENV = 'CSP_EXTRA_SCRIPT_SRC';

/** Environment variable: extra origins for `img-src`, `media-src` and `connect-src` (file storage buckets, CDNs). */
export const CSP_EXTRA_STORAGE_SRC_ENV = 'CSP_EXTRA_STORAGE_SRC';

/** Environment variable: `enforce` or `report-only`, overrides the default of the platform. */
export const CSP_MODE_ENV = 'CSP_MODE';

// A source expression is a scheme or origin made of URL characters only. Anything with a quote,
// semicolon, comma or whitespace would let an environment value add a directive or end the header,
// so such entries are dropped. Keyword sources such as 'unsafe-inline' are not accepted either.
const SOURCE_EXPRESSION = /^(?:[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9.-]+(?::(?:\d{1,5}|\*))?(?:\/[A-Za-z0-9._~%/-]*)?)$/i;

/** Split a space- or comma-separated list of origins and keep the valid ones. */
export function parseSourceList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\s,]+/)
    .filter((entry) => entry.length > 0 && SOURCE_EXPRESSION.test(entry));
}

/** 128 random bits, base64 encoded (works in the Node.js and edge runtimes). */
export function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export type CspMode = 'enforce' | 'report-only';

type CspEnv = Record<string, string | undefined>;

export interface CspOptions {
  nonce: string;
  extraScriptSrc?: string[];
  extraStorageSrc?: string[];
  /** Next.js development needs eval for fast refresh and source maps. */
  development?: boolean;
}

/** Build the full policy, the same for both modes. */
export function buildCsp({ nonce, extraScriptSrc = [], extraStorageSrc = [], development = false }: CspOptions): string {
  const scriptSrc = ["'self'", `'nonce-${nonce}'`, ...extraScriptSrc];
  if (development) scriptSrc.push("'unsafe-eval'");
  const storage = extraStorageSrc;
  const directives: [string, string[]][] = [
    ['default-src', ["'self'"]],
    ['script-src', scriptSrc],
    // Emotion (MUI) inserts <style> tags that carry the nonce; the style attribute is allowed
    // separately because React renders `style={{ ... }}` as inline style attributes.
    ['style-src', ["'self'", `'nonce-${nonce}'`]],
    ['style-src-attr', ["'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:', 'blob:', ...storage]],
    ['media-src', ["'self'", 'blob:', ...storage]],
    ['font-src', ["'self'", 'data:']],
    ['connect-src', ["'self'", ...storage]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
    // Ignored in a report-only policy. Repeated from lib/security-headers.ts because the enforced policy
    // set by proxy.ts replaces the header of the same name from next.config.ts.
    ['frame-ancestors', ["'none'"]],
    ['report-uri', [CSP_REPORT_PATH]],
  ];
  return directives.map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
}

/** The full policy for one request, with origins taken from the environment. */
export function cspFromEnv(nonce: string, env: CspEnv = process.env): string {
  return buildCsp({
    nonce,
    extraScriptSrc: parseSourceList(env[CSP_EXTRA_SCRIPT_SRC_ENV]),
    extraStorageSrc: parseSourceList(env[CSP_EXTRA_STORAGE_SRC_ENV]),
    development: env.NODE_ENV === 'development',
  });
}

/**
 * Whether the browser enforces the full policy or only reports violations. Default: enforce, except
 * - on Vercel, where Next.js was seen to render its scripts without the nonce; an enforced policy would
 *   then block every page (docs/knowledge/content-security-policy.md);
 * - in `next dev`, whose tooling inserts elements without a nonce.
 * CSP_MODE overrides the default; any value other than the two modes is ignored.
 */
export function cspMode(env: CspEnv = process.env): CspMode {
  const explicit = env[CSP_MODE_ENV];
  if (explicit === 'enforce' || explicit === 'report-only') return explicit;
  return env.VERCEL || env.NODE_ENV === 'development' ? 'report-only' : 'enforce';
}

/**
 * The policy enforced while the full one is report-only: directives that cannot block a script file, an
 * inline <script>, a style or a file. There is no `default-src`, so everything else stays open.
 *
 * `script-src-attr` forbids inline event handlers (`onclick="..."`), which React never renders. It also has
 * to carry the nonce: Next.js copies the proxy's response headers over the request headers of the render,
 * prefers `Content-Security-Policy` to the report-only header, and takes the nonce from the first directive
 * whose name starts with `script-src`. An enforced header without a nonce leaves every script without one.
 */
export function buildCspBaseline(nonce: string): string {
  return [
    `script-src-attr 'nonce-${nonce}'`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join('; ');
}

/** Set the policy headers of a page response. */
export function setCspResponseHeaders(headers: Headers, nonce: string, policy: string, mode: CspMode = cspMode()): void {
  if (mode === 'enforce') {
    headers.set('Content-Security-Policy', policy);
    return;
  }
  headers.set('Content-Security-Policy', buildCspBaseline(nonce));
  headers.set('Content-Security-Policy-Report-Only', policy);
}

/**
 * Put the nonce and the policy on the headers of the request that is forwarded to the page render. The
 * root layout reads `x-nonce`; Next.js takes the nonce for its own scripts from the policy. These are
 * request headers only: the browser never sees them (setCspResponseHeaders() sets the response).
 */
export function setCspRequestHeaders(headers: Headers, nonce: string, policy: string): void {
  headers.set(CSP_NONCE_HEADER, nonce);
  headers.set('Content-Security-Policy-Report-Only', policy);
  headers.set('Content-Security-Policy', policy);
}
