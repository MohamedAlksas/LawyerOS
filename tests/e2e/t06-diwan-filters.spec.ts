import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { expectNoPageOverflow, expectShellReady, nextPaint } from '../helpers/t04-layout';

setupTestEncryptionKeys();

interface FilterSeed {
  owner: T04Owner;
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
}

async function seedLongFilterData(label: string) {
  const owner = await seedT04Owner({ label });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);

  const longCourtName = `محكمة استئناف القاهرة الكبرى الدائرة المدنية والتجارية الموسعة ${runId}`;
  const longClientName = `شركة النيل الذهبية للتجارة والمقاولات العامة والاستثمار العقاري المتحدة ${runId}`;

  const court = await prisma.court.create({
    data: { name: longCourtName, createdById: owner.id, updatedById: owner.id },
  });

  const party = await prisma.party.create({
    data: {
      kind: 'ORGANIZATION',
      name: longClientName,
      nameNormalized: longClientName,
      createdById: owner.id,
      updatedById: owner.id,
    },
  });

  const matter = await prisma.matter.create({
    data: {
      fileCode: `LO-2026-${runId}-F1`,
      title: `ملف تصفية ديوان ${runId}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
      createdById: owner.id,
      updatedById: owner.id,
      parties: {
        create: {
          partyId: party.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
      },
    },
  });

  await prisma.proceeding.create({
    data: {
      matterId: matter.id,
      courtId: court.id,
      instance: 'FIRST_INSTANCE',
      numberText: '0088',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      status: 'ACTIVE',
      createdById: owner.id,
      updatedById: owner.id,
    },
  });

  const otherMatter = await prisma.matter.create({
    data: {
      fileCode: `LO-2026-${runId}-F2`,
      title: `ملف آخر غير مطابق ${runId}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
      createdById: owner.id,
      updatedById: owner.id,
    },
  });

  const seed: FilterSeed = {
    owner,
    matterIds: [matter.id, otherMatter.id],
    partyIds: [party.id],
    courtIds: [court.id],
  };

  return { seed, court, party, matter, otherMatter, longCourtName, longClientName };
}

async function cleanupFilterSeed(seed: FilterSeed) {
  const prisma = getPrismaClient();
  const { pool } = createValidatedTestPool();
  try {
    await cleanupMatterFixtures(prisma, seed.matterIds);
    await cleanupPartyFixtures(prisma, seed.partyIds);
    await cleanupReferenceFixtures(prisma, { courtIds: seed.courtIds });
    await deleteAuditEventsForTest(prisma, { userId: seed.owner.id });
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: seed.owner.id } });
    await cleanupTrackedFixtures(pool, { userIds: [seed.owner.id] });
    await deleteT04Owner(seed.owner.id);
  } finally {
    await pool.end();
  }
}

async function assertBoundsInsideViewportAndClipAncestors(page: Page, testId: string, label: string) {
  const result = await page.getByTestId(testId).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const vpW = document.documentElement.clientWidth;
    const violations: string[] = [];
    if (r.left < -3 || r.right > vpW + 3) {
      violations.push(`viewport left=${r.left.toFixed(1)}, right=${r.right.toFixed(1)}, vpW=${vpW}`);
    }
    let parent = el.parentElement;
    while (parent && parent !== document.documentElement) {
      const cs = getComputedStyle(parent);
      if (cs.overflowX !== 'visible') {
        const pr = parent.getBoundingClientRect();
        if (r.left < pr.left - 3 || r.right > pr.right + 3) {
          violations.push(
            `clipped by ${parent.tagName.toLowerCase()}.${parent.className.split(' ')[0]} (${pr.left.toFixed(1)}..${pr.right.toFixed(1)}) vs (${r.left.toFixed(1)}..${r.right.toFixed(1)})`
          );
        }
      }
      parent = parent.parentElement;
    }
    return { width: r.width, height: r.height, violations };
  });

  expect(result.width, `${label} must be rendered`).toBeGreaterThan(0);
  expect(result.violations, `${label} overflow/clipping: ${result.violations.join('; ')}`).toEqual([]);
}

test.afterAll(async () => {
  await closeDbPool();
});

