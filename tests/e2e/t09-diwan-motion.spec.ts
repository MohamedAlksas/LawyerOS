import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { shiftCairoMonth } from '@/components/productivity/productivity-ui-types';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import {
  cleanupTrackedFixtures,
  createValidatedTestPool,
  deleteAuditEventsForTest,
} from '../helpers/test-db';
import { cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';

/**
 * Diwan 2.2 motion and interaction regression suite.
 *
 * Discovered automatically by playwright.t09.config.ts and CI E2E (t09-t11).
 * Keeps tests/e2e/t09-diwan-today.spec.ts completely untouched.
 */

setupTestEncryptionKeys();

interface MotionSeed {
  owner: T04Owner;
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
  paperLocationIds: string[];
}

async function createSeedOwner(label: string): Promise<MotionSeed> {
  const owner = await seedT04Owner({ label });
  return {
    owner,
    matterIds: [],
    partyIds: [],
    courtIds: [],
    paperLocationIds: [],
  };
}

async function cleanupSeed(seed: MotionSeed): Promise<void> {
  const prisma = getPrismaClient();
  const { pool } = createValidatedTestPool();
  try {
    if (seed.matterIds.length > 0) {
      await cleanupMatterFixtures(prisma, seed.matterIds);
    }
    if (seed.partyIds.length > 0) {
      await cleanupPartyFixtures(prisma, seed.partyIds);
    }
    if (seed.courtIds.length > 0 || seed.paperLocationIds.length > 0) {
      await cleanupReferenceFixtures(prisma, {
        courtIds: seed.courtIds,
        storageLocationIds: seed.paperLocationIds,
      });
    }
    await deleteAuditEventsForTest(prisma, { userId: seed.owner.id });
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: seed.owner.id } });
    await cleanupTrackedFixtures(pool, { userIds: [seed.owner.id] });
    await deleteT04Owner(seed.owner.id);
  } finally {
    await pool.end();
  }
}

