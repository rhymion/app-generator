// Next's data cache stores a value as JSON, which turns a Date into a string. The top page's
// lists format and sort date columns as dates, so a cached value keeps its dates as
// `{ "$date": "<ISO>" }` and gets them back as Date objects on the way out.

const DATE_KEY = '$date';

type Encoded = unknown;

export function encodeDates(value: unknown): Encoded {
  if (value instanceof Date) return { [DATE_KEY]: value.toISOString() };
  if (Array.isArray(value)) return value.map(encodeDates);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeDates(v);
    return out;
  }
  return value;
}

function isEncodedDate(value: object): value is { [DATE_KEY]: string } {
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === DATE_KEY && typeof (value as Record<string, unknown>)[DATE_KEY] === 'string';
}

export function decodeDates<T>(value: Encoded): T {
  if (Array.isArray(value)) return value.map((v) => decodeDates(v)) as T;
  if (value !== null && typeof value === 'object') {
    if (isEncodedDate(value)) return new Date(value[DATE_KEY]) as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeDates(v);
    return out as T;
  }
  return value as T;
}
