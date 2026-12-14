/**
 * Opt-in per-entity read cache for the generated list query (`x-cache`, Issue #1500).
 *
 * The generated `get<Entity>Page()` (getters_internal.ts.jinja2) wraps its `findMany` + `count`
 * in `readThroughEntityCache()` when the entity declares `x-cache`. Rules, each enforced here or
 * by where the generator puts the call (docs/knowledge/entity-read-cache.md):
 *
 * 1. Only the raw query result is cached. The call sits below every permission check:
 *    `requireApiPermission()` / `assertPermission()` run in the callers before the query on every
 *    request, and virtual columns, field masking and response shaping run after it.
 * 2. The key is the whole query: `where` (which already holds the organization ids and, for a
 *    Creator/Assignee-only or self-only reader, the user id), `orderBy`, `skip` and `take`. Two
 *    requests share an entry only when they ask the database exactly the same question.
 * 3. Writes invalidate. `entityReadCacheInvalidationExtension` (lib/prisma.ts) marks every model a
 *    write touches. An entry is tagged with every model its query reads (the entity, every
 *    relation in `include` / `select`, and every relation `where` and `orderBy` reach), and an
 *    entry whose tags were written since it was stored is never served. Writes from another
 *    process or instance are not seen: those stay stale for up to the TTL.
 * 4. Off unless an entity declares `x-cache`; the generator emits no call otherwise.
 *
 * Per process, like the permission and API-key caches (lib/authz.ts, lib/api-auth.ts), and on
 * only when NODE_ENV is 'production' (always true in a built server).
 */
import { TtlLruCache } from '@/lib/_ttl_lru';
import { cacheOnGlobal } from '@/lib/global-singleton';

/** Model name -> relation field name -> target model name, generated from schema.prisma. */
export type EntityReadCacheRelations = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface EntityReadCacheConfig {
  /** The generated entity (a view of `model` has its own cache). */
  name: string;
  /** The Prisma model the query reads. */
  model: string;
  ttlMs: number;
  maxEntries: number;
}

/**
 * After a write to a model, no entry that reads it is stored for this long. A write inside an
 * interactive transaction is seen when it runs, not when it commits, so a read in between sees
 * the old rows; the longest interactive transaction in the code base allows 60 s. Past that, a
 * stale entry is still bounded by the TTL.
 */
export const WRITE_SETTLE_MS = 60_000;

const WRITE_OPERATION = /^(create|update|upsert|delete)/;

interface Entry {
  value: unknown;
  tags: string[];
  generations: number[];
}

interface State {
  caches: Map<string, TtlLruCache<string, Entry>>;
  generations: Map<string, number>;
  lastWriteAt: Map<string, number>;
}

// On globalThis so the extension in lib/prisma.ts and every bundle of the generated getters share
// one state (same reason as the permission cache in lib/authz.ts).
const state = cacheOnGlobal(
  globalThis as unknown as Record<string, unknown>,
  '__entityReadCache',
  (): State => ({ caches: new Map(), generations: new Map(), lastWriteAt: new Map() }),
);

function enabled(): boolean {
  return process.env.NODE_ENV === 'production';
}

function generationOf(model: string): number {
  return state.generations.get(model) ?? 0;
}

/** Whether a Prisma operation name writes (create, createMany, update, upsert, deleteMany, ...). */
export function isWriteOperation(operation: string): boolean {
  return WRITE_OPERATION.test(operation);
}

/** Record a write to `model`: every entry that reads it stops being served. */
export function noteEntityWrite(model: string): void {
  state.generations.set(model, generationOf(model) + 1);
  state.lastWriteAt.set(model, Date.now());
}

/** Drop every entry (the test reset endpoint, after the database was reset from outside). */
export function clearEntityReadCaches(): void {
  for (const cache of state.caches.values()) cache.clear();
  state.lastWriteAt.clear();
}

