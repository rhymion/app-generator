import { describe, expect, it } from 'vitest';
import { connectErrorHint, reportStatementTimeout } from './db-connection-report';

describe('connectErrorHint', () => {
  it.each([
    'Failed to connect to upstream database. Please contact Prisma support if the problem persists.',
    'unsupported startup parameter: statement_timeout',
  ])('names STATEMENT_TIMEOUT_MS=0 for: %s', (message) => {
    expect(connectErrorHint(message, 30000)).toContain('STATEMENT_TIMEOUT_MS=0');
  });

  it('gives no hint when the parameter was not sent, or for another error', () => {
    expect(connectErrorHint('Failed to connect to upstream database.', 0)).toBeUndefined();
    expect(connectErrorHint('password authentication failed for user "u"', 30000)).toBeUndefined();
  });
});

describe('reportStatementTimeout', () => {
  it('accepts the limit the app asked for', () => {
    expect(reportStatementTimeout(30000, 30000, 'client')).toEqual({ ok: true, line: 'OK   statement_timeout: 30000 ms (source: client)' });
  });

  it('fails when the parameter was dropped', () => {
    const r = reportStatementTimeout(30000, 0, 'default');
    expect(r.ok).toBe(false);
    expect(r.line).toContain('asked for 30000 ms, the session has no limit (source: default)');
  });

  it('reports the server-side limit, and warns about a missing one, when nothing is sent', () => {
    expect(reportStatementTimeout(0, 30000, 'user')).toEqual({ ok: true, line: 'OK   statement_timeout: 30000 ms (source: user)' });
    const none = reportStatementTimeout(0, 0, 'default');
    expect(none.ok).toBe(true);
    expect(none.line).toMatch(/^WARN statement_timeout: no limit \(source: default\)/);
  });
});
