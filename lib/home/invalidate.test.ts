import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ revalidateTag: vi.fn(), debug: vi.fn() }));
vi.mock('next/cache', () => ({ revalidateTag: m.revalidateTag }));
vi.mock('@/lib/logger', () => ({ logger: { debug: m.debug } }));

import { invalidateHomeTags } from './invalidate';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('invalidateHomeTags', () => {
  it('expires every tag at once', async () => {
    await invalidateHomeTags(['home:model:ticket', 'home:approval']);
    expect(m.revalidateTag.mock.calls).toEqual([
      ['home:model:ticket', { expire: 0 }],
      ['home:approval', { expire: 0 }],
    ]);
  });

  it('ignores the error revalidateTag throws outside a request and goes on with the next tag', async () => {
    m.revalidateTag.mockImplementationOnce(() => {
      throw new Error('Invariant: static generation store missing');
    });
    await expect(invalidateHomeTags(['a', 'b'])).resolves.toBeUndefined();
    expect(m.revalidateTag).toHaveBeenCalledTimes(2);
    expect(m.debug).toHaveBeenCalledTimes(1);
  });
});