function cacheFor(config: EntityReadCacheConfig): TtlLruCache<string, Entry> {
  let cache = state.caches.get(config.name);
  if (!cache) {
    cache = new TtlLruCache<string, Entry>(config.maxEntries, config.ttlMs);
    state.caches.set(config.name, cache);
  }
  return cache;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RELATION_FILTER_KEYS = ['some', 'every', 'none', 'is', 'isNot'] as const;

/**
 * Every model a query on `model` with `args` reads: the model, the relations it includes or
 * selects (at any depth), and the relations its `where` and `orderBy` reach. A write to any of
 * them can change the answer.
 */
export function entityReadCacheTags(
  model: string,
  args: Record<string, unknown>,
  relations: EntityReadCacheRelations,
): string[] {
  const tags = new Set<string>([model]);

  const visitWhere = (current: string, where: unknown): void => {
    if (Array.isArray(where)) {
      for (const item of where) visitWhere(current, item);
      return;
    }
    if (!isRecord(where)) return;
    for (const [key, value] of Object.entries(where)) {
      if (key === 'AND' || key === 'OR' || key === 'NOT') {
        visitWhere(current, value);
        continue;
      }
      const target = relations[current]?.[key];
      if (!target) continue;
      tags.add(target);
      if (!isRecord(value)) continue;
      const nested = RELATION_FILTER_KEYS.filter((k) => k in value);
      if (nested.length === 0) {
        visitWhere(target, value);
      } else {
        for (const k of nested) visitWhere(target, value[k]);
      }
    }
  };

  const visitOrderBy = (current: string, orderBy: unknown): void => {
    if (Array.isArray(orderBy)) {
      for (const item of orderBy) visitOrderBy(current, item);
      return;
    }
    if (!isRecord(orderBy)) return;
    for (const [key, value] of Object.entries(orderBy)) {
      const target = relations[current]?.[key];
      if (!target) continue;
      tags.add(target);
      visitOrderBy(target, value);
    }
  };

  const visitArgs = (current: string, node: unknown): void => {
    if (!isRecord(node)) return;
    visitWhere(current, node.where);
    visitOrderBy(current, node.orderBy);
    for (const shape of ['include', 'select'] as const) {
      const fields = node[shape];
      if (!isRecord(fields)) continue;
      for (const [field, value] of Object.entries(fields)) {
        if (field === '_count') {
          // `_count: { select: { relation: true } }` counts rows of the model's own relations.
          if (isRecord(value)) visitArgs(current, value);
          continue;
        }
        const target = relations[current]?.[field];
        if (!target || value === false) continue;
        tags.add(target);
        visitArgs(target, value);
      }
    }
  };

  visitArgs(model, args);
  return [...tags].sort();
}

/**
 * A stable text key for query arguments. Prisma objects that JSON would flatten into the same
 * text (Prisma.DbNull, Prisma.JsonNull and Prisma.AnyNull all serialize as `{}`) keep their class
 * name, so two different queries never share a key. `undefined` is left out, as Prisma does.
 */
export function entityReadCacheKey(value: unknown): string {
  const encode = (v: unknown): unknown => {
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'bigint') return { $bigint: v.toString() };
    if (v instanceof Date) return { $date: Number.isNaN(v.getTime()) ? 'invalid' : v.toISOString() };
    if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') };
    if (Array.isArray(v)) return v.map((item) => (item === undefined ? null : encode(item)));
    if (typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        return { $class: (v as object).constructor?.name ?? 'unknown', $value: String(v) };
      }
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        const item = (v as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = encode(item);
      }
      return out;
    }
    return { $type: typeof v, $value: String(v) };
  };
  return JSON.stringify(encode(value));
}

/**
 * A copy of a cached value, so no caller can change what the next request receives. Dates,
 * Decimals and byte arrays are copied; other class instances are treated as immutable.
 */
export function cloneCachedValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneCachedValue(item)) as unknown as T;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
  if (value instanceof Uint8Array) return value.slice() as unknown as T;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = cloneCachedValue(item);
    return out as T;
  }
  const ctor = (value as unknown as { constructor?: new (v: unknown) => unknown }).constructor;
  if (ctor && ctor.name === 'Decimal') return new ctor(value) as T;
  return value;
}

/**
 * The query result for `args`: from the cache when an entry exists, none of its models was
 * written since, and it is younger than the TTL; otherwise from `load()`, stored when no model it
 * reads was written within WRITE_SETTLE_MS before or during the load.
 */
export async function readThroughEntityCache<T>(
  config: EntityReadCacheConfig,
  relations: EntityReadCacheRelations,
  kind: string,
  args: Record<string, unknown>,
  load: () => Promise<T>,
): Promise<T> {
  if (!enabled()) return load();
  const cache = cacheFor(config);
  const key = `${kind}\u0000${entityReadCacheKey(args)}`;
  const hit = cache.get(key);
  if (hit) {
    if (hit.tags.every((tag, i) => generationOf(tag) === hit.generations[i])) {
      return cloneCachedValue(hit.value as T);
    }
    cache.delete(key);
  }
  const tags = entityReadCacheTags(config.model, args, relations);
  const generations = tags.map(generationOf);
  const startedAt = Date.now();
  const value = await load();
  const unchanged = tags.every((tag, i) => generationOf(tag) === generations[i]);
  const settled = tags.every((tag) => startedAt - (state.lastWriteAt.get(tag) ?? -Infinity) >= WRITE_SETTLE_MS);
  if (unchanged && settled) cache.set(key, { value, tags, generations });
  return cloneCachedValue(value);
}
