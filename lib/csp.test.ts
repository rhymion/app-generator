import { getScriptNonceFromHeaders } from 'next/dist/server/app-render/get-script-nonce-from-header';
import { describe, expect, it } from 'vitest';
import {
  CSP_NONCE_HEADER,
  CSP_REPORT_PATH,
  buildCsp,
  buildCspBaseline,
  cspFromEnv,
  cspMode,
  generateNonce,
  parseSourceList,
  setCspRequestHeaders,
  setCspResponseHeaders,
} from './csp';

describe('generateNonce', () => {
  it('returns a base64 value with 128 bits that differs per call', () => {
    const a = generateNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(generateNonce()).not.toBe(a);
  });
});

describe('parseSourceList', () => {
  it('accepts space- and comma-separated origins', () => {
    expect(parseSourceList('https://cdn.example.com, https://*.stats.example.com:8443 blob:')).toEqual([
      'https://cdn.example.com',
      'https://*.stats.example.com:8443',
      'blob:',
    ]);
  });

  it('drops entries that could add a directive or a keyword source', () => {
    expect(parseSourceList("'unsafe-inline' https://a.example;script-src")).toEqual([]);
    expect(parseSourceList("https://ok.example 'unsafe-eval' https://also-ok.example")).toEqual([
      'https://ok.example',
      'https://also-ok.example',
    ]);
  });

  it('returns nothing for an unset or empty value', () => {
    expect(parseSourceList(undefined)).toEqual([]);
    expect(parseSourceList('  ')).toEqual([]);
  });
});

describe('buildCsp', () => {
  const policy = buildCsp({ nonce: 'abc' });
  const directive = (name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `));

  it('puts the nonce on script and style sources and reports to the report route', () => {
    expect(directive('script-src')).toBe("script-src 'self' 'nonce-abc'");
    expect(directive('style-src')).toBe("style-src 'self' 'nonce-abc'");
    expect(directive('report-uri')).toBe(`report-uri ${CSP_REPORT_PATH}`);
  });

  it('does not allow inline or eval script by default', () => {
    expect(directive('script-src')).not.toMatch(/unsafe-(inline|eval)/);
  });

  it('allows eval only in development', () => {
    expect(buildCsp({ nonce: 'abc', development: true })).toContain("'unsafe-eval'");
  });

  it('adds extra script origins to script-src and storage origins to img, media and connect', () => {
    const extended = buildCsp({
      nonce: 'abc',
      extraScriptSrc: ['https://js.example.com'],
      extraStorageSrc: ['https://files.example.com'],
    });
    expect(extended).toContain("script-src 'self' 'nonce-abc' https://js.example.com");
    for (const name of ['img-src', 'media-src', 'connect-src']) {
      expect(extended.split('; ').find((d) => d.startsWith(`${name} `))).toContain('https://files.example.com');
    }
    expect(extended.split('; ').find((d) => d.startsWith('script-src '))).not.toContain('files.example.com');
  });
});

describe('cspFromEnv', () => {
  it('reads both extension variables', () => {
    const value = cspFromEnv('n', {
      CSP_EXTRA_SCRIPT_SRC: 'https://js.example.com',
      CSP_EXTRA_STORAGE_SRC: 'https://storage.googleapis.com',
      NODE_ENV: 'production',
    });
    expect(value).toContain('https://js.example.com');
    expect(value).toContain('https://storage.googleapis.com');
    expect(value).not.toContain('unsafe-eval');
  });
});

describe('setCspRequestHeaders', () => {
  it('sets the nonce and the policy under both policy header names, keeping other request headers', () => {
    const headers = new Headers({ cookie: 'a=1' });
    const policy = buildCsp({ nonce: 'abc123' });
    setCspRequestHeaders(headers, 'abc123', policy);
    expect(headers.get(CSP_NONCE_HEADER)).toBe('abc123');
    // Next.js reads `content-security-policy` first.
    expect(headers.get('content-security-policy')).toBe(policy);
    expect(headers.get('content-security-policy-report-only')).toBe(policy);
    expect(headers.get('cookie')).toBe('a=1');
  });
});

describe('cspMode', () => {
  it.each([
    ['Cloud Run', { K_SERVICE: 'app' }],
    ['ECS', { ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/x' }],
    ['Container Apps', { CONTAINER_APP_NAME: 'app' }],
    ['any other production server', {}],
  ])('enforces on %s', (_name, platform) => {
    expect(cspMode({ NODE_ENV: 'production', ...platform })).toBe('enforce');
  });

  it('only reports on Vercel and in development', () => {
    expect(cspMode({ NODE_ENV: 'production', VERCEL: '1' })).toBe('report-only');
    expect(cspMode({ NODE_ENV: 'development' })).toBe('report-only');
  });

  it('lets CSP_MODE override the platform and ignores an unknown value', () => {
    expect(cspMode({ NODE_ENV: 'production', CSP_MODE: 'report-only' })).toBe('report-only');
    expect(cspMode({ NODE_ENV: 'production', VERCEL: '1', CSP_MODE: 'enforce' })).toBe('enforce');
    expect(cspMode({ NODE_ENV: 'production', CSP_MODE: 'off' })).toBe('enforce');
    expect(cspMode({ NODE_ENV: 'production', VERCEL: '1', CSP_MODE: '' })).toBe('report-only');
  });
});

describe('setCspResponseHeaders', () => {
  const policy = buildCsp({ nonce: 'abc' });

  it('enforces the full policy, frame-ancestors included, and sends no report-only copy', () => {
    const headers = new Headers({ 'Content-Security-Policy': "frame-ancestors 'none'" });
    setCspResponseHeaders(headers, 'abc', policy, 'enforce');
    expect(headers.get('content-security-policy')).toBe(policy);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(headers.has('content-security-policy-report-only')).toBe(false);
  });

  it('report-only: reports the full policy and enforces only what cannot block scripts, styles or files', () => {
    const headers = new Headers();
    setCspResponseHeaders(headers, 'abc', policy, 'report-only');
    expect(headers.get('content-security-policy-report-only')).toBe(policy);
    const enforced = headers.get('content-security-policy')!;
    expect(enforced).toBe(buildCspBaseline('abc'));
    expect(enforced).not.toMatch(/(default|script|style|img|media|font|connect|frame)-src /);
    expect(enforced).toContain("frame-ancestors 'none'");
  });

  it.each(['enforce', 'report-only'] as const)('%s: Next.js still finds the nonce after it copies the response headers over the request', (mode) => {
    const request = new Headers();
    setCspRequestHeaders(request, 'abc', policy);
    const response = new Headers();
    setCspResponseHeaders(response, 'abc', policy, mode);
    // What next/dist/server/lib/router-utils/resolve-routes.js does with the proxy's response headers.
    const render = { ...Object.fromEntries(request), ...Object.fromEntries(response) };
    expect(getScriptNonceFromHeaders(render)).toBe('abc');
    // The header of lib/security-headers.ts alone would hide the nonce.
    expect(getScriptNonceFromHeaders({ ...render, 'content-security-policy': "frame-ancestors 'none'" })).toBeUndefined();
  });
});
