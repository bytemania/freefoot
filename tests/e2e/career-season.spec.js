import { test, expect } from '@playwright/test';

test('Career Mode Phase 2A: Quick Match entry -> Create Career -> Season Hub -> Pre-Match -> Live Match -> Report -> Round 2 persistence', async ({ page }) => {
  /** @type {string[]} */
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  /** @param {string} name @param {any[]} args */
  const dev = (name, ...args) =>
    page.evaluate(([n, a]) => /** @type {any} */ (globalThis).__freefootDev[n](...a), /** @type {const} */ ([name, args]));

  // 1. Default route stays on Pre-Match with a prominent Career Mode button
  await page.goto('/?seed=22');
  await expect(page.locator('#pm-career-btn')).toBeVisible();
  await page.click('#pm-lang-btn'); // PT -> EN
  await expect(page.locator('#pm-career-btn')).toHaveText('Career Mode');

  // 2. Enter Career Mode -> pick Rio Azul -> Start career
  await page.click('#pm-career-btn');
  await expect(page.locator('#car-title')).toHaveText('Career Mode');
  await expect(page.locator('#car-clubs .car-club-chip')).toHaveCount(16);
  await page.click('[data-career-club="rio-azul"]');
  await page.click('#car-start-btn');

  // 3. Season Hub loads with 16-team standings table, Fixtures, and 22-man Squad
  await expect(page.locator('#sea-title')).toHaveText('Rio Azul');
  await expect(page.locator('#sea-standings-table tbody tr')).toHaveCount(16);
  await page.click('[data-sea-tab="fixtures"]');
  await expect(page.locator('#sea-panel-fixtures')).toContainText('Round 1');
  await page.click('[data-sea-tab="squad"]');
  await expect(page.locator('#sea-panel-squad tbody tr')).toHaveCount(22);

  // 4. Prepare Match -> Career Pre-Match (Reserves visible) -> Kick Off
  await page.click('#sea-cta');
  await expect(page.locator('#pm-title')).toHaveText('Matchday setup');
  await expect(page.locator('#pm-back-season')).toBeVisible();
  await page.click('[data-pm-tab="squad"]');
  await expect(page.locator('#pm-reserves [data-pm-reserve]')).toHaveCount(4);
  await page.click('#pm-kickoff');

  // 5. Live Match runs cleanly (home or away) -> fast-finish via dev hook -> Post-Match Report with Round 1 results
  await expect(page.locator('.pitch-canvas')).toBeVisible();
  await expect.poll(() => page.evaluate(() => typeof (/** @type {any} */ (globalThis).__freefootDev))).toBe('object');
  const fin = await dev('finishMatch');
  expect(fin.playbackState).toBe('FULL_TIME');

  await expect(page.locator('#rep-title')).toHaveText('Full-time report');
  await expect(page.locator('#rep-round-results')).toBeVisible();
  await expect(page.locator('#rep-round-results')).toContainText('Round 1 results');
  await expect(page.locator('#rep-next')).toHaveText('Back to Season Hub');

  // 6. Return to Season Hub -> advanced to Round 2, persisted across reload, and clean delete works
  await page.click('#rep-next');
  await expect(page.locator('#sea-subtitle')).toContainText('Round 2/30');
  await page.reload();
  await expect(page.locator('#sea-title')).toHaveText('Rio Azul');
  await expect(page.locator('#sea-subtitle')).toContainText('Round 2/30');

  await page.click('#sea-careers-btn');
  await expect(page.locator('#car-slots .car-slot-row')).toHaveCount(1);
  await page.locator('[data-career-delete]').first().click();
  await expect(page.locator('#car-slots .car-slot-row')).toHaveCount(0);

  expect(errors).toEqual([]);
});
