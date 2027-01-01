import { test, expect } from '../helpers/t04-fixtures';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';

test('appearance is explicit, local and safe across login, reload and print @once', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  await page.addInitScript(() => sessionStorage.setItem('diwan_launch_seen', '1'));
  await page.goto('/login');
  const mode = page.getByTestId('appearance-toggle');
  await expect(mode).toHaveAccessibleName('التبديل إلى الوضع الداكن');
  const card = page.getByTestId('diwan-auth-card');
  await expect(card).toHaveCSS('background-color', 'rgb(255, 253, 247)');
  await page.locator('#email').fill('appearance@example.invalid');
  await page.evaluate(() => {
    document.addEventListener('animationstart', (e) => {
      if (e.animationName === 'diwan-reveal') document.body.dataset.revealed = 'yes';
    });
  });
  await mode.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-revealed', 'yes');
  await expect(page.locator('html')).not.toHaveAttribute('data-changing-appearance', '');
  await expect(card).toHaveCSS('background-color', 'rgb(22, 33, 35)');
  await expect(page.locator('#email')).toHaveValue('appearance@example.invalid');
  await expect(mode).toBeFocused();
  expect(await page.evaluate(() => Object.entries(localStorage))).toEqual([['diwan_theme', 'dark']]);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.reload();
  await expect(mode).toHaveAccessibleName('التبديل إلى الوضع الفاتح');
  await expect(page.locator('#email')).toHaveCSS('background-color', 'rgb(22, 33, 35)');
  await page.emulateMedia({ media: 'print' });
  await expect(mode).toBeHidden();
  await expect(card).toHaveCSS('background-color', 'rgb(255, 253, 247)');
  await page.emulateMedia({ media: 'screen', reducedMotion: 'reduce' });
  await page.goto('/offline.html');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(13, 20, 22)');
});

test('two manual choices follow navigation and other tabs @shell', async ({ t04Page: page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expectShellReady(page);
  const button = page.getByTestId('appearance-toggle');
  await button.click();
  await expect(page.locator('html')).not.toHaveAttribute('data-changing-appearance', '');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(13, 20, 22)');
  await expectNoPageOverflow(page);
  await page.goto('/settings');
  await expectShellReady(page);
  const choices = page.getByRole('group', { name: 'المظهر', exact: true });
  await expect(choices.getByRole('button')).toHaveCount(2);
  await expect(choices.getByText('داكن', { exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectNoPageOverflow(page);
  const other = await page.context().newPage();
  try {
    await other.goto('/offline.html');
    await other.evaluate(() => localStorage.setItem('diwan_theme', 'light'));
    await expect(choices.getByText('فاتح', { exact: true })).toHaveAttribute('aria-pressed', 'true');
    await choices.getByText('داكن', { exact: true }).click();
    await expect(button).toHaveAccessibleName('التبديل إلى الوضع الفاتح');
    await button.click();
    expect(await page.evaluate(() => localStorage.getItem('diwan_theme'))).toBe('light');
  } finally {
    await other.close();
  }
});

test('storage blocked and unsupported transitions leave the toggle usable @once', async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('diwan_launch_seen', '1');
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    Object.defineProperty(document, 'startViewTransition', { value: undefined });
  });
  await page.goto('/login');
  const button = page.getByTestId('appearance-toggle');
  await button.click();
  await expect(button).toHaveAccessibleName('التبديل إلى الوضع الفاتح');
  await button.click();
  await expect(button).toHaveAccessibleName('التبديل إلى الوضع الداكن');
});
