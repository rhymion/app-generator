import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: string) => (key: string, values?: Record<string, unknown>) =>
    values ? `${ns}.${key}:${JSON.stringify(values)}` : `${ns}.${key}`,
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

import { hiddenCount } from '@/lib/home/visible';
import RecordSection from './RecordSection';
import ProfileSection from './ProfileSection';
import type { SectionEntity } from '@/lib/home/sections';

const page = (total: number) => ({ rows: Array.from({ length: total }, (_, i) => ({ id: `r${i}` })), total, page: 0, pageSize: 10 });
const permissions = { create: false, read: true, update: true, delete: false, import: false };
const lists = {
  purchase_order: ({ data }: { data: { page: { total: number } } }) => <div>list:{data.page.total}</div>,
  ticket: () => <div>list:ticket</div>,
};

describe('hiddenCount', () => {
  it('counts what the user cannot read', () => {
    expect(hiddenCount({ entity: 'a', data: { readable: false, candidateCount: 3 } })).toBe(3);
    expect(hiddenCount({ entity: 'a', data: { readable: true, page: page(2), permissions, candidateCount: 5 } })).toBe(3);
    expect(hiddenCount({ entity: 'a', data: { readable: true, page: page(2), permissions } })).toBe(0);
  });
});

describe('RecordSection', () => {
  it('shows a list per entity with records, labelled with the entity', async () => {
    const entities: SectionEntity[] = [
      { entity: 'purchase_order', data: { readable: true, page: page(2), permissions } },
      { entity: 'ticket', data: { readable: true, page: page(0), permissions } },
    ];
    render(await RecordSection({ section: 'recent', entities, lists }));
    expect(screen.getByText('EntityLabel.purchaseOrder')).toBeTruthy();
    expect(screen.getByText('list:2')).toBeTruthy();
    // An entity with nothing to show is left out.
    expect(screen.queryByText('EntityLabel.ticket')).toBeNull();
  });

  it('only counts the records the user cannot read', async () => {
    const entities: SectionEntity[] = [{ entity: 'ticket', data: { readable: false, candidateCount: 4 } }];
    render(await RecordSection({ section: 'approval_inbox', entities, lists }));
    expect(screen.queryByText('list:ticket')).toBeNull();
    expect(screen.getByText('Home.hiddenRecords:{"count":4,"entity":"EntityLabel.ticket"}')).toBeTruthy();
  });

  it('says so when there is nothing to show', async () => {
    render(await RecordSection({ section: 'assigned', entities: [], lists }));
    expect(screen.getByText('Home.empty')).toBeTruthy();
  });
});

describe('ProfileSection', () => {
  it('links each role and organization to its page', async () => {
    render(await ProfileSection({ profile: { roles: [{ id: 'r1', name: 'Approver' }], organizations: [] } }));
    expect(screen.getByText('Approver').getAttribute('href')).toBe('/role/view/r1');
    expect(screen.getByText('Home.noOrganizations')).toBeTruthy();
  });
});
