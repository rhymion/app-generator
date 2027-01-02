import { expect, test } from '@playwright/test';
import { login } from './helpers';

// The default schema declares one top-level group ("administration", the
// settings icon) holding the administration entities, between the fixed Home tab
// and the fixed search tab that is present whenever the app generates a search route.

test.describe('Footer navigation', () => {
  test('the footer shows the Home tab, the schema-driven group tab and the fixed search tab, icon first', async ({ page }) => {
    await login(page);
    const bar = page.getByTestId('footer-bar');
    const tabs = bar.locator('[data-testid^="footer-tab-"]');
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(0)).toHaveAttribute('data-testid', 'footer-tab-home');
    await expect(tabs.nth(1)).toHaveAttribute('data-testid', 'footer-tab-administration');
    await expect(tabs.nth(2)).toHaveAttribute('data-testid', 'footer-tab-search');
    // Icon first: the tab's first child is the icon-font glyph, drawn above the small label.
    const [icon, label] = await tabs.nth(1).locator('> div').all();
    await expect(icon).toHaveCSS('font-family', /material/i);
    await expect(label).toHaveText('Administration');
    const iconBox = await icon.boundingBox();
    const labelBox = await label.boundingBox();
    expect(iconBox!.y).toBeLessThan(labelBox!.y);
    expect(Number.parseFloat(await label.evaluate((el) => getComputedStyle(el).fontSize))).toBeLessThanOrEqual(12);
  });

  test('the footer scrolls horizontally so a tab past the visible width stays reachable', async ({ page }) => {
    // Three 76px tabs do not fit in 120px; the last can only be reached by scrolling.
    await page.setViewportSize({ width: 120, height: 700 });
    await login(page);
    const scroller = page.getByTestId('footer-bar').locator('div').filter({ has: page.getByTestId('footer-tab-search') }).first();
    // Measure once layout has settled: the first paint after login can precede the footer's final width.
    await expect
      .poll(() =>
        page.getByTestId('footer-bar').evaluate((bar) => {
          const nodes = Array.from(bar.querySelectorAll('div')) as HTMLElement[];
          return nodes.some((el) => el.scrollWidth > el.clientWidth + 1);
        }),
      )
      .toBe(true);
    await scroller.getByTestId('footer-tab-search').click();
    await expect(page.getByTestId('search-screen')).toBeVisible();
  });

  test('selecting the search tab opens the search screen', async ({ page }) => {
    await login(page);
    await page.getByTestId('footer-tab-search').click();
    await expect(page.getByTestId('search-screen')).toBeVisible();
  });
});
