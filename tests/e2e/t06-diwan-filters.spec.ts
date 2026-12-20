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
