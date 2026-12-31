import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DataGridClient from './DataGridClient';
import { CspNonceProvider } from './CspNonceProvider';
import { TickTestUtils } from '../../cypress/support/tick';
import { renderWithIntl } from '../../vitest/i18n';

// Mock @/i18n/navigation (replaces next/navigation in this component)
vi.mock('@/i18n/navigation', () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

// Mock the removeAction
const mockRemoveAction = vi.fn();

interface TestEntity {
  id: string;
  name: string;
  description: string | null;
}

describe('DataGridClient', () => {
  const createMockData = (count: number) => {
    return Array.from({ length: count }, (_, i) => ({
      id: `${i + 1}`,
      name: `Item ${i + 1}`,
      description: `Description ${i + 1}`,
    }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Content Security Policy nonce (#1382)', () => {
    it('stamps the DataGrid inline <style> with the nonce from CspNonceProvider', async () => {
      const { container } = renderWithIntl(
        <CspNonceProvider nonce="test-nonce">
          <DataGridClient
            primaryField="name"
            src={createMockData(3)}
            basePath="/test"
            removeAction={mockRemoveAction}
            entityLabel="Test"
          />
        </CspNonceProvider>
      );
      await waitFor(() => expect(container.querySelectorAll('style').length).toBeGreaterThan(0));
      for (const style of Array.from(container.querySelectorAll('style'))) {
        expect(style.getAttribute('nonce')).toBe('test-nonce');
      }
    });

    it('renders the DataGrid inline <style> without a nonce outside CspNonceProvider', async () => {
      const { container } = renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={createMockData(3)}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );
      await waitFor(() => expect(container.querySelectorAll('style').length).toBeGreaterThan(0));
      for (const style of Array.from(container.querySelectorAll('style'))) {
        expect(style.hasAttribute('nonce')).toBe(false);
      }
    });
  });

  describe('Pagination', () => {
    it('disables both previous and next buttons when records are equal to page size', async () => {
      const mockData = createMockData(10); // Default page size is 10
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        const prevButton = screen.getByLabelText(/previous page/i);
        const nextButton = screen.getByLabelText(/next page/i);
        expect(prevButton).toBeDisabled();
        expect(nextButton).toBeDisabled();
      });
    });

    it('disables both previous and next buttons when records are less than page size', async () => {
      const mockData = createMockData(5);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        const prevButton = screen.getByLabelText(/previous page/i);
        const nextButton = screen.getByLabelText(/next page/i);
        expect(prevButton).toBeDisabled();
        expect(nextButton).toBeDisabled();
      });
    });

    it('enables next button when records exceed page size', async () => {
      const mockData = createMockData(15);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        const prevButton = screen.getByLabelText(/previous page/i);
        const nextButton = screen.getByLabelText(/next page/i);
        expect(prevButton).toBeDisabled();
        expect(nextButton).not.toBeDisabled();
      });
    });

    it('enables previous button and disables next when on last page', async () => {
      const mockData = createMockData(15);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        const nextButton = screen.getByLabelText(/next page/i);
        expect(nextButton).not.toBeDisabled();
      });

      const nextButton = screen.getByLabelText(/next page/i);
      await userEvent.click(nextButton);

      await waitFor(() => {
        const prevButton = screen.getByLabelText(/previous page/i);
        const nextButtonUpdated = screen.getByLabelText(/next page/i);
        expect(prevButton).not.toBeDisabled();
        expect(nextButtonUpdated).toBeDisabled();
      });
    });

    it('enables both buttons when on middle page', async () => {
      const mockData = createMockData(25);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      const nextButton = screen.getByLabelText(/next page/i);
      await userEvent.click(nextButton);

      await waitFor(() => {
        const prevButton = screen.getByLabelText(/previous page/i);
        const nextButtonUpdated = screen.getByLabelText(/next page/i);
        expect(prevButton).not.toBeDisabled();
        expect(nextButtonUpdated).not.toBeDisabled();
      });
    });
  });

  // app-generator#1381: in server mode the next / previous buttons fetched the
  // requested page and then snapped back to page 0, so the same rows stayed on
  // screen. With the list query panel the grid's sortModel was a new array on
  // every render, which the grid takes as a sort change and answers by
  // navigating to the first page.
  describe('Server-mode pagination (#1381)', () => {
    const TOTAL = 25;
    const PAGE_SIZE = 10;
    const all = createMockData(TOTAL);
    const makeFetchPage = () =>
      vi.fn(async (opts: { page?: number; pageSize?: number }) => {
        const page = opts.page ?? 0;
        const size = opts.pageSize ?? PAGE_SIZE;
        return { rows: all.slice(page * size, (page + 1) * size), total: TOTAL, page, pageSize: size };
      });
    const listQuery = {
      fields: [
        { key: 'name', label: 'Name', kind: 'text' as const },
        { key: 'description', label: 'Description', kind: 'text' as const },
      ],
      sortKeys: ['name', 'description'],
      filterKeys: ['name', 'description'],
      searchKeys: ['name', 'description'],
    };

    it.each([
      ['without the list query panel', undefined],
      ['with the list query panel', listQuery],
    ])('moves to the next page and back %s', async (_label, spec) => {
      const fetchPage = makeFetchPage();
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          initialRows={all.slice(0, PAGE_SIZE)}
          initialRowCount={TOTAL}
          initialPage={0}
          initialPageSize={PAGE_SIZE}
          fetchPage={fetchPage}
          basePath="/test"
          entityLabel="Test"
          listQuery={spec}
        />
      );

      expect(await screen.findByText('Item 1')).toBeInTheDocument();

      await userEvent.click(screen.getByLabelText(/next page/i));
      expect(await screen.findByText('Item 11')).toBeInTheDocument();
      // Let any deferred page reset (the grid debounces it) run before asserting it did not happen.
      await new Promise(resolve => setTimeout(resolve, 50));
      await waitFor(() => {
        expect(screen.getByText('Item 11')).toBeInTheDocument();
        expect(screen.queryByText('Item 1')).not.toBeInTheDocument();
        expect(screen.getByLabelText(/previous page/i)).not.toBeDisabled();
      });
      expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, pageSize: PAGE_SIZE }));

      await userEvent.click(screen.getByLabelText(/previous page/i));
      expect(await screen.findByText('Item 1')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.queryByText('Item 11')).not.toBeInTheDocument();
        expect(screen.getByLabelText(/previous page/i)).toBeDisabled();
      });
      expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ page: 0, pageSize: PAGE_SIZE }));
    });

    it('renders with an initial page size above the 100 rows the MIT DataGrid allows (Issue #1606)', async () => {
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          initialRows={all.slice(0, PAGE_SIZE)}
          initialRowCount={PAGE_SIZE}
          initialPage={0}
          initialPageSize={200}
          fetchPage={makeFetchPage()}
          basePath="/test"
          entityLabel="Test"
        />
      );
      expect(await screen.findByText('Item 1')).toBeInTheDocument();
    });
  });

  describe('Filtering and Sorting', () => {
    it('allows filtering by name', async () => {
      const mockData = createMockData(5);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
          displayFields={[
            { field: 'name' as keyof TestEntity, headerName: 'Name', width: 200 },
            { field: 'description' as keyof TestEntity, headerName: 'Description', width: 400 },
          ]}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('Item 1')).toBeInTheDocument();
      });

      // Open column menu for Name column (use data-field to avoid i18n dependency)
      const nameHeader = document.querySelector('[role="columnheader"][data-field="name"]');
      const menuButton = nameHeader?.querySelector('[aria-label*="Menu"]');
      
      if (menuButton) {
        await userEvent.click(menuButton);
        
        await waitFor(() => {
          const filterMenuItem = screen.queryByText(/filter/i);
          if (filterMenuItem) {
            userEvent.click(filterMenuItem);
          }
        });
      }
    });

    it('allows sorting by name', async () => {
      const mockData = [
        { id: '1', name: 'Zebra', description: 'Last' },
        { id: '2', name: 'Apple', description: 'First' },
        { id: '3', name: 'Mango', description: 'Middle' },
      ];

      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
          displayFields={[
            { field: 'name' as keyof TestEntity, headerName: 'Name', width: 200 },
            { field: 'description' as keyof TestEntity, headerName: 'Description', width: 400 },
          ]}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('Zebra')).toBeInTheDocument();
      });

      // Click the name column header via data-field to avoid i18n dependency
      const nameHeader = document.querySelector('[role="columnheader"][data-field="name"]') as HTMLElement;
      await userEvent.click(nameHeader);

      // After sorting, order should change
      await waitFor(() => {
        const rows = screen.getAllByRole('row');
        // First row is header, so data starts at index 1
        expect(rows[1]).toHaveTextContent('Apple');
      });
    });

    it('allows sorting by description', async () => {
      const mockData = [
        { id: '1', name: 'Item A', description: 'Zebra' },
        { id: '2', name: 'Item B', description: 'Apple' },
        { id: '3', name: 'Item C', description: 'Mango' },
      ];

      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
          displayFields={[
            { field: 'name' as keyof TestEntity, headerName: 'Name', width: 200 },
            { field: 'description' as keyof TestEntity, headerName: 'Description', width: 400 },
          ]}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('Zebra')).toBeInTheDocument();
      });

      // Click the description column header via data-field to avoid i18n dependency
      const descriptionHeader = document.querySelector('[role="columnheader"][data-field="description"]') as HTMLElement;
      await userEvent.click(descriptionHeader);

      await waitFor(() => {
        const rows = screen.getAllByRole('row');
        expect(rows[1]).toHaveTextContent('Apple');
      });
    });

    it('does not allow sorting on Actions column', async () => {
      const mockData = createMockData(3);

      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        // Use data-field selector to avoid dependency on the translated 'Actions' label
        const columnHeader = document.querySelector('[role="columnheader"][data-field="actions"]');

        // Actions column should not have sortable class/attribute
        expect(columnHeader).toHaveAttribute('aria-sort', 'none');
      });
    });
  });

  describe('Additional Functionality', () => {
    it('has row selection checkboxes by default and none when selectable is false (top page, Issue #1517)', async () => {
      const { container, unmount } = renderWithIntl(
        <DataGridClient primaryField="name" src={createMockData(2)} basePath="/books" entityLabel="Book" />
      );
      await waitFor(() => expect(container.querySelectorAll('input[type="checkbox"]').length).toBeGreaterThan(0));
      unmount();

      const view = renderWithIntl(
        <DataGridClient primaryField="name" src={createMockData(2)} basePath="/books" entityLabel="Book" selectable={false} />
      );
      await waitFor(() => expect(screen.getByRole('link', { name: 'Item 1' })).toBeInTheDocument());
      expect(view.container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    });

    it('renders create new button with correct label', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Book"
        />
      );

      expect(screen.getByRole('button', { name: /create new book/i })).toBeInTheDocument();
    });

    it('renders links with correct base path', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/books"
          removeAction={mockRemoveAction}
          entityLabel="Book"
        />
      );

      await waitFor(() => {
        const link = screen.getByRole('link', { name: 'Item 1' });
        expect(link).toHaveAttribute('href', '/books/view/1');
      });
    });

    it('hides the create button when allowCreate is false even though permissions.create is true (x-generate.new: false means no /new page exists)', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Book"
          permissions={{ create: true, read: true, update: true, delete: true, import: true }}
          allowCreate={false}
        />
      );

      expect(screen.queryByRole('button', { name: /create new book/i })).not.toBeInTheDocument();
    });

    it('renders no link column when primaryField is omitted (no implicit name default)', async () => {
      renderWithIntl(
        <DataGridClient
          src={createMockData(2)}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        expect(screen.getByText('Item 1')).toBeInTheDocument();
      });
      expect(screen.queryByRole('link', { name: 'Item 1' })).not.toBeInTheDocument();
    });

    it('hides the edit icon when allowEdit is false even though permissions.update is true (x-generate.edit: false means no /edit page exists)', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Book"
          permissions={{ create: true, read: true, update: true, delete: true, import: true }}
          allowEdit={false}
        />
      );

      await waitFor(() => {
        expect(screen.getByRole('link', { name: 'Item 1' })).toBeInTheDocument();
      });
      expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Edit')).not.toBeInTheDocument();
    });

    it('shows the edit icon when allowEdit defaults true and permissions.update is true', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Book"
          permissions={{ create: true, read: true, update: true, delete: true, import: true }}
        />
      );

      await waitFor(() => {
        expect(screen.getAllByLabelText('Edit').length).toBeGreaterThan(0);
      });
    });

    it('shows the Invalidate button when invalidateAction is set and permissions.delete is true', async () => {
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={createMockData(2)}
          basePath="/test"
          invalidateAction={vi.fn()}
          entityLabel="User"
          permissions={{ create: false, read: true, update: false, delete: true, import: false }}
        />
      );

      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: 'Invalidate' })).toHaveLength(2);
      });
    });

    it('hides the Invalidate button but keeps the edit icon when permissions.delete is false (#1580)', async () => {
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={createMockData(2)}
          basePath="/test"
          invalidateAction={vi.fn()}
          entityLabel="User"
          permissions={{ create: false, read: true, update: true, delete: false, import: false }}
        />
      );

      await waitFor(() => {
        expect(screen.getAllByLabelText('Edit')).toHaveLength(2);
      });
      expect(screen.queryByLabelText('Invalidate')).not.toBeInTheDocument();
    });

    it('renders no actions column when neither editing nor invalidating is permitted (#1580)', async () => {
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={createMockData(2)}
          basePath="/test"
          invalidateAction={vi.fn()}
          entityLabel="User"
          permissions={{ create: false, read: true, update: false, delete: false, import: false }}
        />
      );

      await waitFor(() => {
        expect(screen.getByRole('link', { name: 'Item 1' })).toBeInTheDocument();
      });
      expect(document.querySelector('[data-field="name"]')).not.toBeNull();
      expect(document.querySelector('[data-field="actions"]')).toBeNull();
    });

    it('renders delete selected button', async () => {
      const mockData = createMockData(2);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      expect(screen.getByRole('button', { name: /delete selected/i })).toBeInTheDocument();
    });

    it('cancels delete selected dialog', async () => {
      const mockData = createMockData(3);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );
      
      TickTestUtils.tickRows([1, 3]); // Select both rows
      await waitFor(() => {
        expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2); // 2 rows + header
      });
      const deleteButton = screen.getByRole('button', { name: /delete selected/i });
      await userEvent.click(deleteButton);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      const cancelButton = screen.getByRole('button', { name: /cancel/i });
      await userEvent.click(cancelButton);
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(4)); // Header + 3 original fields
    });

    it('disables delete selected dialog when no row is ticked', async () => {
      const mockData = createMockData(3);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );
      
      TickTestUtils.tickRows([]);
      await waitFor(() => {
        expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0);
      });
      const deleteButton = screen.getByRole('button', { name: /delete selected/i });
      expect(deleteButton).toBeDisabled();
    });

    it('displays correct number of rows', async () => {
      const mockData = createMockData(5);
      renderWithIntl(
        <DataGridClient
          primaryField="name"
          src={mockData}
          basePath="/test"
          removeAction={mockRemoveAction}
          entityLabel="Test"
        />
      );

      await waitFor(() => {
        const rows = screen.getAllByRole('row');
        // 1 header + 5 data rows
        expect(rows).toHaveLength(6);
      });
    });
  });
});
