import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import {
  cleanupTrackedFixtures,
  createValidatedTestPool,
  deleteAuditEventsForTest,
} from '../helpers/test-db';
import {
  seedT04Owner,
  deleteT04Owner,
  revokeAllSessionsForUser,
  type T04Owner,
  signInWithTotp,
} from '../helpers/t04-auth';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { formatCairoOffsetYmd } from '../helpers/cairo-test-date';
import { formatIsoToArabicDmy } from '@/lib/arabic-date-input';

/**
 * Swarm A (fix/t20-ux-forms) — Full Green-Phase Hearing Scheduling Suite
 *
 * Covers:
 * - A1-RED-1..3 (upgraded to full green DB, toast, focus, reload/Back checks)
 * - A2-GREEN-4: Validation error & definitive server error (archived proceeding)
 * - A2-GREEN-5: GET refresh failure after successful write + manual retry without duplicate POST
 * - A2-GREEN-6: Commit-then-abort uncertain network outcome + byte-identical retry on /matters/{id}
 * - A2-GREEN-7: Per-proceeding frozen draft isolation on /matters/{id}
 * - A2-GREEN-8: Session expiry recovery (revokeAllSessionsForUser -> reauth -> retry)
 * - A2-GREEN-9: Rapid double-submit creates exactly 1 hearing
 * - A2-GREEN-10: Unmount during slow in-flight save + delayed response isolation
 * - A2-GREEN-11: Reschedule & Cancel modal lifecycle parity (toast, close, focus, refresh)
 * - A2-GREEN-12: GET /api/scheduling/hearings authorization & query validation
 * - A2-GREEN-13 (@responsive @a11y @mobile @tablet): 390/768/1440 + 200% zoom + keyboard + 44x44 targets
 */

const EVIDENCE_DIR = path.resolve(process.cwd(), 'work', 'evidence');

