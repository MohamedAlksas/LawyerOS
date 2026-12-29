import { test, expect } from '../helpers/t04-fixtures';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';

test('verified home lands on the visible brand once, without interactive content underneath @shell',
  async ({ t04Page: page }) => {
    // Keep the launch clock at entry until real session + chrome loading complete.
    // Slow hosts may otherwise legitimately take the late-session fallback.
    const now = Date.now();
    await page.clock.install({ time: now - 60_000 });
    await page.clock.pauseAt(now);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const overlay = page.getByTestId('diwan-launch-overlay');
    const curtain = overlay.locator('[data-sweep]');
    const up = page.viewportSize()!.width <= 850;
    await expect(curtain).toHaveAttribute('data-sweep', up ? 'up' : 'right');

    // Inspect the browser's scheduled motion, without racing a particular frame in CI.
    const motion = await curtain.evaluate((element) => {
      const target = Array.from(document.querySelectorAll<HTMLElement>('[data-diwan-landing]'))
        .find((node) => node.offsetWidth > 0)!;
      target.focus();
      const frames = (element.getAnimations()[0].effect as KeyframeEffect).getKeyframes();
      return {
        end: frames.at(-1)?.transform,
        mask: getComputedStyle(element).maskImage,
        locked: Boolean(target.closest('[inert][aria-hidden="true"]')),
        focused: target === document.activeElement,
        landing: target.getAnimations().some((a) => {
          const keys = (a.effect as KeyframeEffect).getKeyframes();
          return keys[0].opacity === '0' && keys.at(-1)?.opacity === '1';
        }),
      };
    });
    expect(motion.end).toContain(up ? '-118%' : '118%');
    expect(motion.mask).toBe('none');
    expect(motion.locked).toBe(true);
    expect(motion.focused).toBe(false);
    expect(motion.landing).toBe(true);
    await page.clock.resume();
    await expect(overlay).toHaveCount(0);
    await expectShellReady(page);
    await expect(page.locator('[inert] #main-content')).toHaveCount(0);
    await expectNoPageOverflow(page);
    const target = page.locator('[data-diwan-landing]:visible');
    await expect(target).toHaveCSS('opacity', '1');
    await target.focus();
    await expect(target).toBeFocused();
    await page.reload();
    await expectShellReady(page);
    await expect(overlay).toHaveCount(0);
  });

test('home cannot reveal private content with an outstanding or denied session check @once',
  async ({ t04Page: page }) => {
    let deny!: () => void;
    const pending = new Promise<void>((resolve) => { deny = resolve; });
    await page.route('**/api/auth/view-session', async (route) => {
      await pending;
      await route.fulfill({ status: 401, json: {} });
    });
    try {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      const overlay = page.getByTestId('diwan-launch-overlay');
      await expect(overlay).toBeVisible();
      await expect(overlay.locator('[data-sweep]')).toHaveCount(0);
      await expect(page.getByTestId('main-content')).toBeHidden();
      deny();
      await expect(page.getByTestId('protected-view-lock')).toContainText('انتهت الجلسة');
      await expect(overlay).toHaveCount(0);
      await expect(page.getByTestId('main-content')).toBeHidden();
    } finally {
      deny();
    }
  });
