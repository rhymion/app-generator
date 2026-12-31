import type { PeerCertificate } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ctor = vi.hoisted(() => vi.fn());
vi.mock('ioredis', () => ({
  default: class FakeRedis {
    constructor(url: string, options: unknown) {
      ctor(url, options);
    }
  },
}));

import { createRedisRateLimiter } from './redis';

describe('createRedisRateLimiter internal client options (Issue #1176)', () => {
  it('bounds retries, backoff and timeouts so an unreachable Redis errors within seconds', () => {
    createRedisRateLimiter({}, { url: 'redis://127.0.0.1:6379', timeoutMs: 1_500 });

    const [, options] = ctor.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(options.lazyConnect).toBe(true);
    expect(options.connectTimeout).toBe(1_500);
    expect(options.commandTimeout).toBe(1_500);
    expect(options.maxRetriesPerRequest).toBe(1);
    const backoff = options.retryStrategy as (times: number) => number;
    expect(backoff(1)).toBeLessThanOrEqual(1_000);
    expect(backoff(50)).toBeLessThanOrEqual(1_000);
  });

  it('lets ioredisOptions override the defaults', () => {
    createRedisRateLimiter({}, { url: 'redis://x', ioredisOptions: { maxRetriesPerRequest: 3 } });
    const [, options] = ctor.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(options.maxRetriesPerRequest).toBe(3);
  });
});

describe('REDIS_CA_CERT (Issue #1601)', () => {
  afterEach(() => vi.unstubAllEnvs());

  type Tls = { ca: string; checkServerIdentity: (host: string, cert: PeerCertificate) => Error | undefined };
  const tls = (url: string) => {
    createRedisRateLimiter({}, { url });
    return (ctor.mock.calls.at(-1) as [string, { tls?: Tls }])[1].tls;
  };

  it('is not used unless it is set, nor for a plain connection', () => {
    expect(tls('rediss://:p@10.0.0.3:6378')).toBeUndefined();
    vi.stubEnv('REDIS_CA_CERT', 'PEM');
    expect(tls('redis://127.0.0.1:6379')).toBeUndefined();
  });

  it('trusts only that authority, and checks the name of a host but not of an IP address', () => {
    vi.stubEnv('REDIS_CA_CERT', 'PEM');
    const options = tls('rediss://:p@10.0.0.3:6378')!;
    expect(options.ca).toBe('PEM');
    const cert = { subject: { CN: 'other.example' }, subjectaltname: 'DNS:other.example' } as unknown as PeerCertificate;
    expect(options.checkServerIdentity('10.0.0.3', cert)).toBeUndefined();
    expect(options.checkServerIdentity('redis.example', cert)).toBeInstanceOf(Error);
  });
});
