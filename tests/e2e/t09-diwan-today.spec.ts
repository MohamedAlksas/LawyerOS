import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { getCairoNowMinutes } from '@/components/productivity/diwan-today-helpers';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { formatCairoOffsetYmd } from '../helpers/cairo-test-date';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';

/**
 * T09 Diwan Today & Daily Journey Regression Suite.
 *
 * Uses T09 project tags (@responsive, plus untagged desktop tests) so
 * playwright.t09.config.ts discovers and executes every test cleanly.
 */

setupTestEncryptionKeys();

interface ScopedSeed {
  owner: T04Owner;
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
  paperLocationIds: string[];
}

async function createSeedOwner(label: string): Promise<ScopedSeed> {
  const owner = await seedT04Owner({ label });
  return {
    owner,
    matterIds: [],
    partyIds: [],
    courtIds: [],
    paperLocationIds: [],
  };
}

async function cleanupSeed(seed: ScopedSeed): Promise<void> {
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

test.afterAll(async () => {
  await closeDbPool();
});

test('Today renders zero hearings truthfully without false upcoming label @responsive', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-zero-${randomUUID().slice(0, 6)}`);
  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Intercept /api/today refresh to return a zero-item copy of the real server DTO
    await page.route('**/api/today*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body?.data?.agenda) {
        body.data.agenda.hearings = [];
        body.data.agenda.timedHearings = [];
        body.data.agenda.untimedHearings = [];
        body.data.agenda.draftDeadlines = [];
        body.data.agenda.confirmedDeadlines = [];
        body.data.agenda.overdueDeadlines = [];
        body.data.agenda.overdueTasks = [];
        body.data.agenda.datedTasks = [];
        body.data.agenda.undatedTasks = [];
        body.data.agenda.sameDayCourtConflicts = [];
      }
      await route.fulfill({ response, json: body });
    });

    await page.getByTestId('today-refresh-button').click();
    await expectNoPageOverflow(page);
    await expect(page.getByTestId('today-view')).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    await page.unroute('**/api/today*');
  } finally {
    await cleanupSeed(seed);
  }
});

test('Today renders timed, untimed, and conflict hearings with single IDs, BDI, and paper location', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-multi-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const todayDateObj = new Date(`${cairoToday}T00:00:00.000Z`);
  const nowMins = getCairoNowMinutes();
  const upcomingTime = nowMins < 23 * 60 + 50 ? '23:58' : '23:59';
  const pastTime = nowMins >= 60 ? '00:01' : '00:00';

  try {
    const court1 = await prisma.court.create({
      data: {
        name: `محكمة شمال القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const court2 = await prisma.court.create({
      data: {
        name: `محكمة جنوب الجيزة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court1.id, court2.id);

    const paperLoc = await prisma.storageLocation.create({
      data: {
        code: `SH-${runId}`,
        name: `دولاب القضايا المدنية رف ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.paperLocationIds.push(paperLoc.id);

    const longPartyName =
      `شركة النيل الذهبية للتجارة والمقاولات العامة والاستثمار العقاري المتحدة ${runId}`;
    const party = await prisma.party.create({
      data: {
        kind: 'ORGANIZATION',
        name: longPartyName,
        nameNormalized: longPartyName,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.partyIds.push(party.id);

    const matter1 = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-01`,
        title: `دعوى تعويض عقدي ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        paperLocationId: paperLoc.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
        parties: {
          create: {
            partyId: party.id,
            role: 'CLIENT',
            isPrimaryContact: true,
            createdById: seed.owner.id,
            updatedById: seed.owner.id,
          },
        },
      },
    });
    const matter2 = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-02`,
        title: `دعوى إخلاء مستعجلة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter1.id, matter2.id);

    const proc1 = await prisma.proceeding.create({
      data: {
        matterId: matter1.id,
        courtId: court1.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0045',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const proc2 = await prisma.proceeding.create({
      data: {
        matterId: matter2.id,
        courtId: court2.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0112',
        yearLabel: '2026',
        registerType: 'مستعجل',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hUpcoming = await prisma.hearing.create({
      data: {
        proceedingId: proc1.id,
        hearingDate: todayDateObj,
        hearingTime: upcomingTime,
        status: 'SCHEDULED',
        purpose: 'تقديم حافظة المستندات',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hPast = await prisma.hearing.create({
      data: {
        proceedingId: proc2.id,
        hearingDate: todayDateObj,
        hearingTime: pastTime,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hUntimed = await prisma.hearing.create({
      data: {
        proceedingId: proc1.id,
        hearingDate: todayDateObj,
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);
    await expectNoPageOverflow(page);

    // Every hearing renders EXACTLY ONCE across featured card + remaining list
    await expect(page.getByTestId(`agenda-item-hearing-${hUpcoming.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hPast.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hUntimed.id}`)).toHaveCount(1);

    if (nowMins < 23 * 60 + 58) {
      await expect(page.getByText('الجلسة القادمة')).toBeVisible();
    }

    // Untimed group
    await expect(page.getByTestId('agenda-unknown-time-group')).toBeVisible();

    // Long Arabic party name + paper location + LTR BDI leading-zero case number
    await expect(page.getByText(longPartyName).first()).toBeVisible();
    await expect(page.getByText(paperLoc.name).first()).toBeVisible();
    const caseBdi = page.locator('bdi[dir="ltr"]', { hasText: /0045\s*\/\s*2026/ }).first();
    await expect(caseBdi).toBeVisible();

    // Same-day court conflict alert
    await expect(page.getByText(/تنبيه تعارض جلسات في نفس اليوم/).first()).toBeVisible();
  } finally {
    await cleanupSeed(seed);
  }
});

test('Today with only untimed hearings omits false upcoming label', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-untimed-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();

  try {
    const court = await prisma.court.create({
      data: {
        name: `محكمة القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-03`,
        title: `ملف بدون وقت محدد ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0077',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hUntimed = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    await expect(page.getByTestId(`agenda-item-hearing-${hUntimed.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Saturday-first calendar navigator navigates to /agenda without fabricated event dots @responsive', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-cal-${randomUUID().slice(0, 6)}`);
  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    const nav = page.getByTestId('diwan-month-navigator');
    await expect(nav).toBeVisible();

    // First column header must be Saturday (سبت)
    const firstWeekday = nav.locator('.grid.grid-cols-7 > div').first();
    await expect(firstWeekday).toHaveText('سبت');

    // No fabricated dot indicators inside day links
    await expect(nav.locator('a .rounded-full')).toHaveCount(0);

    // Click today link and verify anchorDate navigation
    const todayLink = nav.locator('a[aria-current="date"]');
    const href = await todayLink.getAttribute('href');
    expect(href).toMatch(/^\/agenda\?view=day&anchorDate=\d{4}-\d{2}-\d{2}$/);
    await todayLink.click();
    await expect(page).toHaveURL(/\/agenda\?view=day&anchorDate=\d{4}-\d{2}-\d{2}/);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Today refresh succeeds and recovers from simulated refresh failure', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-refresh-${randomUUID().slice(0, 6)}`);
  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Simulate transient network failure on refresh
    await page.route('**/api/today*', async (route) => {
      await route.abort('failed');
    });
    await page.getByTestId('today-refresh-button').click();
    const errorAlert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await expect(errorAlert).toBeVisible();

    // Recover on retry
    await page.unroute('**/api/today*');
    const refreshOk = page.waitForResponse(
      (res) => res.url().includes('/api/today') && res.status() === 200
    );
    await page.getByTestId('today-refresh-button').click();
    await refreshOk;
    await expect(errorAlert).toHaveCount(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('End-to-end journey: Today -> Matter paper location -> Hearing result with successor -> Reload', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-e2e-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const nextDate = formatCairoOffsetYmd(14);

  try {
    const court = await prisma.court.create({
      data: {
        name: `محكمة استئناف القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court.id);

    const paperLoc = await prisma.storageLocation.create({
      data: {
        code: `LOC-${runId}`,
        name: `خزانة الاستئناف رف ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.paperLocationIds.push(paperLoc.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-04`,
        title: `قضية مسار اليوم الكامل ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        paperLocationId: paperLoc.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'APPEAL',
        numberText: '0099',
        yearLabel: '2026',
        registerType: 'استئناف مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hearing = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '23:58',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    const card = page.getByTestId(`agenda-item-hearing-${hearing.id}`);
    await expect(card).toBeVisible();
    await card.getByRole('link', { name: 'فتح الملف' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}`));
    await expect(page.getByText(paperLoc.name)).toBeVisible();

    await page.goto(`/hearings/${hearing.id}/result`);
    await page.getByLabel(/منطوق القرار|قرار المحكمة/i).fill('تأجيل للمذكرات الختامية');
    await page.getByRole('radio', { name: /يوجد موعد قادم/ }).locator('..').click();
    await page.getByTestId('next-hearing-date-input').fill(nextDate);
    await page.getByTestId('save-hearing-result-btn').click();
    await expect(page.getByTestId('save-success-banner')).toBeVisible();

    await page.reload();
    await expect(page.getByText('تأجيل للمذكرات الختامية')).toBeVisible();

    expect(await prisma.hearingResult.count({ where: { hearingId: hearing.id } })).toBe(1);
    expect(await prisma.hearingLink.count({ where: { fromHearingId: hearing.id } })).toBe(1);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Task completion & draft deadline stays unconfirmed until explicit review', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-task-dl-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const targetDueDate = formatCairoOffsetYmd(20);

  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-05`,
        title: `قضية المهام والمواعيد ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const task = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة مراجعة حافظة ${runId}`,
        dueDate: new Date(`${cairoToday}T00:00:00.000Z`),
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const draftDeadline = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `ميعاد استئناف حكم ${runId}`,
        status: 'DRAFT',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    const taskCard = page.getByTestId(`agenda-item-task-${task.id}`);
    await expect(taskCard).toBeVisible();
    await taskCard.getByRole('button', { name: 'تمت' }).click();

    await expect
      .poll(async () => (await prisma.task.findUnique({ where: { id: task.id } }))?.status)
      .toBe('DONE');

    // Draft deadline remains DRAFT after task completion
    expect((await prisma.deadline.findUnique({ where: { id: draftDeadline.id } }))?.status).toBe(
      'DRAFT'
    );

    const deadlineCard = page.getByTestId(`agenda-item-deadline-${draftDeadline.id}`);
    await expect(deadlineCard).toBeVisible();
    await deadlineCard.getByRole('link', { name: 'يحتاج مراجعة' }).click();
    await expect(page).toHaveURL(new RegExp(`/deadlines\\?review=${draftDeadline.id}`));

    await expect(page.getByTestId(`deadline-status-badge-${draftDeadline.id}`)).toHaveText(
      'مسودة تحتاج مراجعة'
    );

    await page.getByTestId('deadline-date-input').fill(targetDueDate);
    await page.getByTestId('deadline-source-input').fill('إعلان الحكم الحضوري');
    await page.getByTestId('deadline-basis-input').fill('المادة 227 مرافعات');
    await page.getByTestId('deadline-review-checkbox').check();
    await page.getByTestId('confirm-deadline-button').click();

    await expect
      .poll(async () => (await prisma.deadline.findUnique({ where: { id: draftDeadline.id } }))?.status)
      .toBe('CONFIRMED');
  } finally {
    await cleanupSeed(seed);
  }
});
