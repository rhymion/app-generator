import { describe, it, expect } from 'vitest';
import { buildAppConnection, pinSslModeVerifyFull, resolveStatementTimeoutMs } from './db-url';

describe('pinSslModeVerifyFull', () => {
  it('pins sslmode=require (Neon default) to verify-full', () => {
    const out = pinSslModeVerifyFull(
      'postgresql://user:pass@host.neon.tech/db?sslmode=require&channel_binding=require'
    );
    expect(new URL(out).searchParams.get('sslmode')).toBe('verify-full');
  });

  it('pins sslmode=prefer to verify-full', () => {
    const out = pinSslModeVerifyFull('postgresql://user:pass@host/db?sslmode=prefer');
    expect(new URL(out).searchParams.get('sslmode')).toBe('verify-full');
  });

  it('pins sslmode=verify-ca to verify-full', () => {
    const out = pinSslModeVerifyFull('postgresql://user:pass@host/db?sslmode=verify-ca');
    expect(new URL(out).searchParams.get('sslmode')).toBe('verify-full');
  });

  it('leaves sslmode=verify-full untouched', () => {
    const out = pinSslModeVerifyFull('postgresql://user:pass@host/db?sslmode=verify-full');
    expect(new URL(out).searchParams.get('sslmode')).toBe('verify-full');
  });

  it('leaves sslmode=disable untouched', () => {
    const out = pinSslModeVerifyFull('postgresql://user:pass@host/db?sslmode=disable');
    expect(new URL(out).searchParams.get('sslmode')).toBe('disable');
  });

  it('is a no-op when sslmode is absent (local/CI Postgres)', () => {
    const raw = 'postgresql://postgres:postgres@localhost:5432/my_next_test';
    expect(pinSslModeVerifyFull(raw)).toBe(new URL(raw).toString());
  });

  it('returns the input unchanged when it is not a parseable URL', () => {
    expect(pinSslModeVerifyFull('not-a-url')).toBe('not-a-url');
  });
});

describe('resolveStatementTimeoutMs', () => {
  it.each([[undefined, 30000], ['', 30000], ['abc', 30000], ['-1', 30000], ['0', 0], ['5000', 5000]])(
    '%s -> %i',
    (raw, expected) => expect(resolveStatementTimeoutMs(raw)).toBe(expected),
  );
});

describe('buildAppConnection', () => {
  const params = (raw: string, timeout?: string) =>
    new URL(buildAppConnection(raw, timeout).connectionString).searchParams;

  it('adds the default statement_timeout and pins sslmode', () => {
    const p = params('postgres://u:p@pooled.db.prisma.io:5432/postgres?sslmode=require');
    expect(p.get('statement_timeout')).toBe('30000');
    expect(p.get('sslmode')).toBe('verify-full');
  });

  it('leaves statement_timeout out when it is disabled, even if the URL carries one', () => {
    expect(params('postgres://u:p@h/db', '0').has('statement_timeout')).toBe(false);
    expect(params('postgres://u:p@h/db?statement_timeout=9', '0').has('statement_timeout')).toBe(false);
  });

  it('moves ?schema= out of the URL', () => {
    const c = buildAppConnection('postgres://u:p@h/db?schema=app', undefined);
    expect(c.schemaName).toBe('app');
    expect(c.connectionString).not.toContain('schema=');
    expect(buildAppConnection('postgres://u:p@h/db', undefined).schemaName).toBeUndefined();
  });

  it('returns an unparsable URL unchanged', () => {
    expect(buildAppConnection('not-a-url', undefined)).toEqual({ connectionString: 'not-a-url', schemaName: undefined });
  });
});
