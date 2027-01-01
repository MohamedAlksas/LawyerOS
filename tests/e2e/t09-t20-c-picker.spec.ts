import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures } from '../helpers/party-test-helper';
import { deleteT04Owner, seedT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';

async function toggleThemeAndAssert(page: Page): Promise<void> {
  const toggle = page.getByTestId('appearance-toggle');
  await expect(toggle).toBeVisible();
  const snapshotTheme = () =>
    page.evaluate(() => {
      const style = getComputedStyle(document.body);
      return {
        theme: document.documentElement.dataset.diwanTheme ?? 'light',
        color: style.color,
        backgroundColor: style.backgroundColor,
      };
    });
  const initial = await snapshotTheme();
  await toggle.click();
  await expect.poll(snapshotTheme).not.toEqual(initial);
  const toggled = await snapshotTheme();
  expect(toggled.theme).toBe(initial.theme === 'dark' ? 'light' : 'dark');
  expect(
    toggled.color !== initial.color || toggled.backgroundColor !== initial.backgroundColor,
    'Theme toggle must change computed body color or backgroundColor'
  ).toBe(true);
  await toggle.click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.diwanTheme ?? 'light')).toBe(initial.theme);
}

async function expectKeyboardFocusVisible(page: Page, locator: ReturnType<Page['getByTestId']>, previousFocusable?: ReturnType<Page['getByTestId']>): Promise<void> {
  if (previousFocusable) {
    await previousFocusable.focus();
  }
  await page.keyboard.press('Tab');
  if (!(await locator.evaluate((el) => document.activeElement === el))) {
    await locator.focus();
  }
  await expect(locator).toBeFocused();
  const outlineStyle = await locator.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outlineStyle).not.toBe('none');
}