async function seedMotionFixture(seed: MotionSeed) {
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();

  const court = await prisma.court.create({
    data: {
      name: `محكمة حركة ${runId}`,
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });
  seed.courtIds.push(court.id);

  const matter = await prisma.matter.create({
    data: {
      fileCode: `LO-2026-M-${runId}`,
      title: `دعوى حركة ${runId}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });
  seed.matterIds.push(matter.id);

  const proceeding = await prisma.proceeding.create({
    data: {
      matterId: matter.id,
      courtId: court.id,
      instance: 'FIRST_INSTANCE',
      numberText: '0123',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      status: 'ACTIVE',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });

  const hearing = await prisma.hearing.create({
    data: {
      proceedingId: proceeding.id,
      hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
      hearingTime: '10:30',
      status: 'SCHEDULED',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });

  // Seed a hearing in the next Cairo month so month-view stepping stays in the calendar grid
  const nextMonthDate = shiftCairoMonth(cairoToday, 1);
  await prisma.hearing.create({
    data: {
      proceedingId: proceeding.id,
      hearingDate: new Date(`${nextMonthDate}T00:00:00.000Z`),
      hearingTime: '11:00',
      status: 'SCHEDULED',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });

  const task = await prisma.task.create({
    data: {
      matterId: matter.id,
      proceedingId: proceeding.id,
      title: `مهمة تأكيد ${runId}`,
      dueDate: new Date(`${cairoToday}T00:00:00.000Z`),
      status: 'OPEN',
      priority: 'HIGH',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });

  return { court, matter, proceeding, hearing, task, cairoToday };
}

test.afterAll(async () => {
  await closeDbPool();
});

test('Normal motion moves agenda range indicator, respects RTL calendar direction, and cancels on live reduced-motion toggle', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-norm-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/agenda?view=day');
    await expectShellReady(page);
    await expect(page.getByTestId('agenda-view')).toBeVisible();

    // Switch range views and verify sliding indicator animation runs under normal motion
    const weekBtn = page.getByTestId('agenda-view-week');
    const dayBtn = page.getByTestId('agenda-view-day');
    await expect(dayBtn).toHaveAttribute('aria-pressed', 'true');

    // Measure live Web Animations immediately after switching range view
    const motionObserved = await page.evaluate(async () => {
      const target = document.querySelector<HTMLButtonElement>('[data-testid="agenda-view-week"]');
      if (!target) return { clicked: false, activeCount: 0, easing: '' };
      target.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const anims = document.getAnimations();
      return {
        clicked: true,
        activeCount: anims.length,
        names: anims.map((a) => (a instanceof CSSAnimation ? a.animationName : 'waapi')),
      };
    });
    expect(motionObserved.clicked).toBe(true);
    await expect(weekBtn).toHaveAttribute('aria-pressed', 'true');
    // At least one animation (WAAPI indicator slide or CSS press/slide) should be observed in normal motion
    expect(motionObserved.activeCount).toBeGreaterThanOrEqual(1);

    // Switch to month view and verify RTL weekend order (Saturday first) + logical month slide direction
    await page.getByTestId('agenda-view-month').click();
    await expect(page.getByTestId('agenda-view-month')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('agenda-selected-day-panel')).toBeVisible();

    const firstWeekdayLabel = await page
      .locator('div[class*="repeat(7,"]')
      .first()
      .locator('div')
      .first()
      .innerText();
    expect(firstWeekdayLabel).toContain('سبت');

    // Navigate forward one month and verify RTL next-slide class + URL history update
    const beforeMonthUrl = page.url();
    await page.getByTestId('agenda-next-period').click();
    await expect
      .poll(async () => page.url())
      .not.toBe(beforeMonthUrl);
    await expect(page.locator('.diwan-month-slide-next')).toHaveCount(1);

    // Navigate back one month and verify RTL prev-slide class
    await page.getByTestId('agenda-prev-period').click();
    await expect(page.locator('.diwan-month-slide-prev')).toHaveCount(1);

    // Verify live reduced-motion toggle cancels in-flight animations immediately
    await page.goto('/settings');
    await expectShellReady(page);
    await expect(page.getByTestId('settings-hub')).toBeVisible();

    // Start a synthetic in-flight WAAPI animation, then click the live reduced-motion switch
    const afterToggle = await page.evaluate(async () => {
      const target = document.querySelector<HTMLElement>('[data-testid="settings-hub"]');
      if (!target) return { started: 0, remaining: -1, attr: null as string | null };
      const anim = target.animate(
        [{ opacity: '0.99' }, { opacity: '1' }],
        { duration: 5000, fill: 'none' },
      );
      const started = document.getAnimations().length;
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="toggle-reduced-motion"]');
      btn?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        started,
        playState: anim.playState,
        remaining: document.getAnimations().length,
        attr: document.documentElement.getAttribute('data-diwan-reduced-motion'),
      };
    });

    expect(afterToggle.started).toBeGreaterThanOrEqual(1);
    expect(afterToggle.attr).toBe('true');
    expect(afterToggle.playState).toBe('idle');
    expect(afterToggle.remaining).toBe(0);

    // Verify large text and privacy toggles remain independent and accessible
    const largeTextBtn = page.getByTestId('settings-large-text');
    await largeTextBtn.click();
    await expect(largeTextBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-diwan-large-text', '');

    await expectNoPageOverflow(page);
  } finally {
    await cleanupSeed(seed);
  }
});

test('OS-only prefers-reduced-motion suppresses spatial animations immediately without user toggle', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-osrm-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signInWithTotp(page, seed.owner);
    await page.goto('/agenda');
    await expectShellReady(page);
    await expect(page.getByTestId('agenda-view')).toBeVisible();

    // User setting attribute must remain unset (OS media query alone suppresses motion)
    const userAttr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-diwan-reduced-motion'),
    );
    expect(userAttr).toBeNull();

    // Switch range and open quick-add sheet; final states appear cleanly with no running animations
    await page.getByTestId('agenda-view-week').click();
    await expect(page.getByTestId('agenda-view-week')).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('header-quick-add-button').click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();

    const animInfo = await page.evaluate(() => {
      const sheet = document.querySelector<HTMLElement>('[data-testid="quick-add-sheet"]');
      const anims = document.getAnimations();
      return {
        sheetAnimName: sheet ? getComputedStyle(sheet).animationName : '',
        activeAnimations: anims.length,
        details: anims.map((a) => ({
          type: a.constructor.name,
          name: (a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? 'waapi',
          playState: a.playState,
          target: a.effect instanceof KeyframeEffect ? (a.effect.target as Element)?.tagName : '',
        })),
      };
    });
    expect(animInfo.sheetAnimName).toBe('none');
    expect(animInfo.activeAnimations, JSON.stringify(animInfo.details)).toBe(0);

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);
    await expect(page.getByTestId('header-quick-add-button')).toBeFocused();
  } finally {
    await cleanupSeed(seed);
  }
});

test('Interrupted disclosures on agenda and matter management leave zero hidden focus targets @responsive', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-disc-${randomUUID().slice(0, 6)}`);
  const { matter } = await seedMotionFixture(seed);

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInWithTotp(page, seed.owner);
    await page.goto('/agenda');
    await expectShellReady(page);

    const toggle = page.getByTestId('agenda-tools-toggle');
    await expect(toggle).toBeVisible();

    // Rapidly reverse toggle four times ending closed
    await toggle.click();
    await toggle.click();
    await toggle.click();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // Final collapsed state must be inert and hidden with zero focusable leaks
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const el = document.getElementById('agenda-extra-tools');
          if (!el) return { missing: true, inert: false, hidden: false };
          return {
            missing: false,
            inert: el.hasAttribute('inert'),
            hidden: el.hidden || getComputedStyle(el).display === 'none',
          };
        }),
      )
      .toEqual({ missing: false, inert: true, hidden: true });

    // Resize 390 -> 1440 -> 390: desktop must show tools without inert; mobile collapses again
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const el = document.getElementById('agenda-extra-tools');
          return el ? { inert: el.hasAttribute('inert'), visible: el.getBoundingClientRect().height > 0 } : null;
        }),
      )
      .toEqual({ inert: false, visible: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const el = document.getElementById('agenda-extra-tools');
          return el ? { inert: el.hasAttribute('inert'), hidden: el.hidden || getComputedStyle(el).display === 'none' } : null;
        }),
      )
      .toEqual({ inert: true, hidden: true });
    await expectNoPageOverflow(page);

    // Verify matter-management mobile disclosure + archive modal Escape + focus return
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    const mgmtToggle = page.getByTestId('matter-management-toggle');
    await expect(mgmtToggle).toBeVisible();

    await mgmtToggle.click();
    await mgmtToggle.click();
    await expect(mgmtToggle).toHaveAttribute('aria-expanded', 'false');
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const el = document.getElementById('matter-management');
          return el ? { inert: el.hasAttribute('inert'), hidden: el.hidden || getComputedStyle(el).display === 'none' } : null;
        }),
      )
      .toEqual({ inert: true, hidden: true });

    await mgmtToggle.click();
    await expect(page.getByTestId('archive-matter-button')).toBeVisible();
    await page.getByTestId('archive-matter-button').click();
    await expect(page.getByTestId('archive-matter-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('archive-matter-modal')).toHaveCount(0);
    await expect(page.getByTestId('archive-matter-button')).toBeFocused();
    await expectNoPageOverflow(page);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Rapid close/reopen on quick-add sheet and command palette preserves focus, scroll unlock, and IME guard', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-dlg-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Rapid close/reopen of quick-add sheet
    const quickAddBtn = page.getByTestId('header-quick-add-button');
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    // Immediately reopen during exit window
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);
    await expect(quickAddBtn).toBeFocused();

    // Verify scroll lock released
    const overflowState = await page.evaluate(() => ({
      bodyOverflow: getComputedStyle(document.body).overflow,
      pointerEvents: getComputedStyle(document.body).pointerEvents,
    }));
    expect(overflowState.pointerEvents).not.toBe('none');
    expect(overflowState.bodyOverflow).not.toBe('hidden');

    // Open command palette via Ctrl+K / trigger, verify keyboard highlight + IME guard
    const cmdTrigger = page.getByTestId('command-palette-trigger');
    await cmdTrigger.click();
    const cmdInput = page.getByTestId('command-palette-input');
    await expect(cmdInput).toBeVisible();
    await expect(cmdInput).toBeFocused();

    const firstActive = await cmdInput.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    const secondActive = await cmdInput.getAttribute('aria-activedescendant');
    expect(secondActive).toBeTruthy();
    expect(secondActive).not.toBe(firstActive);

    // Dispatch IME compositionstart + Enter: palette MUST remain open
    await cmdInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await expect(page.getByTestId('command-palette-dialog')).toBeVisible();

    // Fast typing should not leave stale error UI
    await cmdInput.fill('أ');
    await cmdInput.fill('دعوى حركة');
    await expect(page.getByTestId('command-palette-dialog')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('command-palette-dialog')).toHaveCount(0);
    await expect(cmdTrigger).toBeFocused();
  } finally {
    await cleanupSeed(seed);
  }
});