test('V03: Mobile /matters collapses advanced filters by default and shows search, count, and first card above fold @mobile', async ({
  page,
}) => {
  const { seed, matter, otherMatter, court } = await seedLongFilterData(`t06-v03-${randomUUID().slice(0, 6)}`);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInWithTotp(page, seed.owner);
    await page.goto('/matters');
    await expectShellReady(page);

    const toggle = page.getByTestId('toggle-advanced-filters');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await expect(page.getByTestId('matters-total-count')).toBeVisible();
    const firstCard = page.locator('[data-testid^="matter-card-"]').first();
    await expect(firstCard).toBeVisible();

    // First-viewport geometry before scrolling: search, count, and first matter card sit above mobile-bottom-nav
    const foldMetrics = await page.evaluate(() => {
      const search = document.querySelector('[data-testid="matters-search-input"]');
      const count = document.querySelector('[data-testid="matters-total-count"]');
      const card = document.querySelector('[data-testid^="matter-card-"]');
      const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
      const limitBottom = nav ? nav.getBoundingClientRect().top : window.innerHeight;
      const rectOf = (el: Element | null) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, height: r.height };
      };
      return {
        scrollY: window.scrollY,
        limitBottom,
        search: rectOf(search),
        count: rectOf(count),
        card: rectOf(card),
      };
    });

    expect(foldMetrics.scrollY).toBe(0);
    expect(foldMetrics.search).not.toBeNull();
    expect(foldMetrics.count).not.toBeNull();
    expect(foldMetrics.card).not.toBeNull();
    expect(foldMetrics.search!.top).toBeGreaterThanOrEqual(0);
    expect(foldMetrics.search!.bottom).toBeLessThanOrEqual(foldMetrics.limitBottom + 1);
    expect(foldMetrics.count!.top).toBeGreaterThanOrEqual(0);
    expect(foldMetrics.count!.bottom).toBeLessThanOrEqual(foldMetrics.limitBottom + 1);
    expect(foldMetrics.card!.top).toBeGreaterThanOrEqual(0);
    expect(foldMetrics.card!.bottom).toBeLessThanOrEqual(foldMetrics.limitBottom + 1);

    // Open filters, apply court filter, verify filtered list, then clear and test Back
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('filter-court-select').selectOption(court.id);

    await expect(page.getByTestId(`matter-card-${matter.id}`)).toBeVisible();
    await expect(page.getByTestId(`matter-card-${otherMatter.id}`)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`courtId=${court.id}`));

    // Navigate into the filtered matter and press browser Back: filtered state is preserved
    await page.getByTestId(`matter-card-${matter.id}`).locator(`a[href="/matters/${matter.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`courtId=${court.id}`));
    await expect(page.getByTestId(`matter-card-${matter.id}`)).toBeVisible();
    await expect(page.getByTestId(`matter-card-${otherMatter.id}`)).toHaveCount(0);

    await page.getByTestId('matters-clear-filters').click();
    await expect(page.getByTestId(`matter-card-${otherMatter.id}`)).toBeVisible();
    await expect(page).not.toHaveURL(/courtId=/);
  } finally {
    await cleanupFilterSeed(seed);
  }
});

test('R02: Long Arabic client and court names stay unclipped inside filters at 320, 390, and 768px (100% and 200% text) @responsive @a11y @mobile @tablet', async ({
  page,
}) => {
  const { seed, court, party, matter, otherMatter } = await seedLongFilterData(
    `t06-r02-${randomUUID().slice(0, 6)}`
  );
  try {
    await signInWithTotp(page, seed.owner);

    for (const width of [768, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/matters');
      await expectShellReady(page);

      const toggle = page.getByTestId('toggle-advanced-filters');
      if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') {
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      }

      for (const scale of ['100%', '200%'] as const) {
        if (scale === '200%') {
          await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
          await nextPaint(page);
        }

        await assertBoundsInsideViewportAndClipAncestors(page, 'filter-court-select', `court-select ${width}/${scale}`);
        await assertBoundsInsideViewportAndClipAncestors(page, 'filter-client-select', `client-select ${width}/${scale}`);
        await assertBoundsInsideViewportAndClipAncestors(page, 'open-client-picker-button', `client-picker ${width}/${scale}`);
      }

      // Exercise real selection & clearing at 390px
      if (width === 390) {
        await page.goto('/matters');
        await expectShellReady(page);
        await page.getByTestId('toggle-advanced-filters').click();
        await page.getByTestId('filter-court-select').selectOption(court.id);
        await page.getByTestId('filter-client-select').selectOption(party.id);
        await expect(page.getByTestId(`matter-card-${matter.id}`)).toBeVisible();
        await expect(page.getByTestId(`matter-card-${otherMatter.id}`)).toHaveCount(0);

        await page.getByTestId('matters-clear-filters').click();
        await expect(page.getByTestId(`matter-card-${otherMatter.id}`)).toBeVisible();
      }
    }
  } finally {
    await cleanupFilterSeed(seed);
  }
});

test('D2-06: /matters/[id] opens on Overview default, 8 tabs + mobile <select>, pin toggle, contextual quick-add sheet, separate instances & sanitized activity', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2-06-${randomUUID().slice(0, 6)}`;
  const { seed, matter, court } = await seedLongFilterData(runId);
  const prisma = getPrismaClient();

  try {
    const firstProc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: `101-${runId}`,
        yearLabel: '2025',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const appealProc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'APPEAL',
        numberText: `202-${runId}`,
        yearLabel: '2026',
        registerType: 'استئناف عالي',
        parentProceedingId: firstProc.id,
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const todayDate = new Date();
    const firstHearing = await prisma.hearing.create({
      data: {
        proceedingId: firstProc.id,
        hearingDate: todayDate,
        hearingTime: '09:00',
        status: 'SCHEDULED',
        purpose: `جلسة أول درجة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const appealHearing = await prisma.hearing.create({
      data: {
        proceedingId: appealProc.id,
        hearingDate: todayDate,
        hearingTime: '11:00',
        status: 'SCHEDULED',
        purpose: `جلسة استئناف ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.auditEvent.create({
      data: {
        userId: seed.owner.id,
        action: 'UPDATE_MATTER',
        entityType: 'Matter',
        entityId: matter.id,
        changedFields: ['summary', 'notes'],
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);

    // 1. Default tab is Overview
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    await expect(page.getByTestId('tab-overview')).toHaveAttribute('aria-selected', 'true');

    // 2. Exact 8 tabs present on desktop
    for (const tabId of [
      'tab-overview',
      'tab-parties',
      'tab-proceedings',
      'tab-hearings',
      'tab-authorizations',
      'tab-tasks-deadlines',
      'tab-finance',
      'tab-summary',
    ]) {
      await expect(page.getByTestId(tabId)).toBeVisible();
    }

    // 3. Pin toggle toggles aria-pressed
    const pinBtn = page.getByTestId('matter-pin-toggle');
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
    await pinBtn.click();
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');

    // 4. Contextual quick-add sheet shows "إضافة للملف"
    await page.getByTestId('header-quick-add-button').click();
    const sheet = page.getByTestId('quick-add-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('إضافة للملف');
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();

    // 5. Hearings tab separates FIRST_INSTANCE vs APPEAL hearings
    await page.getByTestId('tab-hearings').click();
    const firstCard = page.getByTestId(`matter-hearing-card-${firstHearing.id}`);
    const appealCard = page.getByTestId(`matter-hearing-card-${appealHearing.id}`);
    await expect(firstCard).toBeVisible();
    await expect(appealCard).toBeVisible();
    await expect(firstCard).toContainText(`101-${runId}`);
    await expect(appealCard).toContainText(`202-${runId}`);

    // 6. Summary/activity tab is sanitized (no raw changedFields JSON key)
    await page.getByTestId('tab-summary').click();
    const summaryPanel = page.locator('#matter-tabpanel-summary');
    await expect(summaryPanel).toBeVisible();
    expect(await summaryPanel.innerText()).not.toContain('changedFields');

    // 7. Mobile <740px uses <select> for tabs
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('matter-tab-select')).toBeVisible();
    await expectNoPageOverflow(page);
  } finally {
    await cleanupFilterSeed(seed);
  }
});

// =========================================================================
// Diwan 2.0 Correction Round 1 — Durable Red/Green Regressions
// =========================================================================

test('D2-R1-R04: Same-route quick-add جلسة switches off Overview to Hearings and reload opens create flow', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r04-${randomUUID().slice(0, 6)}`;
  const { seed, matter, court } = await seedLongFilterData(runId);
  const prisma = getPrismaClient();

  try {
    await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: `404-${runId}`,
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();

    // Same-route navigation via contextual quick-add "جلسة"
    await page.getByTestId('header-quick-add-button').click();
    const sheet = page.getByTestId('quick-add-sheet');
    await expect(sheet).toBeVisible();
    await sheet.getByRole('link', { name: 'جلسة', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=hearings&create=1`));

    await expect.soft(page.getByTestId('matter-overview-panel')).toBeHidden();
    await expect.soft(page.getByTestId('tab-hearings')).toHaveAttribute('aria-selected', 'true');

    // Full reload on ?tab=hearings&create=1 must open hearing create UI (or route to /hearings/new)
    await page.goto(`/matters/${matter.id}?tab=hearings&create=1`);
    await expectShellReady(page);
    const createFormLocator = page
      .getByTestId('schedule-hearing-date-input')
      .or(page.getByRole('dialog'))
      .or(page.locator('form[data-testid*="hearing"]'));
    const redirectedToNew = /\/hearings\/new\b/.test(page.url());
    expect.soft(
      redirectedToNew || (await createFormLocator.first().isVisible().catch(() => false)),
      `Expected reload on ?tab=hearings&create=1 to open hearing create UI or navigate to /hearings/new (url=${page.url()})`,
    ).toBe(true);
  } finally {
    await cleanupFilterSeed(seed);
  }
});

