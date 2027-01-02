import { expect, test, type Page } from '@playwright/test';
import { login } from './helpers';

// Runs only against the app built by scripts/run_mobile_entity_playwright.sh, which seeds mobile_category with
// mobile_ticket records: a one-to-many child with a required foreign key and screens of its own.

async function openCategory(page: Page, name: string) {
  await login(page);
  await page.getByTestId('footer-tab-mobile_category').click();
  await expect(page.getByTestId('list-mobile_category')).toBeVisible();
  await page.getByText(name, { exact: true }).click();
  await expect(page.getByTestId('view-mobile_category')).toBeVisible();
}

const tickets = (page: Page) => page.getByTestId('view-field-mobile_tickets');

test.describe('Read-only list of independent child records', () => {
  test('the detail screen names each record by its labelField and links to its own screen', async ({ page }) => {
    await openCategory(page, 'Seeded Category');
    await expect(tickets(page).getByRole('link')).toHaveCount(2);
    await expect(page.getByTestId('view-field-mobile_tickets-link-ticket-seed-1')).toHaveText('T-1 First ticket');
    await expect(page.getByTestId('view-field-mobile_tickets-link-ticket-seed-2')).toHaveText('Ticket without code');
    await page.getByTestId('view-field-mobile_tickets-link-ticket-seed-1').click();
    await expect(page).toHaveURL(/\/entity\/mobile_ticket\/ticket-seed-1$/);
    await expect(page.getByTestId('view-field-title')).toHaveText('First ticket');
  });

  test('saving the parent does not send the child list and leaves its records', async ({ page }) => {
    await openCategory(page, 'Seeded Category');
    await page.getByTestId('view-edit').click();
    await expect(page.getByTestId('field-name')).toHaveValue('Seeded Category');
    await expect(page.getByTestId('form-edit-mobile_category')).not.toContainText('Mobile Tickets');
    const update = page.waitForRequest((req) => req.method() === 'PUT' && req.url().endsWith('/api/mobile_category/category-seed-1'));
    await page.getByTestId('form-save').click();
    expect(Object.keys((await update).postDataJSON())).toEqual(['name']);
    await expect(page.getByTestId('view-mobile_category')).toBeVisible();
    await expect(tickets(page).getByRole('link')).toHaveCount(2);
  });

  test('a new record is created without the list, which then reads as empty', async ({ page }) => {
    await login(page);
    await page.getByTestId('footer-tab-mobile_category').click();
    await page.getByTestId('list-new').click();
    await page.getByTestId('field-name').fill('Brand new category');
    await expect(page.getByTestId('form-new-mobile_category')).not.toContainText('Mobile Tickets');
    await page.getByTestId('form-save').click();
    await expect(page.getByTestId('view-field-name')).toHaveText('Brand new category');
    await expect(tickets(page)).toHaveText('-');
  });
});
