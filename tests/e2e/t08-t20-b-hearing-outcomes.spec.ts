import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrismaClient, getRecoveryPrisma } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import { ADR_0003_POLICY_CODE, ADR_0003_POLICY_VERSION } from '@/modules/documents';
import { formatCairoOffsetYmd, getCairoYear } from '../helpers/cairo-test-date';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { deleteT04Owner, seedT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { expectNoPageOverflow, expectShellReady, expectTouchTarget } from '../helpers/t04-layout';
import { deleteAuditEventsForTest, deleteHearingResultsForTest } from '../helpers/test-db';

test.describe('T20 Task B E2E: Future Hearing Outcome Guard & Duplicate Date Warnings @t08 @t20b', () => {
  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  let courtId = '';
  let partyId = '';

  const createdCourtIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdMatterIds: string[] = [];

  async function cleanupMatterTree(matterIds: string[]) {
    if (matterIds.length === 0) return;
    const rawDb = getRecoveryPrisma();
    const hearings = await rawDb.hearing.findMany({
      where: { proceeding: { matterId: { in: matterIds } } },
      select: { id: true },
    });
    const tasks = await rawDb.task.findMany({
      where: { matterId: { in: matterIds } },
      select: { id: true },
    });
    const deadlines = await rawDb.deadline.findMany({
      where: { matterId: { in: matterIds } },
      select: { id: true },
    });
    const hearingIds = hearings.map((h) => h.id);
    const taskIds = tasks.map((t) => t.id);
    const deadlineIds = deadlines.map((d) => d.id);
    const sourceIds = [...hearingIds, ...taskIds, ...deadlineIds];

    if (sourceIds.length > 0) {
      await rawDb.reminderDelivery.deleteMany({ where: { sourceId: { in: sourceIds } } });
      await rawDb.jobRun.deleteMany({ where: { sourceId: { in: sourceIds } } });
    }
    if (hearingIds.length > 0) {
      await deleteHearingResultsForTest(rawDb, { hearingId: { in: hearingIds } });
      await rawDb.hearingLink.deleteMany({
        where: {
          OR: [
            { fromHearingId: { in: hearingIds } },
            { toHearingId: { in: hearingIds } },
          ],
        },
      });
    }
    const docs = { matterId: { in: matterIds } };
    await rawDb.document.updateMany({ where: docs, data: { currentVersionId: null } });
    await rawDb.documentVersion.deleteMany({ where: { document: docs } });
    await rawDb.document.deleteMany({ where: { matterId: { in: matterIds } } });
    await cleanupMatterFixtures(rawDb, matterIds);
  }

  async function seedMatterWithProceedings(label: string, procCount: 1 | 2 = 2) {
    const prisma = getPrismaClient();
    const currentYear = String(getCairoYear());
    const matter = await prisma.matter.create({
      data: {
        fileCode: `T20B-${currentYear}-${runId}-${label}`,
        title: `قضية اختبار Task B ${label} ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
        parties: {
          create: {
            partyId,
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
    for (let i = 1; i <= procCount; i += 1) {
      const proc = await prisma.proceeding.create({
        data: {
          matterId: matter.id,
          courtId,
          instance: i === 1 ? 'FIRST_INSTANCE' : 'APPEAL',
          numberText: `${i}0-${label.slice(0, 8)}`,
          yearLabel: currentYear,
          registerType: i === 1 ? 'مدني كلي' : 'استئناف مدني',
          status: 'ACTIVE',
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      proceedings.push(proc);
    }
    return { matter, proceedings };
  }

  async function seedHearing(opts: {
    proceedingId: string;
    ymd: string;
    hearingTime?: string | null;
    status?: 'SCHEDULED' | 'CANCELLED' | 'COMPLETED' | 'RESCHEDULED';
  }) {
    const prisma = getPrismaClient();
    return prisma.hearing.create({
      data: {
        proceedingId: opts.proceedingId,
        hearingDate: new Date(`${opts.ymd}T00:00:00.000Z`),
        hearingTime: opts.hearingTime ?? null,
        status: opts.status ?? 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
  }

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    setupTestEncryptionKeys();
    owner = await seedT04Owner({ label: `t20b-${runId}`, name: 'أحمد المحامي اختبار B' });

    const court = await prisma.court.create({
      data: {
        name: `محكمة القاهرة اختبار T20-B ${runId}`,
        code: `T20B-${runId.toUpperCase()}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtId = court.id;
    createdCourtIds.push(court.id);

    const partyName = `موكل اختبار T20-B ${runId}`;
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: partyName,
        nameNormalized: normalizeArabicText(partyName),
        primaryPhone: `010${randomUUID().replace(/\D/g, '').slice(0, 8).padEnd(8, '5')}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = party.id;
    createdPartyIds.push(party.id);
  });

  test.afterAll(async () => {
    const rawDb = getRecoveryPrisma();
    try {
      await cleanupMatterTree(createdMatterIds);
      createdMatterIds.length = 0;
      await cleanupPartyFixtures(rawDb, createdPartyIds);
      await cleanupReferenceFixtures(rawDb, { courtIds: createdCourtIds });
      if (owner?.id) {
        await rawDb.reminderDelivery.deleteMany({ where: { recipientUserId: owner.id } });
        await deleteAuditEventsForTest(rawDb, { userId: owner.id });
        await rawDb.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
        await deleteT04Owner(owner.id);
      }
    } finally {
      await closeDbPool();
    }
  });

  test('DIWAN-07: Enforces Cairo future-hearing outcome guard across browser profiles and preserves stale form state @timezone', async ({
    page,
  }, testInfo) => {
    const prisma = getPrismaClient();
    const tag = `${testInfo.project.name.replace(/[^a-z0-9]/gi, '')}-${randomUUID().slice(0, 4)}`;
    const todayYmd = formatCairoOffsetYmd(0);
    const futureYmd = formatCairoOffsetYmd(2);
    const nextYmd = formatCairoOffsetYmd(14);
    const localMatterIds: string[] = [];

    try {
      const { matter, proceedings } = await seedMatterWithProceedings(`tz-${tag}`, 1);
      localMatterIds.push(matter.id);
      const proc = proceedings[0];

      const futureHearing = await seedHearing({
        proceedingId: proc.id,
        ymd: futureYmd,
        hearingTime: '10:00',
      });
      await signInWithTotp(page, owner);
      await page.goto(`/matters/${matter.id}`);
      await expectShellReady(page);
      await expect(page.getByTestId('matter-future-hearing-hint')).toBeVisible();
      const futureResult = page.locator(`a[href^="/hearings/${futureHearing.id}/result"]`);
      await expect(futureResult).toHaveCount(0);
      await page.goto(`/matters/${matter.id}?recordResult=1`);
      await expect(page.getByText('تُسجّل النتيجة يوم الجلسة بتوقيت القاهرة.', { exact: true })).toBeVisible();

      const todayHearing = await seedHearing({
        proceedingId: proc.id,
        ymd: todayYmd,
        hearingTime: null,
      });

      const futureJobBefore = await prisma.jobRun.create({
        data: {
          jobType: 'REMINDER_DELIVERY',
          sourceType: 'Hearing',
          sourceId: futureHearing.id,
          sourceVersion: 1,
          scheduledAt: new Date(`${todayYmd}T07:00:00.000Z`),
          availableAt: new Date(`${todayYmd}T07:00:00.000Z`),
          status: 'PENDING',
          deduplicationKey: `e2e_d07_future_${futureHearing.id}`,
          payload: { hearingId: futureHearing.id, recipientUserId: owner.id },
        },
      });
      const todayJobBefore = await prisma.jobRun.create({
        data: {
          jobType: 'REMINDER_DELIVERY',
          sourceType: 'Hearing',
          sourceId: todayHearing.id,
          sourceVersion: 1,
          scheduledAt: new Date(`${todayYmd}T07:00:00.000Z`),
          availableAt: new Date(`${todayYmd}T07:00:00.000Z`),
          status: 'PENDING',
          deduplicationKey: `e2e_d07_today_${todayHearing.id}`,
          payload: { hearingId: todayHearing.id, recipientUserId: owner.id },
        },
      });

      await page.goto(`/matters/${matter.id}?tab=hearings`);
      await expectShellReady(page);
      await expect(page.getByTestId(`matter-future-hearing-${futureHearing.id}`)).toBeVisible();
      await expect(futureResult).toHaveCount(0);
      await expect(page.locator(`a[href^="/hearings/${todayHearing.id}/result"]`)).toBeVisible();
      await page.goto(`/matters/${matter.id}?recordResult=1`);
      await expect(page).toHaveURL(new RegExp('/hearings/' + todayHearing.id + '/result'));

      // 1) Proceeding page hides active record-result link for future hearing
      await page.goto(`/matters/${matter.id}/proceedings/${proc.id}`);
      await expectShellReady(page);
      await expect(page.getByTestId(`future-hearing-result-hint-${futureHearing.id}`)).toBeVisible();
      await expect(page.getByTestId(`record-result-button-${futureHearing.id}`)).toHaveCount(0);
      await expect(page.getByTestId(`record-result-button-${todayHearing.id}`)).toBeVisible();

      // 2) Hearing detail page replaces link with notice
      await page.goto(`/hearings/${futureHearing.id}`);
      await expectShellReady(page);
      await expect(page.getByTestId('future-hearing-result-notice')).toBeVisible();
      await expect(page.getByTestId('hearing-result-link')).toHaveCount(0);

      // 3) Deep link /hearings/[future]/result renders focused Arabic restricted banner
      await page.goto(`/hearings/${futureHearing.id}/result`);
      await expectShellReady(page);
      const restrictedBanner = page.getByTestId('future-hearing-result-restricted-banner');
      await expect(restrictedBanner).toBeVisible();
      await expect(restrictedBanner).toHaveAttribute('role', 'alert');
      await expect(restrictedBanner).toBeFocused();
      await expect(page.getByTestId('save-hearing-result-btn')).toHaveCount(0);

      // 4) Direct authenticated HTTP POST returns 400 with zero DB changes
      const origin = new URL(page.url()).origin;
      const directRes = await page.request.post(`${origin}/api/scheduling/hearings/${futureHearing.id}/result`, {
        headers: {
          origin,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        data: {
          hearingId: futureHearing.id,
          expectedVersion: 1,
          decisionText: 'محاولة مباشرة لجلسة مستقبلية',
          nextDateDisposition: 'KNOWN',
          nextHearingDate: nextYmd,
          tasks: [{ title: 'مهمة لا يجب إنشاؤها' }],
          idempotencyKey: `e2e_d07_direct_${randomUUID()}`,
        },
      });
      expect(directRes.status()).toBe(400);
      const directJson = (await directRes.json()) as {
        success: boolean;
        fieldErrors?: Record<string, string>;
      };
      expect(directJson.success).toBe(false);
      expect(directJson.fieldErrors?.hearingDate).toBeTruthy();

      expect(await prisma.hearing.findUniqueOrThrow({ where: { id: futureHearing.id } })).toMatchObject({
        status: 'SCHEDULED',
        version: 1,
      });
      expect(await prisma.hearingResult.count({ where: { hearingId: futureHearing.id } })).toBe(0);
      expect(await prisma.task.count({ where: { proceedingId: proc.id } })).toBe(0);
      expect(await prisma.jobRun.findUniqueOrThrow({ where: { id: futureJobBefore.id } })).toMatchObject({
        status: 'PENDING',
      });

      // 5) Today hearing with null time opens normally in both Cairo and New York profiles
      await page.goto(`/hearings/${todayHearing.id}/result`);
      await expectShellReady(page);
      await expect(page.getByTestId('future-hearing-result-restricted-banner')).toHaveCount(0);
      await expect(page.getByTestId('save-hearing-result-btn')).toBeVisible();

      // 6) Stale form test: fill all inputs, move DB hearingDate to future while open, submit -> focused error & full preservation
      const decisionVal = `منطوق قرار تجريبي ${tag}`;
      const summaryVal = `ملخص الجلسة ${tag}`;
      const attendanceVal = `حضر وكيل المدعي ${tag}`;
      const taskTitleVal = `مهمة متابعة محفوظة بالنموذج ${tag}`;

      await page.getByTestId('hearing-decision-textarea').fill(decisionVal);
      await page.getByLabel('ملخص الجلسة (اختياري)').fill(summaryVal);
      await page.getByLabel('الحضور (اختياري)').fill(attendanceVal);
      await page.getByText('نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)').click();
      await expect(page.getByRole('radio', { name: /نعم، يوجد موعد قادم/ })).toBeChecked();
      await page.getByTestId('next-hearing-date-input').fill(nextYmd);
      await page.getByTestId('add-task-button').click();
      await page.getByTestId('task-title-0').fill(taskTitleVal);

      await prisma.hearing.update({
        where: { id: todayHearing.id },
        data: { hearingDate: new Date(`${futureYmd}T00:00:00.000Z`) },
      });

      const responsePromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/scheduling/hearings/${todayHearing.id}/result`) &&
          res.request().method() === 'POST'
      );
      await page.getByTestId('save-hearing-result-btn').click();
      const postRes = await responsePromise;
      expect(postRes.status()).toBe(400);

      const errBanner = page.getByTestId('hearing-result-validation-error');
      await expect(errBanner).toBeVisible();
      await expect(errBanner).toHaveAttribute('role', 'alert');
      await expect(errBanner).toBeFocused();

      // Every typed draft input remains preserved
      await expect(page.getByTestId('hearing-decision-textarea')).toHaveValue(decisionVal);
      await expect(page.getByLabel('ملخص الجلسة (اختياري)')).toHaveValue(summaryVal);
      await expect(page.getByLabel('الحضور (اختياري)')).toHaveValue(attendanceVal);
      await expect(page.getByTestId('next-hearing-date-input')).toHaveAttribute('data-iso-value', nextYmd);
      await expect(page.getByTestId('task-title-0')).toHaveValue(taskTitleVal);

      // Zero DB mutations on stale rejection
      const todayAfter = await prisma.hearing.findUniqueOrThrow({ where: { id: todayHearing.id } });
      expect(todayAfter.status).toBe('SCHEDULED');
      expect(todayAfter.version).toBe(1);
      expect(todayAfter.hearingDate.toISOString().slice(0, 10)).toBe(futureYmd);
      expect(await prisma.hearingResult.count({ where: { hearingId: todayHearing.id } })).toBe(0);
      expect(await prisma.task.count({ where: { proceedingId: proc.id } })).toBe(0);
      expect(await prisma.hearing.count({ where: { proceedingId: proc.id } })).toBe(2);
      expect(await prisma.jobRun.findUniqueOrThrow({ where: { id: todayJobBefore.id } })).toMatchObject({
        status: 'PENDING',
      });
    } finally {
      await cleanupMatterTree(localMatterIds);
      for (const id of localMatterIds) {
        const idx = createdMatterIds.indexOf(id);
        if (idx >= 0) createdMatterIds.splice(idx, 1);
      }
    }
  });

  test('DIWAN-07 & DIWAN-11: Court Mode return, duplicate warnings/races, overflow notice, dark/light RTL @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const prisma = getPrismaClient();
    const tag = `${testInfo.project.name.replace(/[^a-z0-9]/gi, '')}-${randomUUID().slice(0, 4)}`;
    const todayYmd = formatCairoOffsetYmd(0);
    const futureYmd = formatCairoOffsetYmd(2);
    const cancelledDate = formatCairoOffsetYmd(12);
    const otherProcDate = formatCairoOffsetYmd(13);
    const dupDate = formatCairoOffsetYmd(14);
    const raceDateProc = formatCairoOffsetYmd(16);
    const raceDateMatter = formatCairoOffsetYmd(18);
    const nextRaceDate = formatCairoOffsetYmd(20);
    const localMatterIds: string[] = [];
    let switchedToDark = false;

    try {
      const { matter, proceedings } = await seedMatterWithProceedings(`dup-${tag}`, 2);
      localMatterIds.push(matter.id);
      const [procA, procB] = proceedings;

      const futureHearing = await seedHearing({ proceedingId: procA.id, ymd: futureYmd, hearingTime: '09:30' });
      const today1 = await seedHearing({ proceedingId: procA.id, ymd: todayYmd, hearingTime: '10:00' });
      const today2 = await seedHearing({ proceedingId: procA.id, ymd: todayYmd, hearingTime: '11:00' });
      await seedHearing({ proceedingId: procA.id, ymd: cancelledDate, status: 'CANCELLED' });
      await seedHearing({ proceedingId: procB.id, ymd: otherProcDate, status: 'SCHEDULED' });
      await seedHearing({ proceedingId: procA.id, ymd: dupDate, hearingTime: '09:00', status: 'SCHEDULED' });

      const { matter: overflowMatter, proceedings: overflowProcs } = await seedMatterWithProceedings(`ovf-${tag}`, 1);
      localMatterIds.push(overflowMatter.id);
      const overflowHearing = await seedHearing({ proceedingId: overflowProcs[0].id, ymd: todayYmd, hearingTime: null });
      // Newer unready documents would hide all valid options if paging ran first.
      const decisions = Array.from({ length: 201 }, (_, idx) => {
        const title = idx === 0 ? 'قرار قديم نادر' : `مستند اختبار تعدد ${tag} ${idx + 1}`;
        return {
          id: randomUUID(), matterId: overflowMatter.id, title, titleNormalized: normalizeArabicText(title),
          documentType: 'MEMORANDUM' as const, createdById: owner.id, updatedById: owner.id,
          createdAt: new Date(Date.UTC(2020, 0, 1, 0, 0, idx)),
        };
      });
      await prisma.document.createMany({ data: decisions });
      const versions = decisions.slice(0, 101).map(({ id }) => ({
        id: randomUUID(), documentId: id, versionNumber: 1, objectKey: `v1/2020/01/${randomUUID()}.pdf`,
        originalFilename: 'decision.pdf', declaredMime: 'application/pdf', detectedMime: 'application/pdf',
        sizeBytes: 100, sha256: 'a'.repeat(64), uploadStatus: 'READY' as const,
        scanStatus: 'NOT_SCANNED_POLICY' as const, scanPolicyCode: ADR_0003_POLICY_CODE,
        scanPolicyVersion: ADR_0003_POLICY_VERSION, scanCheckedAt: new Date(), createdById: owner.id,
      }));
      await prisma.documentVersion.createMany({ data: versions });
      await prisma.$transaction(versions.map(({ id, documentId }) =>
        prisma.document.update({ where: { id: documentId }, data: { currentVersionId: id } })
      ));

      await signInWithTotp(page, owner);

      // 1) Court Mode entry + deep link restricted return
      await page.goto('/agenda?court=1');
      await expectShellReady(page);
      await page.goto(`/hearings/${futureHearing.id}/result?returnTo=/agenda?court=1`);
      await expectShellReady(page);
      const restricted = page.getByTestId('future-hearing-result-restricted-banner');
      await expect(restricted).toBeVisible();
      await expect(restricted).toHaveAttribute('role', 'alert');
      await expect(restricted).toBeFocused();
      const returnLink = page.getByTestId('future-hearing-return-link');
      await expect(returnLink).toContainText('العودة لوضع المحكمة');
      await returnLink.click();
      await expect(page).toHaveURL(/\/agenda\?court=1/);

      // 2) ScheduleHearingModal on proceeding page: pre-warning filters & deliberate duplicate save
      await page.goto(`/matters/${matter.id}/proceedings/${procA.id}`);
      await expectShellReady(page);
      await page.getByTestId('schedule-hearing-button').click();
      const procDialog = page.getByRole('dialog');
      await expect(procDialog).toBeVisible();

      await procDialog.getByTestId('schedule-hearing-date-input').fill(cancelledDate);
      await expect(procDialog.getByTestId('schedule-duplicate-date-warning')).toHaveCount(0);

      await procDialog.getByTestId('schedule-hearing-date-input').fill(otherProcDate);
      await expect(procDialog.getByTestId('schedule-duplicate-date-warning')).toHaveCount(0);

      await procDialog.getByTestId('schedule-hearing-date-input').fill(dupDate);
      const preSchedWarn = procDialog.getByTestId('schedule-duplicate-date-warning');
      await expect(preSchedWarn).toBeVisible();
      await expect(preSchedWarn).toHaveAttribute('role', 'status');
      await expect(preSchedWarn).toHaveAttribute('aria-live', 'polite');

      await procDialog.getByTestId('schedule-hearing-submit-button').click();
      await expect(procDialog).toBeHidden();
      const dupBanner = page.getByTestId('hearing-duplicate-date-warning-banner');
      await expect(dupBanner).toBeVisible();
      await expect(dupBanner).toHaveAttribute('role', 'alert');
      await expect(page.getByTestId('diwan-toast')).toContainText('تمت جدولة الجلسة بنجاح');
      await expect(
        prisma.hearing.count({ where: { proceedingId: procA.id, hearingDate: new Date(`${dupDate}T00:00:00.000Z`), status: 'SCHEDULED' } })
      ).resolves.toBe(2);
      const secondOnDup = await prisma.hearing.findFirstOrThrow({
        where: { proceedingId: procA.id, hearingDate: new Date(`${dupDate}T00:00:00.000Z`), hearingTime: null },
      });
      await expect(page.getByTestId(`hearing-duplicate-date-badge-${secondOnDup.id}`)).toBeVisible();
      await dupBanner.getByRole('button', { name: 'إغلاق التنبيه' }).click();
      await expect(dupBanner).toHaveCount(0);

      // 3) Race condition on proceeding page ScheduleHearingModal
      await page.getByTestId('schedule-hearing-button').click();
      const procRaceDialog = page.getByRole('dialog');
      await procRaceDialog.getByTestId('schedule-hearing-date-input').fill(raceDateProc);
      await expect(procRaceDialog.getByTestId('schedule-duplicate-date-warning')).toHaveCount(0);
      await seedHearing({ proceedingId: procA.id, ymd: raceDateProc, status: 'SCHEDULED' });
      await procRaceDialog.getByTestId('schedule-hearing-submit-button').click();
      await expect(procRaceDialog).toBeHidden();
      await expect(page.getByTestId('hearing-duplicate-date-warning-banner')).toBeVisible();
      await expect(page.getByTestId('diwan-toast')).toContainText('تنبيه');

      // 4) Race condition on /matters/[id] host ScheduleHearingModal
      await page.goto(`/matters/${matter.id}`);
      await expectShellReady(page);
      const vp = page.viewportSize() ?? { width: 1440, height: 900 };
      if (vp.width < 740) {
        const mobileSelect = page.getByTestId('matter-tab-select');
        await expect(mobileSelect).toBeVisible();
        await mobileSelect.selectOption('hearings');
      } else {
        await page.locator('#matter-tab-hearings').click();
      }
      await page.getByTestId('matter-schedule-hearing-button').click();
      await page.getByTestId(`pick-proceeding-${procA.id}`).click();
      const matterRaceDialog = page.getByRole('dialog', { name: 'إضافة وتحديد موعد جلسة جديدة' });
      await matterRaceDialog.getByTestId('schedule-hearing-date-input').fill(raceDateMatter);
      await expect(matterRaceDialog.getByTestId('schedule-duplicate-date-warning')).toHaveCount(0);
      await seedHearing({ proceedingId: procA.id, ymd: raceDateMatter, status: 'SCHEDULED' });
      await matterRaceDialog.getByTestId('schedule-hearing-submit-button').click();
      await expect(matterRaceDialog).toBeHidden();
      await expect(page.getByTestId('diwan-toast')).toContainText('تنبيه');

      // 5) Next-hearing outcome flow: pre-warning + deliberate save + persistence across reload
      await page.goto(`/hearings/${today1.id}/result`);
      await expectShellReady(page);
      const outcomeDraft1 = `تأجيل متعمد لنفس اليوم ${tag}`;
      await page.getByTestId('hearing-decision-textarea').fill(outcomeDraft1);
      await page.getByText('نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)').click();
      await page.getByTestId('next-hearing-date-input').fill(dupDate);
      const preNextWarn = page.getByTestId('next-hearing-duplicate-date-warning');
      await expect(preNextWarn).toBeVisible();
      await expect(preNextWarn).toHaveAttribute('role', 'status');
      await expect(preNextWarn).toHaveAttribute('aria-live', 'polite');
      await expect(page.getByTestId('hearing-decision-textarea')).toHaveValue(outcomeDraft1);

      await page.getByTestId('save-hearing-result-btn').click();
      await expect(page.getByTestId('save-success-banner')).toBeVisible();
      const savedDupWarn1 = page.getByTestId('next-hearing-saved-duplicate-warning');
      await expect(savedDupWarn1).toBeVisible();
      await expect(savedDupWarn1).toHaveAttribute('role', 'alert');

      await page.reload();
      await expectShellReady(page);
      await expect(page.getByTestId('next-hearing-saved-duplicate-warning')).toBeVisible();

      // 6) Next-hearing race condition: no pre-warning, competing DB insert, authoritative server warning focused
      await page.goto(`/hearings/${today2.id}/result`);
      await expectShellReady(page);
      await page.getByTestId('hearing-decision-textarea').fill(`تأجيل مع سباق ${tag}`);
      await page.getByText('نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)').click();
      await page.getByTestId('next-hearing-date-input').fill(nextRaceDate);
      await expect(page.getByTestId('next-hearing-duplicate-date-warning')).toHaveCount(0);
      await seedHearing({ proceedingId: procA.id, ymd: nextRaceDate, status: 'SCHEDULED' });
      await page.getByTestId('save-hearing-result-btn').click();
      await expect(page.getByTestId('save-success-banner')).toBeVisible();
      const savedDupWarn2 = page.getByTestId('next-hearing-saved-duplicate-warning');
      await expect(savedDupWarn2).toBeVisible();
      await expect(savedDupWarn2).toHaveAttribute('role', 'alert');
      await expect(savedDupWarn2).toBeFocused();

      // 7) Documents overflow notice + light & dark mode RTL overflow & >=44px touch targets
      await page.goto(`/hearings/${overflowHearing.id}/result`);
      await expectShellReady(page);
      const overflowNotice = page.getByTestId('hearing-documents-overflow-notice');
      await expect(overflowNotice).toBeVisible();
      await expect(overflowNotice).toContainText('100');
      await expect(overflowNotice).toContainText('101');
      const decisionSelect = page.getByTestId('hearing-decision-document-select');
      await expect(decisionSelect.locator('option')).toHaveCount(101);
      await expect(decisionSelect).not.toContainText(decisions[0].title);
      await page.getByRole('button', { name: 'المستندات التالية' }).click();
      await expect(decisionSelect).toContainText(decisions[0].title);
      await decisionSelect.selectOption(decisions[0].id);
      await page.getByRole('button', { name: 'المستندات السابقة' }).click();
      await expect(decisionSelect.locator('option')).toHaveCount(102);
      await expect(decisionSelect).toHaveValue(decisions[0].id);
      await decisionSelect.selectOption('');
      const search = page.getByRole('searchbox', { name: 'بحث في مستندات القرار' });
      await search.fill('نادر');
      await search.press('Enter');
      await expect(decisionSelect.locator('option')).toHaveCount(2);
      await expect(decisionSelect).toContainText(decisions[0].title);
      await page.getByRole('button', { name: 'مسح البحث', exact: true }).click();
      await expect(overflowNotice).toBeVisible();
      await expectNoPageOverflow(page);

      const themeBtn = page.getByTestId('appearance-toggle');
      const saveBtn = page.getByTestId('save-hearing-result-btn');
      await expectTouchTarget(themeBtn, 44);
      await expectTouchTarget(saveBtn, 44);

      const initialTheme = await page.evaluate(() => document.documentElement.dataset.diwanTheme);
      if (initialTheme !== 'dark') {
        await themeBtn.click();
        switchedToDark = true;
      }
      await expect(page.locator('html')).toHaveAttribute('data-diwan-theme', 'dark');
      await expect(overflowNotice).toBeVisible();
      await expectNoPageOverflow(page);
      await expectTouchTarget(saveBtn, 44);
    } finally {
      if (switchedToDark) {
        const themeBtn = page.getByTestId('appearance-toggle');
        if ((await themeBtn.count()) > 0) {
          await themeBtn.click().catch(() => {});
        }
      }
      await cleanupMatterTree(localMatterIds);
      for (const id of localMatterIds) {
        const idx = createdMatterIds.indexOf(id);
        if (idx >= 0) createdMatterIds.splice(idx, 1);
      }
    }
  });
});
