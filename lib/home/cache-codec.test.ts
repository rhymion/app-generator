import { describe, it, expect } from 'vitest';
import { decodeDates, encodeDates } from './cache-codec';

describe('cache codec', () => {
  it('keeps dates through a JSON round trip, at any depth', () => {
    const value = {
      readable: true,
      page: { rows: [{ id: 'a', updated_at: new Date('2026-12-01T10:00:00Z'), tags: [new Date(0)] }], total: 1 },
      note: null,
      count: 2,
    };
    const back = decodeDates<typeof value>(JSON.parse(JSON.stringify(encodeDates(value))));
    expect(back).toEqual(value);
    expect(back.page.rows[0].updated_at).toBeInstanceOf(Date);
  });

  it('leaves an object that only looks similar alone', () => {
    const value = { $date: 'x', other: 1 };
    expect(decodeDates(encodeDates(value))).toEqual(value);
  });
});