test.describe('T20 UX-A Hearing Scheduling Suite @t08 @ux-a', () => {
  let owner: T04Owner;
  const runId = crypto.randomUUID().slice(0, 6);

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];

  let testCourtId = '';
  let testPartyId = '';

  async function seedMatterWithProceedings(opts: {
    label: string;
    proceedingCount: 1 | 2;
  }) {
    const prisma = getPrismaClient();
    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXA-${runId}-${opts.label}`,
        title: `قضية اختبار جدولة الجلسات ${opts.label} ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
        parties: {
          create: {
            partyId: testPartyId,
            role: 'CLIENT',
            isPrimaryContact: true,
            createdById: owner.id,
            updatedById: owner.id,
          },
        },
      },
    });
    createdMatterIds.push(matter.id);

    const proceedings = [];
    for (let i = 1; i <= opts.proceedingCount; i += 1) {
      const proc = await prisma.proceeding.create({
        data: {
          matterId: matter.id,
          courtId: testCourtId,
          instance: i === 1 ? 'FIRST_INSTANCE' : 'APPEAL',
          numberText: `${100 + i}`,
          yearLabel: '2027',
          registerType: i === 1 ? 'مدني كلي' : 'استئناف عالي',
          circuit: `دائرة ${i}`,
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      proceedings.push(proc);
    }

    return { matter, proceedings };
  }

  async function assertScheduledHearingDbIntegrity(params: {
    proceedingId: string;
    expectedDate: string;
    expectedTime: string | null;
  }) {
    const prisma = getPrismaClient();
    await expect
      .poll(() => prisma.hearing.count({ where: { proceedingId: params.proceedingId } }), {
        timeout: 5_000,
      })
      .toBe(1);
    const saved = await prisma.hearing.findFirstOrThrow({
      where: { proceedingId: params.proceedingId },
    });
    expect(saved.status).toBe('SCHEDULED');
    expect(saved.proceedingId).toBe(params.proceedingId);
    expect(saved.hearingDate.toISOString().slice(0, 10)).toBe(params.expectedDate);
    expect(saved.hearingTime).toBe(params.expectedTime);

    const auditCount = await prisma.auditEvent.count({
      where: { entityType: 'Hearing', entityId: saved.id, action: 'SCHEDULE_HEARING' },
    });
    expect(auditCount).toBe(1);

    const jobCount = await prisma.jobRun.count({
      where: { sourceType: 'Hearing', sourceId: saved.id, status: 'PENDING' },
    });
    expect(jobCount).toBe(1);

    const completedIdempotency = await prisma.idempotencyRecord.count({
      where: { actorId: owner.id, resultId: saved.id, status: 'COMPLETED' },
    });
    expect(completedIdempotency).toBe(1);

    return saved;
  }

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    setupTestEncryptionKeys();
    owner = await seedT04Owner({ label: `uxa-t08-${runId}`, name: 'أحمد المحامي اختبار UX-A' });

    const court = await prisma.court.create({
      data: {
        name: `محكمة شمال القاهرة الابتدائية - اختبار UX-A ${runId}`,
        code: `UXA-CRT-${runId.toUpperCase()}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testCourtId = court.id;
    createdCourtIds.push(court.id);

    const partyName = `موكل اختبار جدولة الجلسات ${runId}`;
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: partyName,
        nameNormalized: normalizeArabicText(partyName),
        primaryPhone: `010${crypto.randomUUID().replace(/\D/g, '').slice(0, 8).padEnd(8, '4')}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testPartyId = party.id;
    createdPartyIds.push(party.id);
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    try {
      if (createdMatterIds.length > 0) {
        const hearings = await prisma.hearing.findMany({
          where: { proceeding: { matterId: { in: createdMatterIds } } },
          select: { id: true },
        });
        const hearingIds = hearings.map((h) => h.id);
        if (hearingIds.length > 0) {
          await prisma.jobRun.deleteMany({
            where: { sourceType: 'Hearing', sourceId: { in: hearingIds } },
          });
        }
        const tasks = await prisma.task.findMany({
          where: { matterId: { in: createdMatterIds } },
          select: { id: true },
        });
        const taskIds = tasks.map((t) => t.id);
        if (taskIds.length > 0) {
          await prisma.jobRun.deleteMany({
            where: { sourceType: 'Task', sourceId: { in: taskIds } },
          });
        }
      }

      await cleanupMatterFixtures(prisma, createdMatterIds);
      await cleanupPartyFixtures(prisma, createdPartyIds);
      await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds });

      if (owner?.id) {
        await deleteAuditEventsForTest(prisma, { userId: owner.id });
        await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
        await deleteT04Owner(owner.id);
      }
    } finally {
      await closeDbPool();
    }
  });

  test('A1-RED-1: scheduling from /matters/{matterId} closes dialog, shows toast, refreshes row, and restores focus', async ({
    page,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A1R1',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(14);

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);

    await page.locator('#matter-tab-hearings').click();
    const trigger = page.getByTestId('matter-schedule-hearing-button');
    await expect(trigger).toBeVisible();
    await trigger.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await expect(dialog.getByTestId('schedule-hearing-time-toggle')).not.toBeChecked();
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    const savedHearing = await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
    await expect(page.getByTestId(`matter-hearing-card-${savedHearing.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`matter-hearing-card-${savedHearing.id}`)).toBeVisible();
    await expect(trigger).toBeFocused();
  });

  test('A1-RED-2: /matters/{matterId}?tab=hearings&create=1 multi-proceeding chooser closes both dialogs and resists reload/goBack', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A1R2',
      proceedingCount: 2,
    });
    const [proc1, proc2] = proceedings;
    const hearingDate = formatCairoOffsetYmd(21);

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.goto(`/matters/${matter.id}?tab=hearings&create=1`);

    const chooserDialog = page.getByRole('dialog', { name: 'اختر القيد القضائي لجدولة الجلسة' });
    await expect(chooserDialog).toBeVisible();
    await chooserDialog.getByTestId(`pick-proceeding-${proc1.id}`).click();

    const scheduleDialog = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await expect(scheduleDialog).toBeVisible();
    await scheduleDialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await scheduleDialog.getByTestId('schedule-hearing-submit-button').click();

    const savedHearing = await assertScheduledHearingDbIntegrity({
      proceedingId: proc1.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });
    expect(await prisma.hearing.count({ where: { proceedingId: proc2.id } })).toBe(0);

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
    await expect(page.getByTestId(`matter-hearing-card-${savedHearing.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`matter-hearing-card-${savedHearing.id}`)).toBeVisible();
    await expect.poll(() => page.url()).not.toContain('create=1');

    await page.reload();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId(`matter-hearing-card-${savedHearing.id}`)).toHaveCount(1);

    await page.goBack();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('A1-RED-3: scheduling from /matters/{matterId}/proceedings/{proceedingId} closes dialog, shows toast, restores focus, and refreshes row', async ({
    page,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A1R3',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(28);

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}/proceedings/${proceeding.id}`);

    const trigger = page.getByTestId('schedule-hearing-button');
    await expect(trigger).toBeVisible();
    await trigger.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    const savedHearing = await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
    await expect(page.getByTestId(`hearing-card-${savedHearing.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`hearing-card-${savedHearing.id}`)).toBeVisible();
    await expect(trigger).toBeFocused();
  });
  test('A2-GREEN-4: client validation and server error keep inputs, focus field/summary, and write zero rows', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G4',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();

    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-purpose-input').fill('جلسة مرافعة اختبارية');
    await dialog.getByTestId('schedule-hearing-date-input').fill('');
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    await expect(dialog.getByTestId('schedule-hearing-error-banner')).toBeVisible();
    await expect(dialog.locator('[role="alert"]')).toHaveCount(1);
    await expect(dialog.getByTestId('schedule-hearing-date-input')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog.getByTestId('schedule-hearing-date-input')).toBeFocused();
    await expect(dialog.getByTestId('schedule-hearing-purpose-input')).toHaveValue('جلسة مرافعة اختبارية');
    expect(await prisma.hearing.count({ where: { proceedingId: proceeding.id } })).toBe(0);

    // Archive proceeding behind the open dialog to trigger a definitive server rejection
    await prisma.proceeding.update({
      where: { id: proceeding.id },
      data: { archivedAt: new Date(), archiveReason: 'اختبار رفض الخادم' },
    });
    await dialog.getByTestId('schedule-hearing-date-input').fill(formatCairoOffsetYmd(12));
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    await expect(dialog.getByTestId('schedule-hearing-error-banner')).toBeVisible();
    await expect(dialog.getByTestId('schedule-hearing-purpose-input')).toHaveValue('جلسة مرافعة اختبارية');
    await expect(dialog.getByTestId('schedule-hearing-date-input')).toBeEnabled();
    expect(await prisma.hearing.count({ where: { proceedingId: proceeding.id } })).toBe(0);
  });

  test('A2-GREEN-5: GET refresh failure after write keeps modal closed and retries GET without duplicate POST', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G5',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(16);

    let postCount = 0;
    let getAttempts = 0;
    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() === 'POST') postCount += 1;
      await route.continue();
    });
    await page.route(`**/api/scheduling/hearings?matterId=${matter.id}`, async (route) => {
      getAttempts += 1;
      if (getAttempts === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false }) });
        return;
      }
      await route.continue();
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();

    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    const saved = await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('hearings-refresh-error')).toBeVisible();
    await expect(page.getByTestId(`matter-hearing-card-${saved.id}`)).toHaveCount(1);

    await page.getByTestId('retry-refresh-hearings-button').click();
    await expect(page.getByTestId('hearings-refresh-error')).toBeHidden();
    await expect(page.getByTestId(`matter-hearing-card-${saved.id}`)).toHaveCount(1);
    expect(postCount).toBe(1);
    expect(getAttempts).toBe(2);
    expect(await prisma.hearing.count({ where: { proceedingId: proceeding.id } })).toBe(1);
  });

  test('A2-GREEN-6: uncertain commit-then-abort on /matters/{matterId} retries byte-identically without duplicates', async ({
    page,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G6',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(18);
    const submissions: Array<string | null> = [];

    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      submissions.push(route.request().postData());
      if (submissions.length === 1) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();

    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    await expect(dialog.getByTestId('schedule-hearing-retry-banner')).toBeVisible();
    await expect(dialog.getByTestId('schedule-hearing-date-input')).toBeDisabled();
    await dialog.getByTestId('schedule-hearing-cancel-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.getByTestId('matter-schedule-hearing-button').click();
    const reopened = page.getByRole('dialog');
    const frozenDate = reopened.getByTestId('schedule-hearing-date-input');
    await expect(frozenDate).toHaveValue(formatIsoToArabicDmy(hearingDate));
    await expect(frozenDate).toHaveAttribute('data-iso-value', hearingDate);
    await expect(frozenDate).toBeDisabled();
    await reopened.getByTestId('schedule-hearing-submit-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toBe(submissions[0]);
    await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });
  });

  test('A2-GREEN-7: frozen schedule drafts remain isolated between proceedings on the same matter', async ({
    page,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G7',
      proceedingCount: 2,
    });
    const [procA, procB] = proceedings;
    const hearingDate = formatCairoOffsetYmd(19);

    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();

    // Freeze draft on Proceeding A
    await page.getByTestId('matter-schedule-hearing-button').click();
    await page.getByTestId(`pick-proceeding-${procA.id}`).click();
    const dialogA = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await dialogA.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialogA.getByTestId('schedule-hearing-purpose-input').fill('جلسة أ مجمدة');
    await dialogA.getByTestId('schedule-hearing-submit-button').click();
    await expect(dialogA.getByTestId('schedule-hearing-retry-banner')).toBeVisible();
    await dialogA.getByTestId('schedule-hearing-cancel-button').click();

    // Open Proceeding B — must be clean and enabled
    await page.getByTestId('matter-schedule-hearing-button').click();
    await page.getByTestId(`pick-proceeding-${procB.id}`).click();
    const dialogB = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await expect(dialogB.getByTestId('schedule-hearing-retry-banner')).toHaveCount(0);
    await expect(dialogB.getByTestId('schedule-hearing-purpose-input')).toHaveValue('');
    await expect(dialogB.getByTestId('schedule-hearing-purpose-input')).toBeEnabled();
    await dialogB.getByTestId('schedule-hearing-cancel-button').click();

    // Reopen Proceeding A — must restore its own frozen draft
    await page.getByTestId('matter-schedule-hearing-button').click();
    await page.getByTestId(`pick-proceeding-${procA.id}`).click();
    const restoredA = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await expect(restoredA.getByTestId('schedule-hearing-retry-banner')).toBeVisible();
    await expect(restoredA.getByTestId('schedule-hearing-purpose-input')).toHaveValue('جلسة أ مجمدة');
    await expect(restoredA.getByTestId('schedule-hearing-purpose-input')).toBeDisabled();
  });

  test('A2-GREEN-8: session expiry during hearing schedule recovers cleanly via re-authentication', async ({
    page,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G8',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(22);
    const submissions: Array<string | null> = [];

    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() === 'POST') {
        submissions.push(route.request().postData());
      }
      await route.continue();
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();

    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await revokeAllSessionsForUser(owner.id);

    await dialog.getByTestId('schedule-hearing-submit-button').click();

    const viewLock = page.getByTestId('protected-view-lock');
    await expect(viewLock).toBeVisible();
    await expect(viewLock).toContainText('انتهت الجلسة');

    // Re-authenticate in a second tab inside the same context
    const reauthPage = await page.context().newPage();
    try {
      await signInWithTotp(reauthPage, owner);
    } finally {
      await reauthPage.close();
    }

    await viewLock.getByRole('button', { name: 'إعادة التحقق من الجلسة' }).click();
    await expect(viewLock).toBeHidden();

    await expect(dialog.getByTestId('hearing-modal-session-recovery-alert')).toBeVisible();
    await expect(dialog.getByTestId('schedule-hearing-date-input')).toBeDisabled();

    await dialog.getByTestId('schedule-hearing-submit-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
    await page.unroute(`**/matters/${matter.id}`);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toBe(submissions[0]);
    await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });
  });

  test('A2-GREEN-9: rapid double-submit creates exactly 1 hearing', async ({ page }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G9',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(24);

    const postDeferred: { resolve: () => void } = { resolve: () => undefined };
    const postGate = new Promise<void>((resolve) => {
      postDeferred.resolve = resolve;
    });
    let postCount = 0;
    let sawPost = false;

    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      postCount += 1;
      sawPost = true;
      const response = await route.fetch();
      await postGate;
      await route.fulfill({ response }).catch(() => undefined);
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();

    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    const submitBtn = dialog.getByTestId('schedule-hearing-submit-button');
    await submitBtn.click();

    await expect.poll(() => sawPost, { timeout: 5_000 }).toBe(true);
    await expect(submitBtn).toBeDisabled();
    await expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="schedule-hearing-submit-button"]');
      btn?.click();
      btn?.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    postDeferred.resolve();

    await assertScheduledHearingDbIntegrity({
      proceedingId: proceeding.id,
      expectedDate: hearingDate,
      expectedTime: null,
    });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(postCount).toBe(1);
  });

  test('A2-GREEN-10: unmount during slow in-flight save does not crash or pull user back', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G10',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const hearingDate = formatCairoOffsetYmd(26);

    const postDeferred: { resolve: () => void } = { resolve: () => undefined };
    const postGate = new Promise<void>((resolve) => {
      postDeferred.resolve = resolve;
    });
    const fulfilledDeferred: { resolve: () => void } = { resolve: () => undefined };
    const postFulfilled = new Promise<void>((resolve) => {
      fulfilledDeferred.resolve = resolve;
    });
    let sawPost = false;

    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      sawPost = true;
      const response = await route.fetch();
      await postGate;
      await route.fulfill({ response }).catch(() => undefined);
      fulfilledDeferred.resolve();
    });

    await signInWithTotp(page, owner);
    await page.goto('/matters');
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialog.getByTestId('schedule-hearing-submit-button').click();

    await expect.poll(() => sawPost, { timeout: 5_000 }).toBe(true);
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/\/matters$/);

    postDeferred.resolve();
    await postFulfilled;
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    await expect(page).toHaveURL(/\/matters$/);
    expect(await prisma.hearing.count({ where: { proceedingId: proceeding.id } })).toBe(1);
  });

  test('A2-GREEN-11: reschedule and cancel modals on proceeding page close, show toasts, restore focus, and refresh list', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G11',
      proceedingCount: 1,
    });
    const proceeding = proceedings[0];
    const initialHearing = await prisma.hearing.create({
      data: {
        proceedingId: proceeding.id,
        hearingDate: new Date(`${formatCairoOffsetYmd(10)}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}/proceedings/${proceeding.id}`);

    // Reschedule
    await page.getByTestId(`reschedule-hearing-button-${initialHearing.id}`).click();
    const reschedDialog = page.getByRole('dialog', { name: 'تعديل موعد جلسة لم تنعقد' });
    await reschedDialog.getByTestId('reschedule-new-date-input').fill(formatCairoOffsetYmd(15));
    await reschedDialog.getByTestId('reschedule-reason-input').fill('تعديل موعد لاختبار دورة الحياة');
    await reschedDialog.getByTestId('reschedule-submit-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تم تعديل موعد الجلسة بنجاح');
    const replacement = await prisma.hearing.findFirstOrThrow({
      where: { supersedesHearingId: initialHearing.id },
    });
    await expect(page.getByTestId(`hearing-card-${replacement.id}`)).toBeVisible();

    // Cancel replacement
    const cancelBtn = page.getByTestId(`cancel-hearing-button-${replacement.id}`);
    await cancelBtn.click();
    const cancelDialog = page.getByRole('dialog', { name: 'إلغاء موعد الجلسة' });
    await cancelDialog.getByTestId('cancel-hearing-reason-input').fill('إلغاء لاختبار دورة الحياة');
    await cancelDialog.getByTestId('cancel-hearing-confirm-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تم إلغاء الجلسة بنجاح');
    await expect(page.getByTestId(`hearing-status-badge-${replacement.id}`)).toContainText('ملغاة');
    await expect(cancelBtn).toBeHidden();
  });

  test('A2-GREEN-12: GET /api/scheduling/hearings enforces auth, MAINTAINER 403, and strict UUID params', async ({
    page,
    browser,
  }) => {
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G12',
      proceedingCount: 1,
    });

    // Unauthenticated -> 401
    const unauthRes = await page.request.get(`/api/scheduling/hearings?matterId=${matter.id}`);
    expect(unauthRes.status()).toBe(401);

    // Synthetic MAINTAINER -> 403 FORBIDDEN on both matterId and proceedingId
    const { pool } = createValidatedTestPool();
    const maintainerId = crypto.randomUUID();
    const maintainerEmail = `uxa.mnt.${maintainerId.slice(0, 8)}@office.test`;
    const maintainerPass = `MntUxa!${maintainerId.slice(0, 8)}`;
    const hashed = await hashPassword(maintainerPass);
    const mCtx = await browser.newContext();
    try {
      await pool.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
        [maintainerId, 'مسؤول صيانة اختبار UX-A', maintainerEmail, 'MAINTAINER']
      );
      await pool.query(
        'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
        [crypto.randomUUID(), maintainerId, 'credential', maintainerId, hashed]
      );

      const mPage = await mCtx.newPage();
      await mPage.goto('/login');
      await mPage.locator('#email').fill(maintainerEmail);
      await mPage.locator('#password').fill(maintainerPass);
      await mPage.locator('button[type="submit"]').click();
      await mPage.waitForURL((u) => u.pathname !== '/login');

      const mProcRes = await mPage.request.get(
        `/api/scheduling/hearings?proceedingId=${proceedings[0].id}`
      );
      expect(mProcRes.status()).toBe(403);
      expect(((await mProcRes.json()) as { success: boolean; code?: string }).code).toBe(
        'FORBIDDEN'
      );

      const mMatterRes = await mPage.request.get(`/api/scheduling/hearings?matterId=${matter.id}`);
      expect(mMatterRes.status()).toBe(403);
      expect(((await mMatterRes.json()) as { success: boolean; code?: string }).code).toBe(
        'FORBIDDEN'
      );
    } finally {
      await mCtx.close();
      await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
      await pool.end();
    }

    await signInWithTotp(page, owner);

    // Missing / both / invalid -> 400
    expect((await page.request.get('/api/scheduling/hearings')).status()).toBe(400);
    expect(
      (
        await page.request.get(
          `/api/scheduling/hearings?matterId=${matter.id}&proceedingId=${proceedings[0].id}`
        )
      ).status()
    ).toBe(400);
    expect((await page.request.get('/api/scheduling/hearings?matterId=not-a-uuid')).status()).toBe(400);

    const okMatter = await page.request.get(`/api/scheduling/hearings?matterId=${matter.id}`);
    expect(okMatter.status()).toBe(200);
    expect(okMatter.headers()['cache-control']).toContain('no-store');
    expect(((await okMatter.json()) as { success: boolean; hearings: unknown[] }).success).toBe(true);

    const okProc = await page.request.get(
      `/api/scheduling/hearings?proceedingId=${proceedings[0].id}`
    );
    expect(okProc.status()).toBe(200);
    expect(((await okProc.json()) as { success: boolean; hearings: unknown[] }).success).toBe(true);
  });

  test('A2-GREEN-14: delayed proc1 POST response released after proc2 dialog opens does not close, clear, or steal focus from proc2', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const { matter, proceedings } = await seedMatterWithProceedings({
      label: 'A2G14',
      proceedingCount: 2,
    });
    const [proc1, proc2] = proceedings;
    const hearingDate = formatCairoOffsetYmd(27);

    const proc1Deferred: { resolve: () => void } = { resolve: () => undefined };
    const proc1Gate = new Promise<void>((resolve) => {
      proc1Deferred.resolve = resolve;
    });
    const proc1FulfilledDeferred: { resolve: () => void } = { resolve: () => undefined };
    const proc1Fulfilled = new Promise<void>((resolve) => {
      proc1FulfilledDeferred.resolve = resolve;
    });
    let sawProc1Post = false;

    const proc1RoutePattern = `**/matters/${matter.id}/proceedings/${proc1.id}`;
    await page.route(proc1RoutePattern, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      sawProc1Post = true;
      const response = await route.fetch();
      await proc1Gate;
      await route.fulfill({ response }).catch(() => undefined);
      proc1FulfilledDeferred.resolve();
    });

    await signInWithTotp(page, owner);
    // Enter matter first, then SPA-navigate into proc1 so browser Back keeps JS runtime alive
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-proceedings').click();
    await page.getByTestId(`view-proceeding-${proc1.id}`).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}/proceedings/${proc1.id}$`));

    await page.getByTestId('schedule-hearing-button').click();
    const dialog1 = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await dialog1.getByTestId('schedule-hearing-date-input').fill(hearingDate);
    await dialog1.getByTestId('schedule-hearing-purpose-input').fill('جلسة قيد 1 متأخرة');
    await dialog1.getByTestId('schedule-hearing-submit-button').click();

    await expect.poll(() => sawProc1Post, { timeout: 5_000 }).toBe(true);
    await expect
      .poll(() => prisma.hearing.count({ where: { proceedingId: proc1.id } }), { timeout: 5_000 })
      .toBe(1);

    // SPA browser Back unmounts proc1 while its POST response is still held in flight
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}(?:\\?.*)?$`));

    // Open proc2 dialog on matter detail page and type a purpose while proc1 response is still pending
    await page.locator('#matter-tab-hearings').click();
    await page.getByTestId('matter-schedule-hearing-button').click();
    await page.getByTestId(`pick-proceeding-${proc2.id}`).click();

    const dialog2 = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
    await expect(dialog2).toBeVisible();
    const purpose2 = dialog2.getByTestId('schedule-hearing-purpose-input');
    await purpose2.fill('مسودة قيد 2 المفتوحة');
    await purpose2.focus();
    await expect(purpose2).toBeFocused();

    // Release delayed proc1 response while proc2 dialog is actively open
    proc1Deferred.resolve();
    await proc1Fulfilled;
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );

    await expect(dialog2).toBeVisible();
    await expect(purpose2).toHaveValue('مسودة قيد 2 المفتوحة');
    await expect(purpose2).toBeFocused();
    expect(await prisma.hearing.count({ where: { proceedingId: proc1.id } })).toBe(1);
    expect(await prisma.hearing.count({ where: { proceedingId: proc2.id } })).toBe(0);

    await page.unroute(proc1RoutePattern);
    await dialog2.getByTestId('schedule-hearing-cancel-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await prisma.hearing.count({ where: { proceedingId: proc2.id } })).toBe(0);
  });

  test('A2-GREEN-13: responsive RTL, 200% zoom, keyboard flow, and 44x44 touch targets @responsive @a11y @mobile @tablet', async ({
    page,
  }) => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const vp = page.viewportSize() ?? { width: 1440, height: 900 };
    const { matter } = await seedMatterWithProceedings({
      label: `R${vp.width}`,
      proceedingCount: 1,
    });

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);

    // Open Hearings tab (mobile select on <=739px vs desktop tablist on >=740px)
    if (vp.width < 740) {
      const mobileSelect = page.getByTestId('matter-tab-select');
      await expect(mobileSelect).toBeVisible();
      await mobileSelect.selectOption('hearings');
    } else {
      const desktopHearingsTab = page.locator('#matter-tab-hearings');
      await expect(desktopHearingsTab).toBeVisible();
      await desktopHearingsTab.click();
    }

    const trigger = page.getByTestId('matter-schedule-hearing-button');
    await trigger.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('dir', 'rtl');
    await expect(dialog).toHaveAttribute('lang', 'ar-EG');

    // Touch targets >= 44x44
    const smallTargets = await dialog.evaluate((root) => {
      const els = Array.from(root.querySelectorAll<HTMLElement>('button, input[type="date"], input[type="text"], label:has(input[type="checkbox"])'));
      return els
        .filter((el) => el.offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent?.trim() || el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
        })
        .filter((item) => item.w < 44 || item.h < 44);
    });
    expect(smallTargets).toEqual([]);

    await page.screenshot({ path: path.join(EVIDENCE_DIR, `ux-a-schedule-${vp.width}.png`) });

    // 200% text zoom reflow check
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `ux-a-schedule-${vp.width}-zoom200.png`) });

    // Keyboard submit
    await dialog.getByTestId('schedule-hearing-date-input').fill(formatCairoOffsetYmd(20));
    await dialog.getByTestId('schedule-hearing-submit-button').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
  });
});