test('Hearing result checkmark and task completion tick appear only on confirmed server success', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-ok-${randomUUID().slice(0, 6)}`);
  const { hearing, task } = await seedMotionFixture(seed);

  try {
    await signInWithTotp(page, seed.owner);

    // Hearing result: validation error must NOT show success banner/checkmark
    await page.goto(`/hearings/${hearing.id}/result`);
    await expectShellReady(page);
    await page.getByTestId('save-hearing-result-btn').click();
    await expect(page.getByTestId('save-success-banner')).toHaveCount(0);

    // Valid submit shows confirmed success banner with checkmark SVG
    await page.getByTestId('hearing-decision-textarea').fill('تأجيل إداري للمستندات');
    await page.getByTestId('save-hearing-result-btn').click();
    const saveBanner = page.getByTestId('save-success-banner');
    await expect(saveBanner).toBeVisible();
    await expect(page.getByTestId('hearing-result-success-check')).toBeVisible();

    // Tasks: completing a task renders checkmark SVG on confirmed success notice & badge
    await page.goto('/tasks');
    await expectShellReady(page);
    await page.getByTestId(`complete-task-button-${task.id}`).click();
    await expect(page.getByTestId('task-status-notice')).toBeVisible();
    await expect(page.getByTestId('task-status-notice').locator('svg path')).toHaveCount(1);
    await expect(page.getByTestId(`task-status-badge-${task.id}`)).toContainText('تمت');
    await expect(page.getByTestId(`task-complete-check-${task.id}`)).toBeVisible();
  } finally {
    await cleanupSeed(seed);
  }
});

test('Document dropzone highlight, inbox bell no-replay on load, and finance zero amount animation + instant privacy mask', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-motion-misc-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await signInWithTotp(page, seed.owner);

    // Document upload dropzone drag highlight & invalid extension warning
    await page.goto('/documents?upload=1');
    await expectShellReady(page);
    const dropzone = page.getByTestId('upload-dropzone');
    await expect(dropzone).toBeVisible();

    await dropzone.evaluate((el) => {
      el.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }));
    });
    await expect(dropzone).toHaveClass(/diwan-dropzone-active/);
    await dropzone.evaluate((el) => {
      el.dispatchEvent(new Event('dragleave', { bubbles: true, cancelable: true }));
    });
    await expect(dropzone).not.toHaveClass(/diwan-dropzone-active/);

    // Invalid file stays rejected with warning and never produces a ready summary
    await page.getByTestId('upload-file-input').setInputFiles({
      name: 'blocked.exe',
      mimeType: 'application/x-msdownload',
      buffer: Buffer.from('MZ'),
    });
    await expect(page.getByTestId('queue-item-error-0')).toBeVisible();
    await expect(page.getByTestId('queue-ready-summary-0')).toHaveCount(0);

    // Inbox initial load must NOT pulse bell or replay insertion class
    await page.goto('/inbox');
    await expectShellReady(page);
    const bellSpan = page.getByTestId('header-notifications-button').locator('[data-bell-pulse-count]');
    await expect(bellSpan).toHaveAttribute('data-bell-pulse-count', '0');
    await expect(page.locator('.diwan-list-insert')).toHaveCount(0);

    // Finance monetary values never animate and privacy masking toggles immediately
    await page.goto('/finance');
    await expectShellReady(page);
    const feesVal = page.getByTestId('fees-charged-value');
    await expect(feesVal).toBeVisible();
    const feesAnimName = await feesVal.evaluate((el) => getComputedStyle(el).animationName);
    expect(feesAnimName).toBe('none');

    // Toggle privacy mode from header and confirm immediate masking without animation delay
    const privacyBtn = page.getByTestId('privacy-toggle-button');
    await expect(privacyBtn).toBeVisible();
    await privacyBtn.click();
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(feesVal).toContainText('•••• ج.م');
    await privacyBtn.click();
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(feesVal).not.toContainText('•••• ج.م');
  } finally {
    await cleanupSeed(seed);
  }
});

test('R1-01-A..O: real dialog/confirm/quick-add exit ghosts spawn non-interactively, animate, clean up, and honor reduced motion', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-r101-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Helper: install MutationObserver on #app-shell-modal-root (and document.body fallback)
    const installGhostObserver = async () => {
      await page.evaluate(() => {
        const w = window as unknown as {
          __r101Log?: Array<{
            ts: number;
            event: 'added' | 'removed';
            activeDialogs: number;
            ghostCount: number;
            inert: boolean;
            ariaHidden: string | null;
            pointerEvents: string;
            hasId: boolean;
            hasTestId: boolean;
            role: string | null;
            enabledControls: number;
            animationName: string;
            animationDuration: string;
            webAnimations: number;
            opacity: string;
            transform: string;
          }>;
          __r101Obs?: MutationObserver;
        };
        w.__r101Obs?.disconnect();
        w.__r101Log = [];
        const root = document.getElementById('app-shell-modal-root') ?? document.body;
        const snapshot = (event: 'added' | 'removed', ghost?: HTMLElement) => {
          const activeDialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length;
          const ghosts = document.querySelectorAll('[data-diwan-exit-ghost="true"]');
          const el = ghost ?? (ghosts[0] as HTMLElement | undefined);
          const cs = el ? getComputedStyle(el) : null;
          const enabledControls = el
            ? el.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])').length
            : 0;
          w.__r101Log?.push({
            ts: performance.now(),
            event,
            activeDialogs,
            ghostCount: ghosts.length,
            inert: el ? el.hasAttribute('inert') : false,
            ariaHidden: el ? el.getAttribute('aria-hidden') : null,
            pointerEvents: cs ? cs.pointerEvents : '',
            hasId: el ? el.hasAttribute('id') : false,
            hasTestId: el ? el.hasAttribute('data-testid') : false,
            role: el ? el.getAttribute('role') : null,
            enabledControls,
            animationName: cs ? cs.animationName : '',
            animationDuration: cs ? cs.animationDuration : '',
            webAnimations: el && typeof el.getAnimations === 'function' ? el.getAnimations().length : 0,
            opacity: cs ? cs.opacity : '',
            transform: cs ? cs.transform : '',
          });
        };
        const obs = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const n of m.addedNodes) {
              if (n instanceof HTMLElement) {
                const ghost = n.matches('[data-diwan-exit-ghost="true"]')
                  ? n
                  : n.querySelector<HTMLElement>('[data-diwan-exit-ghost="true"]');
                if (ghost) snapshot('added', ghost);
              }
            }
            for (const n of m.removedNodes) {
              if (n instanceof HTMLElement) {
                const ghost = n.matches('[data-diwan-exit-ghost="true"]')
                  ? n
                  : n.querySelector<HTMLElement>('[data-diwan-exit-ghost="true"]');
                if (ghost) snapshot('removed', ghost);
              }
            }
          }
        });
        obs.observe(root, { childList: true, subtree: true });
        w.__r101Obs = obs;
      });
    };

    const readGhostLog = async () =>
      page.evaluate(() => {
        const w = window as unknown as { __r101Log?: Array<Record<string, unknown>> };
        return w.__r101Log ?? [];
      });

    // 1) AccessibleDialog (Command Palette): Escape close creates sanitized animated exit ghost
    const cmdTrigger = page.getByTestId('command-palette-trigger');
    await installGhostObserver();
    await cmdTrigger.click();
    await expect(page.getByTestId('command-palette-dialog')).toBeVisible();
    expect(await page.locator('[role="dialog"], [role="alertdialog"]').count()).toBe(1);
    expect(await page.locator('[data-diwan-exit-ghost="true"]').count()).toBe(0);

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('command-palette-dialog')).toHaveCount(0);
    await expect(cmdTrigger).toBeFocused();
    await expect
      .poll(async () => (await readGhostLog()).some((e) => e.event === 'added'), { timeout: 2000 })
      .toBe(true);
    await expect
      .poll(async () => (await readGhostLog()).some((e) => e.event === 'removed'), { timeout: 2000 })
      .toBe(true);

    const cmdLog = await readGhostLog();
    const cmdAdded = cmdLog.filter((e) => e.event === 'added');
    expect(cmdAdded.length).toBe(1);
    expect(cmdAdded[0].activeDialogs).toBe(0);
    expect(cmdAdded[0].ghostCount).toBe(1);
    expect(cmdAdded[0].inert).toBe(true);
    expect(cmdAdded[0].ariaHidden).toBe('true');
    expect(cmdAdded[0].pointerEvents).toBe('none');
    expect(cmdAdded[0].hasId).toBe(false);
    expect(cmdAdded[0].hasTestId).toBe(false);
    expect(cmdAdded[0].role).toBeNull();
    expect(cmdAdded[0].enabledControls).toBe(0);
    expect(cmdAdded[0].animationName).toBe('diwanDialogExit');
    expect(cmdAdded[0].animationDuration).toBe('0.155s');
    expect(Number(cmdAdded[0].webAnimations)).toBeGreaterThanOrEqual(1);
    expect(await page.locator('[data-diwan-exit-ghost="true"]').count()).toBe(0);
    expect(await page.locator('[data-diwan-exit-ghost-wrapper="true"]').count()).toBe(0);

    // 2) Quick-Add sheet: explicit close button creates exit ghost & unlocks body scroll
    const quickAddBtn = page.getByTestId('header-quick-add-button');
    await installGhostObserver();
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.getByTestId('quick-add-close-button').click();
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);
    await expect(quickAddBtn).toBeFocused();
    await expect
      .poll(async () => (await readGhostLog()).filter((e) => e.event === 'removed').length, { timeout: 2000 })
      .toBe(1);
    const qaAdded = (await readGhostLog()).filter((e) => e.event === 'added');
    expect(qaAdded.length).toBe(1);
    expect(qaAdded[0].activeDialogs).toBe(0);
    expect(qaAdded[0].animationName).toBe('diwanDialogExit');
    const bodyState = await page.evaluate(() => ({
      overflow: getComputedStyle(document.body).overflow,
      pointerEvents: getComputedStyle(document.body).pointerEvents,
    }));
    expect(bodyState.overflow).not.toBe('hidden');
    expect(bodyState.pointerEvents).not.toBe('none');

    // 3) ConfirmModal (logout confirmation): cancel creates exit ghost and cleans up
    await installGhostObserver();
    await page.getByTestId('nav-button-logout').click();
    await expect(page.getByTestId('confirm-modal')).toBeVisible();
    await page.getByTestId('confirm-modal-cancel').click();
    await expect(page.getByTestId('confirm-modal')).toHaveCount(0);
    await expect
      .poll(async () => (await readGhostLog()).filter((e) => e.event === 'removed').length, { timeout: 2000 })
      .toBe(1);
    const cfAdded = (await readGhostLog()).filter((e) => e.event === 'added');
    expect(cfAdded.length).toBe(1);
    expect(cfAdded[0].activeDialogs).toBe(0);
    expect(cfAdded[0].inert).toBe(true);
    expect(cfAdded[0].animationName).toBe('diwanDialogExit');

    // 4) Immediate close & reopen removes stale exit ghost immediately
    await installGhostObserver();
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    expect(await page.locator('[data-diwan-exit-ghost="true"]').count()).toBe(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);
    await expect
      .poll(async () => page.locator('[data-diwan-exit-ghost="true"]').count(), { timeout: 2000 })
      .toBe(0);

    // 5) Route navigation leaves zero orphaned exit ghost nodes
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.goto('/agenda');
    await expectShellReady(page);
    expect(await page.locator('[data-diwan-exit-ghost="true"]').count()).toBe(0);
    expect(await page.locator('[data-diwan-exit-ghost-wrapper="true"]').count()).toBe(0);

    // 6) R1-01-J: enabling reduced motion mid-exit immediately removes the exit ghost
    await quickAddBtn.click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    const beforeMidExit = await page.evaluate(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise((r) => requestAnimationFrame(r));
      return document.querySelectorAll('[data-diwan-exit-ghost="true"]').length;
    });
    expect(beforeMidExit).toBe(1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(async () => page.locator('[data-diwan-exit-ghost="true"]').count(), { timeout: 500 })
      .toBe(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Toggle real app reduced-motion switch in /settings and verify R1-01-H (no exit ghost created)
    await page.goto('/settings');
    await expectShellReady(page);
    await page.getByTestId('toggle-reduced-motion').click();
    await expect(page.locator('html')).toHaveAttribute('data-diwan-reduced-motion', 'true');
    await installGhostObserver();
    await page.getByTestId('header-quick-add-button').click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);
    expect((await readGhostLog()).filter((e) => e.event === 'added').length).toBe(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R1-01-I: OS-only prefers-reduced-motion suppresses dialog exit ghost creation', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-r101-osrm-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    await page.evaluate(() => {
      const w = window as unknown as { __osGhostAdded?: number };
      w.__osGhostAdded = 0;
      const root = document.getElementById('app-shell-modal-root') ?? document.body;
      new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const n of m.addedNodes) {
            if (n instanceof HTMLElement && (n.matches('[data-diwan-exit-ghost="true"]') || n.querySelector('[data-diwan-exit-ghost="true"]'))) {
              w.__osGhostAdded = (w.__osGhostAdded ?? 0) + 1;
            }
          }
        }
      }).observe(root, { childList: true, subtree: true });
    });

    await page.getByTestId('header-quick-add-button').click();
    await expect(page.getByTestId('quick-add-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-add-sheet')).toHaveCount(0);

    const added = await page.evaluate(() => (window as unknown as { __osGhostAdded?: number }).__osGhostAdded ?? 0);
    expect(added).toBe(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R1-01-M: tablet drawer animates exit ghost and stays usable during rapid close/reopen @tablet', async ({
  page,
}) => {
  const seed = await createSeedOwner(`diwan-r101-tab-${randomUUID().slice(0, 6)}`);
  await seedMotionFixture(seed);

  try {
    await page.setViewportSize({ width: 768, height: 1024 });
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    await page.evaluate(() => {
      const w = window as unknown as { __tabLog?: Array<{ event: string; animationName: string; inert: boolean; activeDialogs: number }> };
      w.__tabLog = [];
      const root = document.getElementById('app-shell-modal-root') ?? document.body;
      new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const n of m.addedNodes) {
            if (n instanceof HTMLElement) {
              const g = n.matches('[data-diwan-exit-ghost="true"]') ? n : n.querySelector<HTMLElement>('[data-diwan-exit-ghost="true"]');
              if (g) {
                w.__tabLog?.push({
                  event: 'added',
                  animationName: getComputedStyle(g).animationName,
                  inert: g.hasAttribute('inert'),
                  activeDialogs: document.querySelectorAll('[role="dialog"]').length,
                });
              }
            }
          }
          for (const n of m.removedNodes) {
            if (n instanceof HTMLElement) {
              const g = n.matches('[data-diwan-exit-ghost="true"]') ? n : n.querySelector<HTMLElement>('[data-diwan-exit-ghost="true"]');
              if (g) w.__tabLog?.push({ event: 'removed', animationName: '', inert: true, activeDialogs: document.querySelectorAll('[role="dialog"]').length });
            }
          }
        }
      }).observe(root, { childList: true, subtree: true });
    });

    const toggle = page.getByTestId('drawer-toggle-button');
    await toggle.click();
    await expect(page.getByTestId('tablet-drawer')).toBeVisible();
    await page.getByTestId('drawer-close-button').click();
    await expect(page.getByTestId('tablet-drawer')).toHaveCount(0);
    await expect
      .poll(async () => page.evaluate(() => ((window as unknown as { __tabLog?: Array<{ event: string }> }).__tabLog ?? []).filter((e) => e.event === 'removed').length), { timeout: 2000 })
      .toBe(1);

    const log = await page.evaluate(() => (window as unknown as { __tabLog?: Array<{ event: string; animationName: string; inert: boolean; activeDialogs: number }> }).__tabLog ?? []);
    const added = log.filter((e) => e.event === 'added');
    expect(added.length).toBe(1);
    expect(added[0].animationName).toBe('diwanDrawerExit');
    expect(added[0].inert).toBe(true);
    expect(added[0].activeDialogs).toBe(0);

    // Rapid close -> reopen keeps drawer functional with zero stale ghosts
    await toggle.click();
    await expect(page.getByTestId('tablet-drawer')).toBeVisible();
    await page.keyboard.press('Escape');
    await toggle.click();
    await expect(page.getByTestId('tablet-drawer')).toBeVisible();
    expect(await page.locator('[data-diwan-exit-ghost="true"]').count()).toBe(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tablet-drawer')).toHaveCount(0);
    await expect(toggle).toBeFocused();
  } finally {
    await cleanupSeed(seed);
  }
});