test('D2-R1-R07: Pinned older matter 2026-041 persists across /matters and Home via SPA navigation with no storage leak', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r07-${randomUUID().slice(0, 6)}`;
  const { seed } = await seedLongFilterData(runId);
  const prisma = getPrismaClient();

  try {
    const pinnedFileCode = `2026-041-R07-${runId}`;
    const oldPinnedMatter = await prisma.matter.create({
      data: {
        fileCode: pinnedFileCode,
        title: `قضية قديمة مثبّتة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        updatedAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 60),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(oldPinnedMatter.id);

    // Seed 34 more newer active matters (2 from seedLongFilterData + 1 old + 34 new = 37 total matters)
    const newerMatters = Array.from({ length: 34 }, (_, idx) => {
      const i = idx + 1;
      return {
        fileCode: `R07-NEW-${runId}-${String(i).padStart(2, '0')}`,
        title: `قضية حديثة ${i} ${runId}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        updatedAt: new Date(Date.now() - (34 - i) * 1000),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      };
    });
    await prisma.matter.createMany({ data: newerMatters });
    const createdNewer = await prisma.matter.findMany({
      where: { fileCode: { startsWith: `R07-NEW-${runId}-` } },
      select: { id: true },
    });
    seed.matterIds.push(...createdNewer.map((m) => m.id));

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/matters');
    await expectShellReady(page);

    // Search 2026-041 and pin directly from search results without opening detail page
    await page.getByTestId('matters-search-input').fill(pinnedFileCode);
    await page.getByTestId('matters-search-submit').click();

    const pinBtn = page.getByTestId(`matter-pin-${oldPinnedMatter.id}`);
    await expect(pinBtn).toBeVisible();
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
    await pinBtn.click();
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');

    // Clear search and verify pinned tab shows count 1 and target row
    await page.getByTestId('matters-clear-filters').click();
    await page.getByTestId('matters-quick-tab-pinned').click();
    await expect(page.getByTestId('matters-quick-tab-pinned')).toContainText('(1)');
    await expect(page.getByTestId(`matter-row-${oldPinnedMatter.id}`)).toBeVisible();

    // Confirm browser storage never leaks pinned matter IDs
    const storageBeforeNav = await page.evaluate((targetId) => {
      const dump = (store: Storage) =>
        Object.keys(store)
          .map((k) => `${k}=${store.getItem(k) ?? ''}`)
          .join('\n');
      return {
        localHasId: dump(window.localStorage).includes(targetId),
        sessionHasId: dump(window.sessionStorage).includes(targetId),
      };
    }, oldPinnedMatter.id);
    expect(storageBeforeNav.localHasId).toBe(false);
    expect(storageBeforeNav.sessionHasId).toBe(false);

    // Navigate to Home via SPA <Link> (preserving actor-scoped in-memory pin state)
    await page.getByTestId('desktop-nav').getByTestId('nav-link-home').click();
    await expect(page).toHaveURL(/\/$/);
    const home = page.getByTestId('dashboard-home');
    await expect(home).toBeVisible();

    await page.getByTestId('home-matters-tab-pinned').click();
    await expect(page.getByTestId('home-matters-tab-pinned')).toContainText('(1)');
    await expect(home).toContainText(pinnedFileCode);

    // Unpin on Home and verify count drops to (0)
    await home.getByRole('button', { name: `إلغاء تثبيت ${oldPinnedMatter.title}` }).click();
    await expect(page.getByTestId('home-matters-tab-pinned')).toContainText('(0)');
    await expect(home).not.toContainText(pinnedFileCode);
  } finally {
    await cleanupFilterSeed(seed);
  }
});

test('D2-R2-R07a: 51 pinned matters paginate completely ([20, 20, 11]), handle batch errors/races, and sync to Home without storage leaks', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const runId = `d2r2-r07a-${randomUUID().slice(0, 6)}`;
  const { seed } = await seedLongFilterData(runId);
  const prisma = getPrismaClient();

  try {
    // seedLongFilterData creates 2 active matters; add 53 more => 55 active matters (20 + 20 + 15)
    const extraCount = 53;
    const baseTime = Date.now();
    await prisma.matter.createMany({
      data: Array.from({ length: extraCount }, (_, idx) => {
        const i = idx + 1;
        return {
          fileCode: `R07A-${runId}-${String(i).padStart(2, '0')}`,
          title: `ملف تثبيت متسلسل ${String(i).padStart(2, '0')} ${runId}`,
          kind: 'LITIGATION' as const,
          status: 'ACTIVE' as const,
          updatedAt: new Date(baseTime - (extraCount - i) * 1000),
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        };
      }),
    });
    const createdExtras = await prisma.matter.findMany({
      where: { fileCode: { startsWith: `R07A-${runId}-` } },
      select: { id: true, fileCode: true },
    });
    seed.matterIds.push(...createdExtras.map((m) => m.id));
    const fileCodeById = new Map(createdExtras.map((m) => [m.id, m.fileCode]));

    const waitForMattersPost = async (action: () => Promise<void>) => {
      const responsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === '/matters' &&
          res.status() === 200,
      );
      await action();
      await responsePromise;
    };

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/matters');
    await expectShellReady(page);

    // Pin 51 distinct matters across 3 pages WITHOUT opening any matter details
    const pinnedIds: string[] = [];
    for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
      const visiblePinButtons = page.locator('table tbody button[data-testid^="matter-pin-"]');
      await expect(visiblePinButtons.first()).toBeVisible();
      const btnCount = await visiblePinButtons.count();
      const targetOnPage = Math.min(btnCount, 51 - pinnedIds.length);
      for (let i = 0; i < targetOnPage; i += 1) {
        const btn = visiblePinButtons.nth(i);
        const testId = await btn.getAttribute('data-testid');
        const id = testId!.replace('matter-pin-', '');
        await btn.click();
        await expect(btn).toHaveAttribute('aria-pressed', 'true');
        pinnedIds.push(id);
      }
      if (pinnedIds.length < 51) {
        await waitForMattersPost(() => page.getByTestId('next-page-button').click());
      }
    }
    expect(pinnedIds).toHaveLength(51);
    expect(new Set(pinnedIds).size).toBe(51);
    const fiftyFirstId = pinnedIds[50];
    const fiftyFirstFileCode =
      fileCodeById.get(fiftyFirstId) ??
      (await prisma.matter.findUniqueOrThrow({ where: { id: fiftyFirstId }, select: { fileCode: true } })).fileCode;

    // Switch to Pinned tab and walk all pages
    const pinnedTab = page.getByTestId('matters-quick-tab-pinned');
    await pinnedTab.click();
    await expect(pinnedTab).toContainText('(51)');
    await expect(page.getByTestId('matters-table')).toBeVisible();
    await expect(page.getByTestId('matters-total-count')).toContainText('51');

    const perPageCounts: number[] = [];
    const observedIds: string[] = [];
    for (let p = 1; p <= 3; p += 1) {
      const rows = page.locator('table tbody tr[data-testid^="matter-row-"]');
      await expect(rows.first()).toBeVisible();
      const count = await rows.count();
      perPageCounts.push(count);
      for (let i = 0; i < count; i += 1) {
        const testId = await rows.nth(i).getAttribute('data-testid');
        observedIds.push(testId!.replace('matter-row-', ''));
      }
      if (p < 3) {
        await page.getByTestId('next-page-button').click();
      }
    }
    expect(perPageCounts).toEqual([20, 20, 11]);
    expect(new Set(observedIds).size).toBe(51);
    expect(new Set(observedIds)).toEqual(new Set(pinnedIds));

    // Unpin 51st item on page 3 => count drops to 50 and row disappears
    const fiftyFirstRow = page.getByTestId(`matter-row-${fiftyFirstId}`);
    await expect(fiftyFirstRow).toBeVisible();
    await page.getByTestId(`matter-pin-${fiftyFirstId}`).click();
    await expect(pinnedTab).toContainText('(50)');
    await expect(fiftyFirstRow).toHaveCount(0);

    // Search inside active tab to re-pin 51st item => count returns to 51
    await page.getByTestId('matters-quick-tab-active').click();
    await page.getByTestId('matters-search-input').fill(fiftyFirstFileCode);
    await waitForMattersPost(() => page.getByTestId('matters-search-submit').click());
    const rePinBtn = page.getByTestId(`matter-pin-${fiftyFirstId}`);
    await expect(rePinBtn).toHaveAttribute('aria-pressed', 'false');
    await rePinBtn.click();
    await expect(rePinBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(pinnedTab).toContainText('(51)');

    // Search inside pinned tab and clear
    await pinnedTab.click();
    await expect(page.getByTestId(`matter-row-${fiftyFirstId}`)).toBeVisible();
    await expect(page.getByTestId('matters-total-count')).toContainText('1');
    await waitForMattersPost(() => page.getByTestId('matters-clear-filters').click());
    await expect(page.getByTestId('matters-total-count')).toContainText('51');

    // Fail the 2nd pinned batch POST containing the 51st ID -> actionable error UI (never silently showing 50)
    await page.getByTestId('matters-quick-tab-active').click();
    let failedSecondBatch = false;
    await page.route('**/matters**', async (route) => {
      const req = route.request();
      if (
        !failedSecondBatch &&
        req.method() === 'POST' &&
        (req.postData() ?? '').includes(fiftyFirstId)
      ) {
        failedSecondBatch = true;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    try {
      await pinnedTab.click();
      const errorBox = page.getByTestId('error-container');
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toContainText('تعذر تحميل ملفات القضايا');
      await page.unroute('**/matters**');
      await page.getByTestId('error-retry-button').click();
      await expect(errorBox).toBeHidden();
      await expect(page.getByTestId('matters-total-count')).toContainText('51');
    } finally {
      await page.unroute('**/matters**').catch(() => undefined);
    }

    // Delayed batch + unpin during delay: unpinned item must NOT be revived.
    // Record raceTargetId (pinnedIds[0]) in session recentMatters via SPA navigation so
    // the "recent" tab exposes its pin toggle synchronously without queueing another Server Action.
    const raceTargetId = pinnedIds[0];
    await waitForMattersPost(() => page.getByTestId('matters-quick-tab-active').click());
    if (await page.getByTestId('matters-clear-filters').isVisible()) {
      await waitForMattersPost(() => page.getByTestId('matters-clear-filters').click());
    }
    await expect(page.getByTestId(`view-matter-${raceTargetId}`)).toBeVisible();
    await page.getByTestId(`view-matter-${raceTargetId}`).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${raceTargetId}$`));
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    await page.getByTestId('desktop-nav').getByTestId('nav-link-matters').click();
    await expect(page).toHaveURL(/\/matters$/);
    await expect(pinnedTab).toContainText('(51)');
    const recentTab = page.getByTestId('matters-quick-tab-recent');
    await expect(recentTab).toContainText('(1)');

    let resolveDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>((resolve) => {
      resolveDelayedStarted = resolve;
    });
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    let heldOnce = false;
    await page.route('**/matters**', async (route) => {
      const req = route.request();
      if (!heldOnce && req.method() === 'POST' && (req.postData() ?? '').includes(raceTargetId)) {
        heldOnce = true;
        resolveDelayedStarted();
        await delayedGate;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await pinnedTab.click();
      await delayedStarted;
      await recentTab.click();
      const recentPanel = page.getByTestId('matters-recent-panel');
      await expect(recentPanel).toBeVisible();
      const recentPinBtn = recentPanel.locator('button[aria-pressed]').first();
      await expect(recentPinBtn).toHaveAttribute('aria-pressed', 'true');
      await recentPinBtn.click();
      await expect(recentPinBtn).toHaveAttribute('aria-pressed', 'false');
      await expect(pinnedTab).toContainText('(50)');

      releaseDelayed();
      await page.unroute('**/matters**');

      await pinnedTab.click();
      await expect(pinnedTab).toContainText('(50)');
      await expect(page.getByTestId('matters-total-count')).toContainText('50');
      await expect(page.getByTestId(`matter-row-${raceTargetId}`)).toHaveCount(0);

      // Re-pin via recent tab so Home receives all 51 (fiftyFirstId remains outside recent/top-12)
      await recentTab.click();
      await recentPanel.locator('button[aria-pressed]').first().click();
      await expect(pinnedTab).toContainText('(51)');
    } finally {
      releaseDelayed();
      await page.unroute('**/matters**').catch(() => undefined);
    }

    // Verify zero localStorage/sessionStorage leaks across all 51 pinned IDs
    const leaked = await page.evaluate((ids) => {
      const dump = (store: Storage) =>
        Object.keys(store)
          .map((k) => `${k}=${store.getItem(k) ?? ''}`)
          .join('\n');
      const localDump = dump(window.localStorage);
      const sessionDump = dump(window.sessionStorage);
      return ids.some((id) => localDump.includes(id) || sessionDump.includes(id));
    }, pinnedIds);
    expect(leaked).toBe(false);

    // Navigate to Home via SPA <Link> and verify failed batch error + retry + all 51 rendered
    let homeBatchFailed = false;
    await page.route('**/', async (route) => {
      const req = route.request();
      const postData = req.postData() ?? '';
      if (
        !homeBatchFailed &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/' &&
        Boolean(req.headers()['next-action']) &&
        pinnedIds.some((id) => postData.includes(id))
      ) {
        homeBatchFailed = true;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    try {
      await page.getByTestId('desktop-nav').getByTestId('nav-link-home').click();
      await expect(page).toHaveURL(/\/$/);
      const homePinnedTab = page.getByTestId('home-matters-tab-pinned');
      await homePinnedTab.click();
      const homeError = page
        .getByTestId('home-pinned-error')
        .or(page.locator('#home-matters-tabpanel [role="alert"]'));
      await expect(homeError).toBeVisible();
      await page.unroute('**/');
      const homeRetry = page
        .getByTestId('home-pinned-retry-button')
        .or(page.locator('#home-matters-tabpanel').getByRole('button', { name: /إعادة المحاولة/ }));
      await homeRetry.click();
      await expect(homePinnedTab).toContainText('(51)');
      await expect(page.getByTestId(`home-pinned-matter-${fiftyFirstId}`)).toBeVisible();
    } finally {
      await page.unroute('**/').catch(() => undefined);
    }
  } finally {
    await cleanupFilterSeed(seed);
  }
});

test('D2-R3-R07b: Home refresh revalidates older pinned matter metadata outside the recent 12-row slice and guards races and failures', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const runId = `d2r3-r07b-${randomUUID().slice(0, 6)}`;
  const { seed, matter: seedMatter1, otherMatter: seedMatter2 } = await seedLongFilterData(runId);
  const prisma = getPrismaClient();

  try {
    // seedLongFilterData creates 2 active matters; add 49 more => 51 active matters (20 + 20 + 11)
    // Set both createdAt and updatedAt deterministically so ordering is identical on /matters and Home.
    const extraCount = 49;
    const baseTime = Date.now() - 60_000;
    await prisma.$transaction([
      prisma.matter.update({
        where: { id: seedMatter1.id },
        data: { createdAt: new Date(baseTime + 20_000), updatedAt: new Date(baseTime + 20_000) },
      }),
      prisma.matter.update({
        where: { id: seedMatter2.id },
        data: { createdAt: new Date(baseTime + 10_000), updatedAt: new Date(baseTime + 10_000) },
      }),
    ]);
    await prisma.matter.createMany({
      data: Array.from({ length: extraCount }, (_, idx) => {
        const i = idx + 1;
        const ts = new Date(baseTime - i * 1000);
        return {
          fileCode: `R07B-${runId}-${String(i).padStart(2, '0')}`,
          title: `ملف مثبت قديم ${String(i).padStart(2, '0')} ${runId}`,
          kind: 'LITIGATION' as const,
          status: 'ACTIVE' as const,
          createdAt: ts,
          updatedAt: ts,
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        };
      }),
    });
    const createdExtras = await prisma.matter.findMany({
      where: { fileCode: { startsWith: `R07B-${runId}-` } },
      select: { id: true, title: true },
    });
    seed.matterIds.push(...createdExtras.map((m) => m.id));

    const waitForMattersPost = async (action: () => Promise<void>) => {
      const responsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === '/matters' &&
          res.status() === 200,
      );
      await action();
      await responsePromise;
    };

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/matters');
    await expectShellReady(page);

    // Pin all 51 matters across 3 pages WITHOUT opening any matter details
    const pinnedIds: string[] = [];
    for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
      const visiblePinButtons = page.locator('table tbody button[data-testid^="matter-pin-"]');
      await expect(visiblePinButtons.first()).toBeVisible();
      const btnCount = await visiblePinButtons.count();
      const targetOnPage = Math.min(btnCount, 51 - pinnedIds.length);
      for (let i = 0; i < targetOnPage; i += 1) {
        const btn = visiblePinButtons.nth(i);
        const testId = await btn.getAttribute('data-testid');
        const id = testId!.replace('matter-pin-', '');
        await btn.click();
        await expect(btn).toHaveAttribute('aria-pressed', 'true');
        pinnedIds.push(id);
      }
      if (pinnedIds.length < 51) {
        await waitForMattersPost(() => page.getByTestId('next-page-button').click());
      }
    }
    expect(pinnedIds).toHaveLength(51);
    expect(new Set(pinnedIds).size).toBe(51);

    const targetId = pinnedIds[50];
    const archiveTargetId = pinnedIds[49];
    const deleteTargetId = pinnedIds[48];
    const targetInitial = await prisma.matter.findUniqueOrThrow({
      where: { id: targetId },
      select: { title: true, fileCode: true },
    });

    // Track POST / Server Action bodies to verify bounded batches (<= 50 IDs, no 1-per-row loop)
    const homeActionBatches: Array<{ idCount: number; postData: string }> = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/' &&
        Boolean(req.headers()['next-action'])
      ) {
        const postData = req.postData() ?? '';
        const idCount = pinnedIds.filter((id) => postData.includes(id)).length;
        if (idCount > 0) {
          homeActionBatches.push({ idCount, postData });
        }
      }
    });

    // Navigate to Home via SPA <Link> and open Pinned tab
    await page.getByTestId('desktop-nav').getByTestId('nav-link-home').click();
    await expect(page).toHaveURL(/\/$/);
    const homePinnedTab = page.getByTestId('home-matters-tab-pinned');
    await homePinnedTab.click();
    await expect(homePinnedTab).toContainText('(51)');
    const pinnedRows = page.locator('[data-testid^="home-pinned-matter-"]');
    await expect(pinnedRows).toHaveCount(51);

    const getRenderedPinnedOrder = () =>
      pinnedRows.evaluateAll((els) =>
        els.map((el) => (el.getAttribute('data-testid') ?? '').replace('home-pinned-matter-', '')),
      );
    const initialOrder = await getRenderedPinnedOrder();
    expect(initialOrder).toHaveLength(51);
    await expect(page.getByTestId(`home-pinned-matter-${targetId}`)).toContainText(targetInitial.title);

    // Every initial batch POST carries <= 50 pinned IDs, and targetId MUST have been fetched in initial batch
    for (const batch of homeActionBatches) {
      expect(batch.idCount).toBeLessThanOrEqual(50);
    }
    expect(
      homeActionBatches.some((batch) => batch.postData.includes(targetId)),
      `Expected oldest pinned matter ${targetId} to be fetched in initial Home pinned batch (outside top-12 recent)`,
    ).toBe(true);

    // Update targetId metadata AND insert 15 newer active matters so targetId is strictly outside top-12 recent
    const correctedTitle = `CORRECTED-51-${runId}`;
    await prisma.matter.update({
      where: { id: targetId },
      data: {
        title: correctedTitle,
        updatedAt: new Date(baseTime - 90_000),
      },
    });
    const newerTime = Date.now() + 60_000;
    await prisma.matter.createMany({
      data: Array.from({ length: 15 }, (_, idx) => ({
        fileCode: `R07B-NEW-${runId}-${String(idx + 1).padStart(2, '0')}`,
        title: `ملف أحدث ${String(idx + 1).padStart(2, '0')} ${runId}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        updatedAt: new Date(newerTime + idx * 1000),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      })),
    });
    const newerCreated = await prisma.matter.findMany({
      where: { fileCode: { startsWith: `R07B-NEW-${runId}-` } },
      select: { id: true },
    });
    seed.matterIds.push(...newerCreated.map((m) => m.id));

    const batchCountBeforeRefresh = homeActionBatches.length;
    let lastRecentIds: string[] = [];
    const onHomeResponse = async (res: { url: () => string; request: () => { method: () => string }; status: () => number; json: () => Promise<unknown> }) => {
      if (
        res.request().method() === 'GET' &&
        res.url().includes('/api/home') &&
        !res.url().includes('print-tasks') &&
        res.status() === 200
      ) {
        const body = (await res.json().catch(() => null)) as {
          success?: boolean;
          data?: { recentActiveMatters?: Array<{ id: string }> };
        } | null;
        if (body?.success && Array.isArray(body.data?.recentActiveMatters)) {
          lastRecentIds = body.data.recentActiveMatters.map((m) => m.id);
        }
      }
    };
    page.on('response', onHomeResponse);

    const refreshHome = async () => {
      const resPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/home') &&
          !res.url().includes('print-tasks') &&
          res.request().method() === 'GET' &&
          res.status() === 200,
      );
      await page.getByTestId('home-refresh-button').click();
      await resPromise;
    };

    try {
      await refreshHome();
      await expect.poll(() => lastRecentIds.length).toBe(12);
      expect(lastRecentIds).not.toContain(targetId);

      // Revalidation must show corrected title without reload, route change, or unpin/re-pin
      const targetRow = page.getByTestId(`home-pinned-matter-${targetId}`);
      await expect(targetRow).toContainText(correctedTitle);
      await expect(targetRow).not.toContainText(targetInitial.title);
      await expect(pinnedRows).toHaveCount(51);
      expect(await getRenderedPinnedOrder()).toEqual(initialOrder);
      const dbReadback = await prisma.matter.findUniqueOrThrow({ where: { id: targetId }, select: { title: true } });
      expect(dbReadback.title).toBe(correctedTitle);

      const refreshBatches = homeActionBatches.slice(batchCountBeforeRefresh);
      expect(refreshBatches.length).toBeGreaterThan(0);
      expect(refreshBatches.length).toBeLessThan(10); // No 1-request-per-row loop
      for (const batch of refreshBatches) {
        expect(batch.idCount).toBeLessThanOrEqual(50);
      }
    } finally {
      page.off('response', onHomeResponse);
    }

    const waitTwoFrames = () =>
      page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );

    const waitBounded = async (promise: Promise<void>, label: string, timeoutMs = 15_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    // Delayed-response race 1: Fetch REAL stale batch (STALE-51) from server, hold forwarding while Refresh B
    // runs /api/home (invalidating Refresh A via pinnedSeqRef), then forward the real STALE-51 response.
    // Proves STALE-51 is never rendered (even transiently) and Refresh B settles on FRESH-51.
    const staleTitle = `STALE-51-${runId}`;
    const freshTitle = `FRESH-51-${runId}`;
    await prisma.matter.update({ where: { id: targetId }, data: { title: staleTitle } });

    let capturedStaleBody = '';
    let resolveStaleCaptured!: () => void;
    const staleCaptured = new Promise<void>((resolve) => {
      resolveStaleCaptured = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let heldStaleOnce = false;
    await page.route('**/', async (route) => {
      const req = route.request();
      const postData = req.postData() ?? '';
      if (
        !heldStaleOnce &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/' &&
        Boolean(req.headers()['next-action']) &&
        postData.includes(targetId)
      ) {
        heldStaleOnce = true;
        const realStaleRes = await route.fetch();
        capturedStaleBody = await realStaleRes.text();
        resolveStaleCaptured();
        await staleGate;
        await route.fulfill({ response: realStaleRes }).catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await refreshHome();
      await waitBounded(staleCaptured, 'captured real STALE-51 pinned batch response');
      expect(capturedStaleBody).toContain(staleTitle);

      await prisma.matter.update({ where: { id: targetId }, data: { title: freshTitle } });
      await page.evaluate((tid) => {
        const w = window as unknown as { __r07bObservedTexts?: string[]; __r07bObserver?: MutationObserver };
        const el = document.querySelector(`[data-testid="home-pinned-matter-${tid}"]`);
        w.__r07bObservedTexts = el ? [el.textContent ?? ''] : [];
        w.__r07bObserver?.disconnect();
        const obs = new MutationObserver(() => {
          const cur = document.querySelector(`[data-testid="home-pinned-matter-${tid}"]`);
          if (cur) w.__r07bObservedTexts!.push(cur.textContent ?? '');
        });
        obs.observe(document.getElementById('home-matters-tabpanel') ?? document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        w.__r07bObserver = obs;
      }, targetId);

      // Refresh B finishes /api/home (incrementing pinnedRefreshNonce & cancelling Refresh A's sequence)
      // before the held real STALE-51 response is forwarded.
      await refreshHome();
      releaseStale();

      const targetRow = page.getByTestId(`home-pinned-matter-${targetId}`);
      await expect(targetRow).toContainText(freshTitle);
      await waitTwoFrames();

      const observedTexts = await page.evaluate(() => {
        const w = window as unknown as { __r07bObservedTexts?: string[]; __r07bObserver?: MutationObserver };
        w.__r07bObserver?.disconnect();
        return w.__r07bObservedTexts ?? [];
      });
      expect(observedTexts.length).toBeGreaterThan(0);
      expect(observedTexts.every((t) => !t.includes(staleTitle))).toBe(true);
      await expect(targetRow).toContainText(freshTitle);
      await expect(targetRow).not.toContainText(staleTitle);
    } finally {
      releaseStale();
      await page.unroute('**/').catch(() => undefined);
    }

    // Failed batch + retry -> home-pinned-error visible, retry recovers all 51 with FRESH-51
    let failOnce = true;
    await page.route('**/', async (route) => {
      const req = route.request();
      const postData = req.postData() ?? '';
      if (
        failOnce &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/' &&
        Boolean(req.headers()['next-action']) &&
        postData.includes(targetId)
      ) {
        failOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await refreshHome();
      const errorBox = page.getByTestId('home-pinned-error');
      await expect(errorBox).toBeVisible();
      await page.unroute('**/');
      await page.getByTestId('home-pinned-retry-button').click();
      await expect(errorBox).toBeHidden();
      await expect(pinnedRows).toHaveCount(51);
      await expect(page.getByTestId(`home-pinned-matter-${targetId}`)).toContainText(freshTitle);
    } finally {
      await page.unroute('**/').catch(() => undefined);
    }

    // Delayed-response race 2: Capture REAL refresh batch containing targetId, unpin targetId while held,
    // then forward real response -> targetId must NEVER reappear (even transiently) and count stays 50.
    let capturedUnpinBody = '';
    let resolveUnpinRaceCaptured!: () => void;
    const unpinRaceCaptured = new Promise<void>((resolve) => {
      resolveUnpinRaceCaptured = resolve;
    });
    let releaseUnpinRace!: () => void;
    const unpinRaceGate = new Promise<void>((resolve) => {
      releaseUnpinRace = resolve;
    });
    let heldUnpinOnce = false;
    await page.route('**/', async (route) => {
      const req = route.request();
      const postData = req.postData() ?? '';
      if (
        !heldUnpinOnce &&
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/' &&
        Boolean(req.headers()['next-action']) &&
        postData.includes(targetId)
      ) {
        heldUnpinOnce = true;
        const realRes = await route.fetch();
        capturedUnpinBody = await realRes.text();
        resolveUnpinRaceCaptured();
        await unpinRaceGate;
        await route.fulfill({ response: realRes }).catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await refreshHome();
      await waitBounded(unpinRaceCaptured, 'captured real unpin-race pinned batch response');
      expect(capturedUnpinBody).toContain(targetId);

      await page.getByTestId(`home-pinned-matter-${targetId}`).getByRole('button').click();
      await expect(homePinnedTab).toContainText('(50)');
      await expect(page.getByTestId(`home-pinned-matter-${targetId}`)).toHaveCount(0);

      await page.evaluate((tid) => {
        const w = window as unknown as { __r07bReappeared?: boolean; __r07bReappearObs?: MutationObserver };
        w.__r07bReappeared = Boolean(document.querySelector(`[data-testid="home-pinned-matter-${tid}"]`));
        w.__r07bReappearObs?.disconnect();
        const obs = new MutationObserver(() => {
          if (document.querySelector(`[data-testid="home-pinned-matter-${tid}"]`)) {
            w.__r07bReappeared = true;
          }
        });
        obs.observe(document.getElementById('home-matters-tabpanel') ?? document.body, {
          childList: true,
          subtree: true,
        });
        w.__r07bReappearObs = obs;
      }, targetId);

      releaseUnpinRace();
      await waitTwoFrames();

      const reappeared = await page.evaluate(() => {
        const w = window as unknown as { __r07bReappeared?: boolean; __r07bReappearObs?: MutationObserver };
        w.__r07bReappearObs?.disconnect();
        return Boolean(w.__r07bReappeared);
      });
      expect(reappeared).toBe(false);
      await expect(homePinnedTab).toContainText('(50)');
      await expect(pinnedRows).toHaveCount(50);
      await expect(page.getByTestId(`home-pinned-matter-${targetId}`)).toHaveCount(0);
    } finally {
      releaseUnpinRace();
      await page.unroute('**/').catch(() => undefined);
    }

    // Archive vs deletion policy: archived remains visible; deleted row is removed cleanly
    await prisma.matter.update({
      where: { id: archiveTargetId },
      data: { status: 'ARCHIVED', archivedAt: new Date() },
    });
    await refreshHome();
    await expect(page.getByTestId(`home-pinned-matter-${archiveTargetId}`)).toBeVisible();
    await expect(pinnedRows).toHaveCount(50);

    await cleanupMatterFixtures(prisma, [deleteTargetId]);
    seed.matterIds = seed.matterIds.filter((id) => id !== deleteTargetId);
    await refreshHome();
    await expect(page.getByTestId(`home-pinned-matter-${deleteTargetId}`)).toHaveCount(0);
    await expect(pinnedRows).toHaveCount(49);

    // Session-end clearing & zero storage leaks
    await page.evaluate(() => {
      window.dispatchEvent(new Event('lawoffice:session-ended'));
    });
    await expect(pinnedRows).toHaveCount(0);

    const leaked = await page.evaluate((ids) => {
      const dump = (store: Storage) =>
        Object.keys(store)
          .map((k) => `${k}=${store.getItem(k) ?? ''}`)
          .join('\n');
      const localDump = dump(window.localStorage);
      const sessionDump = dump(window.sessionStorage);
      return ids.some((id) => localDump.includes(id) || sessionDump.includes(id));
    }, pinnedIds);
    expect(leaked).toBe(false);
  } finally {
    await cleanupFilterSeed(seed);
  }
});
