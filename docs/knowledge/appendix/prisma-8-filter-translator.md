# Prisma 8 filter translator (prototype)

The code the prototype in [prisma-8-migration.md](../prisma-8-migration.md) used to turn the plain filter objects of
`lib/_pagination.ts` and the generated access clauses into Prisma 8 conditions. It is a starting point for step 2 there;
nothing in the app uses it.

It targets the ORM client. List queries need the same translation for the SQL builder, which is not written yet.

It must fail closed, because organization scoping passes through it. An unknown field, an unknown operator or an
`undefined` value throws; an empty `OR` and an empty `in` match no row. Each of these was tested.

```ts
// Plain filter object (the Prisma 7 `where` shape lib/_pagination.ts builds) -> Prisma 8 condition. Fails closed.
import { all, and, not, or } from '@prisma/orm-postgres/orm-client';
import { escapeLikeTerm } from '@/lib/_trigram_match';
type Plain = Record<string, unknown>;
type Cond = ReturnType<typeof all>;
type Acc = Record<string, any>;
const NONE = () => not(all());
const isPlain = (v: unknown): v is Plain => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
const list = (v: unknown): Plain[] => (Array.isArray(v) ? v : [v]) as Plain[];
function bad(what: string): never { throw new Error(`where: ${what}`); }
function scalar(col: any, name: string, val: unknown): Cond {
  if (val === null) return col.isNull();
  if (!isPlain(val)) return col.eq(val);
  const { mode, ...ops } = val as Plain; const out: Cond[] = [];
  const ci = mode === 'insensitive'; const like = (p: string) => (ci ? col.ilike(p) : col.like(p));
  for (const [op, v] of Object.entries(ops)) {
    if (v === undefined) bad(`${name}.${op} is undefined`);
    switch (op) {
      case 'equals': out.push(v === null ? col.isNull() : ci ? like(escapeLikeTerm(String(v))) : col.eq(v)); break;
      case 'not': { const inner = isPlain(v) ? v.equals : v; if (isPlain(v) && Object.keys(v).join() !== 'equals') bad(`${name}.not`); out.push(inner === null ? col.isNotNull() : col.neq(inner)); break; }
      case 'in': case 'notIn': case 'gt': case 'gte': case 'lt': case 'lte': out.push(col[op](v)); break;
      case 'contains': out.push(like(`%${escapeLikeTerm(String(v))}%`)); break;
      case 'startsWith': out.push(like(`${escapeLikeTerm(String(v))}%`)); break;
      case 'endsWith': out.push(like(`%${escapeLikeTerm(String(v))}`)); break;
      default: bad(`operator ${name}.${op}`);
    }
  }
  return out.length ? and(...out) : bad(`${name} has no operator`);
}
export function toCondition(acc: Acc, where: Plain): Cond {
  const out: Cond[] = [];
  for (const [key, val] of Object.entries(where)) {
    if (val === undefined) bad(`${key} is undefined`);
    if (key === 'AND') { out.push(...list(val).map((w) => toCondition(acc, w))); continue; }
    if (key === 'OR') { const l = list(val); out.push(l.length ? or(...l.map((w) => toCondition(acc, w))) : NONE()); continue; }
    if (key === 'NOT') { out.push(not(and(...list(val).map((w) => toCondition(acc, w))))); continue; }
    const f = Object.prototype.hasOwnProperty.call(Object.prototype, key) ? undefined : acc[key];
    if (!f) bad(`unknown field ${key}`);
    if (typeof f.some !== 'function') { out.push(scalar(f, key, val)); continue; }
    if (val === null) { out.push(f.none()); continue; }
    if (!isPlain(val)) bad(`relation ${key}`);
    const ks = Object.keys(val); const q = ks.length === 1 && ['some', 'none', 'every', 'is', 'isNot'].includes(ks[0]) ? ks[0] : null;
    const inner = (q ? val[q] : val) as Plain;
    if (!isPlain(inner)) bad(`relation ${key}`);
    const m = q === 'none' || q === 'isNot' ? 'none' : q === 'every' ? 'every' : 'some';
    out.push(f[m]((r: Acc) => toCondition(r, inner)));
  }
  return out.length === 0 ? all() : out.length === 1 ? out[0] : and(...out);
}
export function toOrderBy(order: Plain[]): ((acc: Acc) => any)[] {
  return order.map((o) => {
    const path: string[] = []; let cur: unknown = o;
    while (isPlain(cur)) { const [k] = Object.keys(cur); path.push(k); cur = cur[k]; }
    if (cur !== 'asc' && cur !== 'desc') bad('direction');
    if (path.length > 2) bad(`orderBy ${path.join('.')}: Prisma 8 sorts one relation deep`);
    return (acc: Acc) => path.reduce<any>((a, k) => a[k] ?? bad(`orderBy ${k}`), acc)[cur as string]();
  });
}
```
