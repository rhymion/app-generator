import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WRITE_SETTLE_MS,
  clearEntityReadCaches,
  cloneCachedValue,
  entityReadCacheKey,
  entityReadCacheTags,
  isWriteOperation,
  noteEntityWrite,
  readThroughEntityCache,
  type EntityReadCacheConfig,
  type EntityReadCacheRelations,
} from './_entity_read_cache';

const RELATIONS: EntityReadCacheRelations = {
  item: { organization: 'organization', tags: 'tag', creator: 'user', category: 'category' },
  category: { parent: 'category', owner: 'user' },
  organization: { users: 'user' },
  tag: {},
  user: {},
};

let seq = 0;
// Each test gets its own cache name so entries never leak between tests.
function config(overrides: Partial<EntityReadCacheConfig> = {}): EntityReadCacheConfig {
  seq += 1;
  return { name: `item_${seq}`, model: 'item', ttlMs: 60_000, maxEntries: 100, ...overrides };
}

function args(orgIds: string[], extra: Record<string, unknown> = {}) {
  return { where: { AND: [{ organization_id: { in: orgIds } }] }, orderBy: [{ id: 'asc' }], skip: 0, take: 25, ...extra };
}

describe('readThroughEntityCache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Start well past any settle window left by an earlier test's write.
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    clearEntityReadCaches();
    vi.stubEnv('NODE_ENV', 'production');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('serves the second identical query from the cache', async () => {
    const cfg = config();
    const load = vi.fn(async () => [[{ id: 'a' }], 1]);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    const second = await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toEqual([[{ id: 'a' }], 1]);
  });

  it('is off outside production: every call loads', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const cfg = config();
    const load = vi.fn(async () => 1);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never shares an entry between different organizations, users or pages', async () => {
    const cfg = config();
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org2']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1'], { where: { AND: [{ organization_id: { in: ['org1'] } }, { creator_id: 'u1' }] } }), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1'], { where: { AND: [{ organization_id: { in: ['org1'] } }, { creator_id: 'u2' }] } }), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1'], { skip: 25 }), load);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('keeps entities apart even when their queries are equal', async () => {
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(config(), RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(config(), RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stops serving an entry once its own model is written', async () => {
    const cfg = config();
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    noteEntityWrite('item');
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stops serving an entry once a model it includes is written, and keeps it for unrelated writes', async () => {
    const cfg = config();
    const withInclude = args(['org1'], { include: { organization: true } });
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(cfg, RELATIONS, 'page', withInclude, load);
    noteEntityWrite('tag');
    await readThroughEntityCache(cfg, RELATIONS, 'page', withInclude, load);
    expect(load).toHaveBeenCalledTimes(1);
    noteEntityWrite('organization');
    await readThroughEntityCache(cfg, RELATIONS, 'page', withInclude, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not store a result while a model it reads was written within the settle window', async () => {
    const cfg = config();
    const load = vi.fn(async () => 'rows');
    noteEntityWrite('item');
    vi.advanceTimersByTime(WRITE_SETTLE_MS - 1);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not store a result when its model is written during the load', async () => {
    const cfg = config();
    const load = vi.fn(async () => {
      noteEntityWrite('item');
      vi.advanceTimersByTime(WRITE_SETTLE_MS);
      return 'rows';
    });
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('expires an entry after the TTL', async () => {
    const cfg = config({ ttlMs: 1_000 });
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    vi.advanceTimersByTime(1_000);
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('hands each caller its own copy', async () => {
    const cfg = config();
    const load = vi.fn(async () => ({ rows: [{ id: 'a', at: new Date(0), nested: { name: 'x' } }] }));
    const first = await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    first.rows[0].nested.name = 'changed';
    first.rows[0].at.setTime(5);
    first.rows.push({ id: 'b', at: new Date(0), nested: { name: 'y' } });
    const second = await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toEqual({ rows: [{ id: 'a', at: new Date(0), nested: { name: 'x' } }] });
  });

  it('clearEntityReadCaches drops every entry', async () => {
    const cfg = config();
    const load = vi.fn(async () => 'rows');
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    clearEntityReadCaches();
    await readThroughEntityCache(cfg, RELATIONS, 'page', args(['org1']), load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('entityReadCacheTags', () => {
  it('collects the model, included relations at any depth, relation filters and relation sorts', () => {
    const tags = entityReadCacheTags('item', {
      where: {
        AND: [
          { organization_id: { in: ['o'] } },
          { OR: [{ tags: { some: { name: 'x' } } }, { NOT: { creator: { is: { name: 'y' } } } }] },
        ],
      },
      orderBy: [{ category: { owner: { name: 'asc' } } }],
      include: { organization: { include: { users: true } } },
    }, RELATIONS);
    expect(tags).toEqual(['category', 'item', 'organization', 'tag', 'user']);
  });

  it('follows the to-one filter shorthand and _count selects, and skips relations set to false', () => {
    expect(entityReadCacheTags('item', { where: { category: { parent: { name: 'p' } } } }, RELATIONS))
      .toEqual(['category', 'item']);
    expect(entityReadCacheTags('item', { select: { id: true, _count: { select: { tags: true } }, creator: false } }, RELATIONS))
      .toEqual(['item', 'tag']);
  });
});

describe('entityReadCacheKey', () => {
  it('ignores key order and undefined values', () => {
    expect(entityReadCacheKey({ a: 1, b: { c: 2, d: undefined } })).toBe(entityReadCacheKey({ b: { c: 2 }, a: 1 }));
  });

  it('tells apart values JSON would flatten into the same text', () => {
    class DbNull {}
    class JsonNull {}
    expect(entityReadCacheKey({ v: new DbNull() })).not.toBe(entityReadCacheKey({ v: new JsonNull() }));
    expect(entityReadCacheKey({ v: new Date(0) })).not.toBe(entityReadCacheKey({ v: new Date(0).toISOString() }));
    expect(entityReadCacheKey({ v: BigInt(1) })).not.toBe(entityReadCacheKey({ v: '1' }));
  });
});

describe('cloneCachedValue', () => {
  it('copies Decimal-like instances, byte arrays and dates instead of sharing them', () => {
    class Decimal {
      value: string;
      constructor(v: unknown) { this.value = v instanceof Decimal ? v.value : String(v); }
    }
    const original = { d: new Decimal('1.5'), b: Buffer.from('ab'), t: new Date(1) };
    const copy = cloneCachedValue(original);
    expect(copy.d).not.toBe(original.d);
    expect(copy.d).toBeInstanceOf(Decimal);
    expect(copy.d.value).toBe('1.5');
    expect(copy.b).not.toBe(original.b);
    expect(copy.b.equals(original.b)).toBe(true);
    expect(copy.t).not.toBe(original.t);
    expect(copy.t.getTime()).toBe(1);
  });
});

describe('isWriteOperation', () => {
  it('matches every Prisma write and no read', () => {
    for (const op of ['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']) {
      expect(isWriteOperation(op)).toBe(true);
    }
    for (const op of ['findMany', 'findFirst', 'findUnique', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy']) {
      expect(isWriteOperation(op)).toBe(false);
    }
  });
});
