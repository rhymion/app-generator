import { expect, test, type Page } from '@playwright/test';
import { login } from './helpers';

// Default-schema spec. What the route answers is covered by cypress/e2e/api/mobile_home.cy.ts; the
// mocked answers here check what the screen does with each kind of entry.
const ROLE = { id: 'role-1', name: 'Warehouse clerk' };
const HOME = {
  name: 'Ada',
  sections: [
    { type: 'profile', profile: { roles: [ROLE], organizations: [] } },
    {
      type: 'recent',
      days: 14,
      entities: [
        { entity: 'role', rows: [ROLE], total: 3, hidden: 0 },
        { entity: 'no_such_entity', rows: [{ id: 'x-1' }], total: 1, hidden: 0 },
        { entity: 'organization', rows: [], total: 0, hidden: 2 },
      ],
    },
  ],
};

const tab = (page: Page, id: string) => page.getByTestId(`footer-tab-${id}`);

test.describe('Home screen', () => {
  test('the real route fills the sections for the signed-in user', async ({ page }) => {
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/mobile/home' && res.status() === 200);
    await login(page);
    await response;
    await expect(page.getByTestId('home-welcome')).toContainText('Welcome,');
    await expect(page.getByTestId('home-section-profile')).toContainText('Your roles and organizations');
    await expect(page.getByTestId('home-section-recent')).toContainText('Last 14 days');
    await expect(page.getByTestId('home-error')).toHaveCount(0);
  });

  test('records, records without a screen and unreadable records are shown, in the selected language', async ({ page }) => {
    await page.route('**/api/mobile/home', (route) => route.fulfill({ json: HOME }));
    await login(page);
    await expect(page.getByTestId('home-welcome')).toHaveText('Welcome, Ada');
    await expect(page.getByTestId('home-organization-empty')).toHaveText('You belong to no organization.');
    await expect(page.getByTestId('home-entity-role')).toContainText('Role (1 / 3)');
    await expect(page.getByTestId('home-unavailable-no_such_entity')).toHaveText('Not available in the app');
    await expect(page.getByTestId('home-hidden-organization')).toHaveText('2 more Organization records that you cannot read.');
    await page.getByTestId('header-locale').click();
    await expect(page.getByTestId('home-welcome')).toHaveText('ようこそ、Ada さん');
    await expect(page.getByTestId('home-section-recent')).toContainText('最近作成・更新したもの');
  });

  test('a record opens its detail screen, and the Home tab leads back from there', async ({ page }) => {
    // A real role of the signed-in user: the detail screen also asks the server for the record's permissions.
    await login(page);
    await expect(tab(page, 'home')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('home-section-profile').locator('[data-testid^="home-role-"]').first().click();
    await expect(page).toHaveURL(/\/entity\/role\/[^/]+$/);
    await expect(page.getByTestId('view-title')).toHaveText('Role');
    await expect(tab(page, 'administration')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'home')).not.toHaveAttribute('aria-selected', 'true');
    await tab(page, 'home').click();
    await expect(page.getByTestId('home-screen')).toBeVisible();
    await expect(tab(page, 'home')).toHaveAttribute('aria-selected', 'true');
  });

  test('the back action moves the highlight with the screen', async ({ page }) => {
    await login(page);
    await tab(page, 'search').click();
    await expect(tab(page, 'search')).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page.getByTestId('home-screen')).toBeVisible();
    await expect(tab(page, 'home')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'search')).not.toHaveAttribute('aria-selected', 'true');
  });

  test('a failed request says so and leaves the navigation usable', async ({ page }) => {
    await page.route('**/api/mobile/home', (route) => route.fulfill({ status: 500, json: { error: 'x' } }));
    await login(page);
    await expect(page.getByTestId('home-error')).toBeVisible();
    await tab(page, 'search').click();
    await expect(page.getByTestId('search-screen')).toBeVisible();
  });
});
