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
    // As on the Web, the edit form lists the records too; here as text, with nothing to change them.
    const list = page.getByTestId('form-list-mobile_tickets');
    await expect(list).toContainText('T-1 First ticket');
    await expect(list).toContainText('Ticket without code');
    await expect(list.getByRole('link')).toHaveCount(0);
    await expect(page.getByTestId('picker-open-mobile_tickets')).toHaveCount(0);
    const update = page.waitForRequest((req) => req.method() === 'PUT' && req.url().endsWith('/api/mobile_category/category-seed-1'));
    await page.getByTestId('form-save').click();
    const body = (await update).postDataJSON();
    expect(body.name).toBe('Seeded Category');
    expect(Object.keys(body).filter((key) => /ticket/i.test(key))).toEqual([]);
    await expect(page.getByTestId('view-mobile_category')).toBeVisible();
    await expect(tickets(page).getByRole('link')).toHaveCount(2);
  });

  test('a new record is created without the list, which then reads as empty', async ({ page }) => {
    await login(page);
    await page.getByTestId('footer-tab-mobile_category').click();
    await page.getByTestId('list-new').click();
    await page.getByTestId('field-name').fill('Brand new category');
    await expect(page.getByTestId('form-list-mobile_tickets')).toHaveCount(0);
    await page.getByTestId('form-save').click();
    await expect(page.getByTestId('view-field-name')).toHaveText('Brand new category');
    await expect(tickets(page)).toHaveText('-');
  });
});

test('a list over an optional foreign key is edited on the form: attach a free record, detach another', async ({ page }) => {
  await openCategory(page, 'Seeded Category');
  const articles = page.getByTestId('view-field-mobile_articles');
  await expect(articles).toHaveText('Attached article');
  await page.getByTestId('view-edit').click();
  await expect(page.getByTestId('picker-chip-mobile_articles-article-own')).toContainText('Attached article');
  await page.getByTestId('picker-open-mobile_articles').click();
  await expect(page.getByTestId('picker-option-article-free')).toBeVisible();
  // A record belongs to one category at most, so one that is taken is not offered.
  await expect(page.getByTestId('picker-option-article-other')).toHaveCount(0);
  await page.getByTestId('picker-option-article-free').click();
  await page.getByTestId('picker-done').click();
  await page.getByTestId('picker-remove-mobile_articles-article-own').click();
  await page.getByTestId('form-save').click();
  await expect(page.getByTestId('view-mobile_category')).toBeVisible();
  await expect(articles).toHaveText('Free article');
  // Detaching keeps the record itself.
  await page.goto(page.url().replace(/mobile_category\/.*$/, 'mobile_article/article-own'));
  await expect(page.getByTestId('view-field-title')).toHaveText('Attached article');
  await expect(page.getByTestId('view-field-mobile_category_id')).toHaveText('-');
});