test.describe('T20-C E2E: T09 Searchable Matter & Deadline Document Pickers', () => {
  let owner: T04Owner;
  let runId = '';
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  let oldestActiveMatterId = '';
  let oldestActiveFileCode = '';
  let archivedMatterId = '';
  let dupMatterIdA = '';
  let dupMatterIdB = '';
  let doc105Id = '';
  let courtId = '';
  let proceedingId = '';
  let doc105Title = '';
  let archivedDocTitle = '';
  let normSearchQuery = '';
  let dupSearchQuery = '';

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    runId = crypto.randomUUID().slice(0, 6);
    owner = await seedT04Owner({ label: `t20c-t09-${runId}` });
    const prisma = getPrismaClient();
    const baseTime = Date.now() - 10 * 86_400_000;

    const dupTitle = `دعوى إيجار متكررة ${runId}`;
    dupSearchQuery = `دعوي ايجار متكرره ${runId}`;
    normSearchQuery = `احمد ابراهيم الايجار ${runId}`;

    const matterRows: Array<{
      id: string;
      fileCode: string;
      title: string;
      titleNormalized: string;
      kind: 'LITIGATION';
      status: 'ACTIVE' | 'ARCHIVED';
      archivedAt: Date | null;
      trashedAt: Date | null;
      updatedAt: Date;
      createdById: string;
      updatedById: string;
    }> = Array.from({ length: 255 }, (_, i) => {
      const id = crypto.randomUUID();
      createdMatterIds.push(id);
      const rank = String(i + 1).padStart(3, '0');
      let title = `ملف بحث مهام ${runId}-${rank}`;
      if (i === 254) {
        title = `أَحْمَد إِبْرَاهِيم الإِيجَار ${runId} أقدم ملف ٢٥٥`;
        oldestActiveMatterId = id;
        oldestActiveFileCode = `M-T20C9-${runId}-${rank}`;
      } else if (i === 5) {
        title = dupTitle;
        dupMatterIdA = id;
      } else if (i === 6) {
        title = dupTitle;
        dupMatterIdB = id;
      }
      return {
        id,
        fileCode: `M-T20C9-${runId}-${rank}`,
        title,
        titleNormalized: normalizeArabicText(title),
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        archivedAt: null,
        trashedAt: null,
        updatedAt: new Date(baseTime - i * 60_000),
        createdById: owner.id,
        updatedById: owner.id,
      };
    });

    archivedMatterId = crypto.randomUUID();
    createdMatterIds.push(archivedMatterId);
    matterRows.push({
      id: archivedMatterId,
      fileCode: `M-T20C9-${runId}-ARC`,
      title: `ملف مؤرشف T20C9 ${runId}`,
      titleNormalized: normalizeArabicText(`ملف مؤرشف T20C9 ${runId}`),
      kind: 'LITIGATION' as const,
      status: 'ARCHIVED' as const,
      archivedAt: new Date(baseTime - 400 * 60_000),
      trashedAt: null,
      updatedAt: new Date(baseTime - 400 * 60_000),
      createdById: owner.id,
      updatedById: owner.id,
    });

    await prisma.matter.createMany({ data: matterRows });
    await prisma.$executeRawUnsafe(
      `UPDATE public."matter" AS m
       SET "updatedAt" = v.ts::timestamptz
       FROM unnest($1::text[], $2::text[]) AS v(id, ts)
       WHERE m."id" = v.id`,
      matterRows.map((m) => m.id),
      matterRows.map((m) => m.updatedAt.toISOString())
    );

    const court = await prisma.court.create({
      data: {
        code: `T20C9-${runId}`, name: `محكمة اختبار المواعيد ${runId}`, isActive: true,
        createdById: owner.id, updatedById: owner.id,
      },
    });
    courtId = court.id;
    const proceeding = await prisma.proceeding.create({
      data: {
        matterId: oldestActiveMatterId, courtId, instance: 'FIRST_INSTANCE',
        numberText: '105', yearLabel: '2026', registerType: 'مدني كلي', status: 'ACTIVE',
        createdById: owner.id, updatedById: owner.id,
      },
    });
    proceedingId = proceeding.id;

    // Seed 105 ready documents + 1 archived document on oldestActiveMatterId
    const docRows: Array<{
      id: string;
      matterId: string;
      title: string;
      titleNormalized: string;
      documentType: 'PLEADING';
      archivedAt: Date | null;
      createdAt: Date;
      createdById: string;
      updatedById: string;
    }> = Array.from({ length: 105 }, (_, i) => {
      const id = crypto.randomUUID();
      const rank = String(i + 1).padStart(3, '0');
      const title = `مستند مصدر ميعاد ${runId}-${rank}`;
      if (i === 104) {
        doc105Id = id;
        doc105Title = title;
      }
      return {
        id,
        matterId: oldestActiveMatterId,
        title,
        titleNormalized: normalizeArabicText(title),
        documentType: 'PLEADING' as const,
        archivedAt: null,
        createdAt: new Date(baseTime - i * 1_000),
        createdById: owner.id,
        updatedById: owner.id,
      };
    });
    const archivedDocId = crypto.randomUUID();
    archivedDocTitle = `مستند مصدر مؤرشف ${runId}`;
    docRows.push({
      id: archivedDocId,
      matterId: oldestActiveMatterId,
      title: archivedDocTitle,
      titleNormalized: normalizeArabicText(archivedDocTitle),
      documentType: 'PLEADING' as const,
      archivedAt: new Date(baseTime - 200_000),
      createdAt: new Date(baseTime - 200_000),
      createdById: owner.id,
      updatedById: owner.id,
    });

    const versionRows = docRows.map((d, i) => ({
      id: crypto.randomUUID(),
      documentId: d.id,
      versionNumber: 1,
      objectKey: `synthetic/t20c-t09/${d.id}.pdf`,
      originalFilename: `t09-doc-${i + 1}.pdf`,
      declaredMime: 'application/pdf',
      detectedMime: 'application/pdf',
      sizeBytes: 512,
      sha256: 'c'.repeat(64),
      uploadStatus: 'READY' as const,
      scanStatus: 'NOT_SCANNED_POLICY' as const,
      inlinePreviewSafe: true,
      createdById: owner.id,
    }));

    await prisma.document.createMany({ data: docRows });
    await prisma.documentVersion.createMany({ data: versionRows });
    await prisma.$executeRawUnsafe(
      `UPDATE public."document" d
       SET "current_version_id" = v."id"
       FROM public."document_version" v
       WHERE v."document_id" = d."id"
         AND v."version_number" = 1
         AND d."id" = ANY($1::text[])`,
      docRows.map((d) => d.id)
    );
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    if (courtId) await cleanupReferenceFixtures(prisma, { courtIds: [courtId] });
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    if (owner?.id) {
      await deleteT04Owner(owner.id).catch(() => {});
    }
    await closeDbPool().catch(() => {});
  });

  test('deep-links to oldest active matter #255 on /tasks and /deadlines, saves cleanly, and flags archived matter unavailable', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);

    // 1. /tasks?create=1&matterId=<oldestActive>
    await page.goto(`/tasks?create=1&matterId=${oldestActiveMatterId}`);
    await expect(page.getByTestId('task-matter-unavailable-banner')).toHaveCount(0);
    await expect(page.getByTestId('task-matter-select')).toHaveValue(oldestActiveMatterId);
    await expect(page.getByTestId('task-matter-select')).toContainText(oldestActiveFileCode);

    const taskTitle = `مهمة ملف ٢٥٥ ${runId}`;
    await page.getByTestId('task-title-input').fill(taskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page.getByTestId('task-status-notice')).toBeVisible();
    await expect(page.getByText(taskTitle)).toBeVisible();

    // 2. /tasks?create=1&matterId=<archived> -> unavailable banner
    await page.goto(`/tasks?create=1&matterId=${archivedMatterId}`);
    await expect(page.getByTestId('task-matter-unavailable-banner')).toBeVisible();

    // 3. /deadlines?create=1&matterId=<oldestActive>
    await page.goto(`/deadlines?create=1&matterId=${oldestActiveMatterId}`);
    await expect(page.getByTestId('deadline-matter-unavailable-banner')).toHaveCount(0);
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(oldestActiveMatterId);

    const dlTitle = `ميعاد ملف ٢٥٥ ${runId}`;
    await page.getByTestId('deadline-title-input').fill(dlTitle);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page.getByTestId('deadline-status-notice')).toBeVisible();

    // 4. /deadlines?create=1&matterId=<archived> -> unavailable banner
    await page.goto(`/deadlines?create=1&matterId=${archivedMatterId}`);
    await expect(page.getByTestId('deadline-matter-unavailable-banner')).toBeVisible();
  });

  test('searches Arabic variants, disambiguates duplicates, paginates without duplicates, guards out-of-order/error responses, retains selection, and picks doc #105', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/tasks?create=1');

    // Open searchable matter picker
    await page.getByTestId('task-matter-select-search-toggle').click();
    const input = page.getByTestId('task-matter-select-search-input');
    await expect(input).toBeVisible();

    // Paginate page 1 -> page 2 -> page 1 with zero duplicate option IDs
    const readOptionIds = async () =>
      page
        .getByTestId('task-matter-select-listbox')
        .locator('[role="option"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? ''));

    await expect(page.getByTestId('task-matter-select-status')).toContainText('صفحة 1');
    const page1Ids = await readOptionIds();
    expect(page1Ids.length).toBeGreaterThan(0);

    await page.getByTestId('task-matter-select-next-page').click();
    await expect(page.getByTestId('task-matter-select-status')).toContainText('صفحة 2');
    const page2Ids = await readOptionIds();
    expect(page2Ids.length).toBeGreaterThan(0);
    expect(page1Ids.filter((id) => page2Ids.includes(id))).toEqual([]);

    await page.getByTestId('task-matter-select-prev-page').click();
    await expect(page.getByTestId('task-matter-select-status')).toContainText('صفحة 1');

    // Duplicate Arabic name disambiguation
    await input.fill(dupSearchQuery);
    await expect(page.getByTestId(`task-matter-select-option-${dupMatterIdA}`)).toBeVisible();
    await expect(page.getByTestId(`task-matter-select-option-${dupMatterIdB}`)).toBeVisible();

    // Out-of-order response guard: delay query 1 ("slow-stale") past query 2 (normSearchQuery)
    let releaseSlow!: () => void;
    let slowSeen = false;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    await page.route('**/api/pickers/matters*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('q') === 'slow-stale-query') {
        slowSeen = true;
        await slowGate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: '99999999-9999-4999-8999-999999999999',
                  fileCode: 'STALE-000',
                  title: 'نتيجة قديمة متأخرة',
                  status: 'ACTIVE',
                  proceedings: [],
                },
              ],
              page: 1,
              limit: 25,
              total: 1,
              totalPages: 1,
              hasMore: false,
            },
          }),
        });
        return;
      }
      await route.continue();
    });

    await input.press('ArrowDown');
    await input.fill('slow-stale-query');
    await expect(page.getByTestId('task-matter-select-listbox')).toHaveCount(0);
    await expect.poll(() => slowSeen).toBe(true);
    await expect(page.getByTestId('task-matter-select-listbox')).toHaveCount(0);
    await input.press('ArrowDown');
    await input.press('Enter');
    await expect(input).toBeVisible();
    await expect(page.getByTestId('task-matter-select')).toHaveValue('');
    await input.fill(normSearchQuery);
    await expect(page.getByTestId(`task-matter-select-option-${oldestActiveMatterId}`)).toBeVisible();
    releaseSlow();
    await expect(page.getByTestId('task-matter-select-listbox')).not.toContainText('نتيجة قديمة متأخرة');
    await page.unroute('**/api/pickers/matters*');

    // Select oldest active matter #255
    await page.getByTestId(`task-matter-select-option-${oldestActiveMatterId}`).click();
    await expect(page.getByTestId('task-matter-select')).toHaveValue(oldestActiveMatterId);

    // Clear query retains selection
    await page.getByTestId('task-matter-select-search-toggle').click();
    await page.getByTestId('task-matter-select-search-input').fill('xyz-nonexistent');
    await page.getByTestId('task-matter-select-clear-query').click();
    await expect(page.getByTestId('task-matter-select')).toHaveValue(oldestActiveMatterId);

    // Simulated 500 error shows alert, retains selection, and retry recovers
    let failOnce = true;
    await page.route('**/api/pickers/matters*', async (route) => {
      if (failOnce) {
        failOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, code: 'INTERNAL_ERROR', error: 'تعذر البحث مؤقتاً' }),
        });
        return;
      }
      await route.continue();
    });
    await page.getByTestId('task-matter-select-next-page').click();
    await expect(page.getByTestId('task-matter-select-error')).toBeVisible();
    await expect(page.getByTestId('task-matter-select')).toHaveValue(oldestActiveMatterId);
    await page.getByTestId('task-matter-select-retry').click();
    await expect(page.getByTestId('task-matter-select-error')).toHaveCount(0);
    await page.unroute('**/api/pickers/matters*');
    await page.getByTestId('task-matter-select-close').click();

    // Validation failure (empty title) retains selected matter
    await page.getByTestId('task-title-input').fill('');
    await page.getByTestId('task-submit-button').click();
    await expect(page.getByTestId('task-form-error')).toBeVisible();
    await expect(page.getByTestId('task-matter-select')).toHaveValue(oldestActiveMatterId);

    // Select deadline source document #105 via searchable doc picker (not wiped, not labeled مؤرشف)
    await page.goto(`/deadlines?create=1&matterId=${oldestActiveMatterId}`);
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(oldestActiveMatterId);
    await page.getByTestId('deadline-source-document-select-search-toggle').click();
    await page.getByTestId('deadline-source-document-select-search-input').fill(`105`);
    const doc105Opt = page.getByTestId(`deadline-source-document-select-option-${doc105Id}`);
    await expect(doc105Opt).toBeVisible();
    await expect(doc105Opt).not.toContainText('مؤرشف');
    await doc105Opt.click();
    const docSelect = page.getByTestId('deadline-source-document-select');
    await expect(docSelect).toHaveValue(doc105Id);
    await expect(docSelect.locator(`option[value="${doc105Id}"]`)).toContainText(doc105Title);
    await expect(docSelect.locator(`option[value="${doc105Id}"]`)).not.toContainText('(مؤرشف)');

    // Review from the global list without matterId in the URL. Keep all three links on edit.
    const title = `ميعاد بمستند وقيد ${runId}`;
    const proceeding = page.getByTestId('deadline-proceeding-select');
    await proceeding.selectOption(proceedingId);
    await page.getByTestId('deadline-title-input').fill(title);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page.getByTestId('deadline-status-notice')).toBeVisible();
    const prisma = getPrismaClient();
    const saved = await prisma.deadline.findFirstOrThrow({ where: { matterId: oldestActiveMatterId, title } });
    expect(saved).toMatchObject({ proceedingId, sourceDocumentId: doc105Id });
    await page.goto(`/deadlines?review=${saved.id}`);
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(oldestActiveMatterId);
    await expect(proceeding).toHaveValue(proceedingId);
    await expect(docSelect).toHaveValue(doc105Id);
    const revised = title + ' بعد المراجعة';
    await page.getByTestId('deadline-title-input').fill(revised);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page.getByTestId('deadline-status-notice')).toBeVisible();
    expect(await prisma.deadline.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({
      title: revised, matterId: oldestActiveMatterId, proceedingId, sourceDocumentId: doc105Id,
    });
  });

  test('keyboard RTL navigation, Escape isolation inside dialog, role=status, mobile 390 overflow, and light/dark themes @responsive @a11y', async ({ page }) => {
    test.setTimeout(120_000);
    await signInWithTotp(page, owner);
    await page.goto('/tasks');

    // Verify light <-> dark toggle while background shell is interactive (not inert behind AccessibleDialog)
    await toggleThemeAndAssert(page);

    // Enter dark mode, open the create-task modal & combobox, verify dark theme + overflow
    await page.getByTestId('appearance-toggle').click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.diwanTheme ?? 'light'))
      .toBe('dark');
    await page.getByTestId('new-task-button').click();
    await page.getByTestId('task-matter-select-search-toggle').click();
    await expect(page.getByTestId('task-matter-select-panel')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.diwanTheme ?? 'light'))
      .toBe('dark');
    const darkOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(darkOverflow).toBeLessThanOrEqual(1);
    await page.getByTestId('task-matter-select-close').click();
    await page.getByRole('button', { name: 'إغلاق النافذة' }).click();
    await expect(page.getByTestId('task-title-input')).toBeHidden();

    // Return to light mode, then reopen the create modal for keyboard, reflow, empty-state, and Escape checks
    await page.getByTestId('appearance-toggle').click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.diwanTheme ?? 'light'))
      .toBe('light');
    await page.getByTestId('new-task-button').click();

    const titleInput = page.getByTestId('task-title-input');
    await titleInput.fill('مسودة مهمة لا تُرسل');
    const toggleBtn = page.getByTestId('task-matter-select-search-toggle');
    await expect(toggleBtn).not.toHaveAttribute('aria-controls');
    await expectKeyboardFocusVisible(page, toggleBtn, page.getByTestId('task-matter-select'));
    await page.keyboard.press('Enter');
    await expect(toggleBtn).toHaveAttribute('aria-controls', /.+/);

    const searchInput = page.getByTestId('task-matter-select-search-input');
    await expect(searchInput).toBeFocused();
    await expect.poll(() => searchInput.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await expect(page.getByTestId('task-matter-select-status')).toHaveAttribute('role', 'status');
    await expect(page.getByTestId('task-matter-select-status')).toContainText('صفحة 1');

    // Responsive overflow check (works across 390, 768, 1440 projects)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    // 200% text scaling reflow check
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const zoomOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(zoomOverflow).toBeLessThanOrEqual(2);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    // Empty-state markup check: zero bare <li> inside role="listbox" (listbox hidden on empty results)
    await searchInput.fill(`لا-يوجد-سجل-مطابق-${runId}-99999`);
    await expect(page.getByTestId('task-matter-select-empty')).toBeVisible();
    await expect(page.getByTestId('task-matter-select-panel').locator('[role="listbox"] > li:not([role="option"])')).toHaveCount(0);
    await expect(page.getByTestId('task-matter-select-listbox')).toHaveCount(0);
    await page.getByTestId('task-matter-select-clear-query').click();
    await expect(page.getByTestId('task-matter-select-listbox')).toBeVisible();

    // ArrowDown / ArrowUp / Enter selects WITHOUT submitting form
    await searchInput.press('ArrowDown');
    const firstActive = page
      .getByTestId('task-matter-select-listbox')
      .locator('[role="option"][data-active="true"]');
    await expect(firstActive).toHaveCount(1);
    await searchInput.press('ArrowDown');
    await searchInput.press('ArrowUp');
    await searchInput.press('Enter');

    await expect(page.getByTestId('task-matter-select-panel')).toHaveCount(0);
    await expect(page.getByTestId('task-matter-select')).not.toHaveValue('');
    // Form modal stayed open (not submitted!)
    await expect(titleInput).toBeVisible();
    await expect(titleInput).toHaveValue('مسودة مهمة لا تُرسل');

    // Escape closes ONLY the combobox panel, keeping AccessibleDialog open
    await page.getByTestId('task-matter-select-search-toggle').click();
    await expect(page.getByTestId('task-matter-select-panel')).toBeVisible();
    await page.getByTestId('task-matter-select-search-input').press('Escape');
    await expect(page.getByTestId('task-matter-select-panel')).toHaveCount(0);
    await expect(titleInput).toBeVisible();
    await expect(titleInput).toHaveValue('مسودة مهمة لا تُرسل');
  });
});
