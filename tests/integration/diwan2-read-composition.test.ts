import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString, parseCalendarDateToUtcDate } from '@/lib/cairo-date';
import { validateAssembledPrintSnapshot } from '@/lib/home-print-consistency';
import { resolvePinnedMattersInBatches } from '@/lib/pinned-matters-batch';
import { AuthorizationError } from '@/modules/identity/types';
import {
  addProceeding,
  getMatterDetailExtras,
  listMattersByIds,
  MatterValidationError,
  NotFoundError,
  openMatter,
} from '@/modules/matters';
import { saveParty, searchParties } from '@/modules/parties/service';
import { scheduleHearing } from '@/modules/scheduling';
import { listTodaySection } from '@/modules/productivity/today-sections';
import {
  cancelTask,
  completeTask,
  createTask,
  getHomeOverview,
  getTodayOverview,
  listAgenda,
  listHomePrintTasksPage,
  ProductivityValidationError,
} from '@/modules/productivity';
import { approveFeeAgreement, saveFeeAgreementDraft } from '@/modules/finance';
import {
  cleanupPartyFixtures,
  createSyntheticActor,
  createSyntheticMaintainer,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { deleteAuditEventsForTest } from '../helpers/test-db';

const describeDb = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL ? describe : describe.skip;

describeDb('T20 D daily list read projections', () => {
  it('D: guarded Cairo day totals, deduplicated previews and complete bounded lists', async () => {
    setupTestEncryptionKeys();
    const actor = createSyntheticActor();
    const db = getPrismaClient();
    const now = new Date('2009-01-14T22:10:00Z'); // 15 January in Cairo
    const today = new Date('2009-01-15T00:00:00Z');
    const past = new Date('2009-01-12T00:00:00Z');
    const next = new Date('2009-01-16T00:00:00Z');
    const id = crypto.randomUUID().slice(0, 8);
    const audit = { createdById: actor.id, updatedById: actor.id };
    await expect(listTodaySection(createSyntheticMaintainer(), 'tasks', 1, now)).rejects.toThrow();
    const matter = await db.matter.create({ data: {
      ...audit, fileCode: 'LO-D-' + id, title: 'قضية اختبار', kind: 'LITIGATION', status: 'ACTIVE',
    } });
    const courtIds: string[] = [];
    try {
      const court = await db.court.create({ data: { ...audit, name: 'محكمة اختبار ' + id } });
      courtIds.push(court.id);
      const proceeding = await db.proceeding.create({ data: {
        ...audit, matterId: matter.id, courtId: court.id, instance: 'FIRST_INSTANCE',
        numberText: '010', yearLabel: '2009', registerType: 'مدني', status: 'ACTIVE',
      } });
      const zero = await getTodayOverview(actor, { now });
      expect(zero.cairoToday).toBe('2009-01-15');
      expect(zero.agenda.hearings).toHaveLength(0);
      const linked = { ...audit, matterId: matter.id };
      const task = (i: number) => ({ ...linked, title: 'مهمة ' + i, dueDate: today });
      await db.task.createMany({ data: Array.from({ length: 200 }, (_, i) => task(i)) });
      const atCap = await getTodayOverview(actor, { now });
      expect(atCap.agenda.datedTasks).toHaveLength(200);
      expect(atCap.agenda.dailyOverflow?.tasks).toBeUndefined();
      await db.task.createMany({ data: [
        ...Array.from({ length: 105 }, (_, i) => task(i + 200)),
        { ...task(305), dueDate: next },
        { ...task(306), dueDate: null },
      ] });
      await db.deadline.createMany({ data: Array.from({ length: 204 }, (_, i) => ({
        ...linked, title: 'موعد ' + i, dueDate: i === 203 ? today : past,
        status: 'CONFIRMED' as const, source: 'اختبار', basisNotes: 'مراجعة',
        confirmedById: actor.id, confirmedByName: actor.name, confirmedAt: now,
      })) });
      await db.hearing.createMany({ data: Array.from({ length: 120 }, (_, i) => ({
        ...audit, proceedingId: proceeding.id, hearingDate: today, hearingTime: i === 0 ? '11:30' : null,
        status: 'SCHEDULED' as const,
      })) });
      const history = await getMatterDetailExtras(actor, matter.id);
      expect(history.hearingCount).toBe(120);
      expect(history.hearings).toHaveLength(100);
      await db.hearing.createMany({ data: Array.from({ length: 81 }, () => ({
        ...audit, proceedingId: proceeding.id, hearingDate: today, status: 'SCHEDULED' as const,
      })) });
      const { agenda, operatingAlerts } = await getTodayOverview(actor, { now });
      expect(agenda.dailyOverflow).toMatchObject({ hearings: 201, untimed: 200, deadlines: 204, tasks: 305 });
      expect(agenda.dailyOverflow?.undated).toBeUndefined();
      expect(agenda.overdueDeadlines).toHaveLength(200);
      expect(agenda.confirmedDeadlines).toHaveLength(1);
      expect(operatingAlerts.overdueDeadlinesCount).toBe(203);
      expect(agenda.datedTasks).toHaveLength(200);
      for (const [section, total] of [['tasks', 305], ['deadlines', 204], ['hearings', 201], ['untimed', 200]] as const) {
        const ids = new Set<string>();
        for (let page = 1; page <= Math.ceil(total / 50); page++) {
          const results = await listTodaySection(actor, section, page, now);
          expect(results.hasNext).toBe(page * 50 < total);
          expect(results.rows.length).toBeLessThanOrEqual(50);
          results.rows.forEach(row => ids.add(row.id));
        }
        expect(ids.size).toBe(total);
      }

      // A new Cairo day must never apply page two's offset to a different date.
      const before = new Date('2009-01-15T21:59:00Z');
      const after = new Date('2009-01-15T22:01:00Z');
      const tomorrow = await listTodaySection(actor, 'tomorrow', 1, before);
      expect(tomorrow.date).toBe('2009-01-16');
      expect(await listTodaySection(actor, 'tomorrow', 2, after, tomorrow.date))
        .toMatchObject({ stale: true, rows: [], hasNext: false });
      expect(await listTodaySection(actor, 'tasks', 2, after, '2009-01-15'))
        .toMatchObject({ stale: true, rows: [] });

      const otherCourt = await db.court.create({ data: { ...audit, name: 'محكمة ثانية ' + id } });
      courtIds.push(otherCourt.id);
      const other = await db.proceeding.create({ data: {
        ...audit, matterId: matter.id, courtId: otherCourt.id, instance: 'FIRST_INSTANCE',
        numberText: '011', yearLabel: '2009', registerType: 'مدني', status: 'ACTIVE',
      } });
      const scheduled = { ...audit, hearingDate: next, status: 'SCHEDULED' as const };
      await db.hearing.createMany({ data: Array.from({ length: 200 }, () => ({
        ...scheduled, proceedingId: proceeding.id, hearingTime: '09:00',
      })) });
      const future = await db.hearing.create({ data: {
        ...scheduled, proceedingId: other.id, hearingTime: '15:00',
      } });
      const noon = new Date('2009-01-16T10:00:00Z');
      const overflow = (await getTodayOverview(actor, { now: noon })).agenda;
      expect(overflow.hearings).toHaveLength(200);
      expect(overflow.nextOutsidePreview?.id).toBe(future.id);
      expect(overflow.sameDayCourtConflicts[0]?.fullDay).toEqual({ total: 201, simultaneousTimes: [] });
      await db.hearing.create({ data: { ...scheduled, proceedingId: proceeding.id, hearingTime: '15:00' } });
      const month = await listAgenda(actor, { view: 'month', anchorDate: '2009-01-16' });
      expect(month.conflictDaysTotal).toBe(1);
      expect(month.sameDayCourtConflicts[0]).toMatchObject({
        date: '2009-01-16', hearingIds: [], fullDay: { total: 202, simultaneousTimes: ['15:00'] },
      });
      const last = await listTodaySection(actor, 'court-day', 5, now, '2009-01-16');
      expect(last.rows).toHaveLength(2);
      expect(last.rows.every(row => row.simultaneous)).toBe(true);
      expect(last.rows.map(row => row.href)).toContain('/hearings/' + future.id);
      const filtered = await listAgenda(actor, { view: 'month', anchorDate: '2009-01-16', courtId: court.id });
      expect(filtered.sameDayCourtConflicts).toEqual([]);
      await expect(listTodaySection(createSyntheticMaintainer(), 'court-day', 1, now, '2009-01-16')).rejects.toThrow();
    } finally {
      await cleanupMatterFixtures(db, [matter.id]);
      await cleanupReferenceFixtures(db, { courtIds });
    }
  }, 30_000);
});

describeDb('Diwan 2.0 read composition integration tests (real PostgreSQL)', () => {
  const prisma = getPrismaClient();
  const ts = Date.now();
  const ownerId = `diwan2-owner-${ts}`;
  const owner = createSyntheticActor({
    id: ownerId,
    name: `الأستاذ سامي اختبار ${ts}`,
    email: `diwan2-owner-${ts}@lawoffice.test`,
  });
  const maintainer = createSyntheticMaintainer({
    id: `diwan2-maintainer-${ts}`,
    email: `diwan2-maintainer-${ts}@lawoffice.test`,
  });

  const fixedNow = new Date('2026-12-20T10:00:00.000Z');
  const cairoToday = getCairoTodayDateString(fixedNow);
  const tomorrowDate = addCairoDays(cairoToday, 1);

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];
  const createdLocationIds: string[] = [];
  const createdAuditIds: string[] = [];
  const createdStandaloneTaskIds: string[] = [];

  let courtFirstId = '';
  let courtAppealId = '';
  let locationId = '';
  let partyId = '';
  let matterId = '';
  let firstProceedingId = '';
  let appealProceedingId = '';
  let firstHearingId = '';
  let appealHearingId = '';
  let tomorrowHearingId = '';

  beforeAll(async () => {
    setupTestEncryptionKeys();

    await prisma.user.create({
      data: {
        id: owner.id,
        name: owner.name,
        email: owner.email,
        role: 'OWNER',
        emailVerified: true,
        twoFactorEnabled: true,
      },
    });

    const court1 = await prisma.court.create({
      data: {
        name: `محكمة ابتدائي ديوان2 ${ts}`,
        nameNormalized: `محكمه ابتدائي ديوان2 ${ts}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const court2 = await prisma.court.create({
      data: {
        name: `محكمة استئناف ديوان2 ${ts}`,
        nameNormalized: `محكمه استئناف ديوان2 ${ts}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtFirstId = court1.id;
    courtAppealId = court2.id;
    createdCourtIds.push(court1.id, court2.id);

    const loc = await prisma.storageLocation.create({
      data: {
        name: `خزانة ملفات ديوان2 ${ts}`,
        nameNormalized: `خزانه ملفات ديوان2 ${ts}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    locationId = loc.id;
    createdLocationIds.push(loc.id);

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل تجريبي ديوان2 ${ts}`,
        nameNormalized: `موكل تجريبي ديوان2 ${ts}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = party.id;
    createdPartyIds.push(party.id);

    const opened = await openMatter(owner, {
      title: `قضية ديوان2 الرئيسية ${ts}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
      initialClientId: partyId,
      paperLocationId: locationId,
      idempotencyKey: crypto.randomUUID(),
    });
    matterId = opened.matter.id;
    createdMatterIds.push(matterId);

    const matterParty = await prisma.matterParty.findFirstOrThrow({
      where: { matterId, partyId, role: 'CLIENT' },
      select: { id: true },
    });

    const p1 = await addProceeding(owner, {
      matterId,
      courtId: courtFirstId,
      instance: 'FIRST_INSTANCE',
      numberText: '1101',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      idempotencyKey: crypto.randomUUID(),
    });
    firstProceedingId = p1.id;

    const p2 = await addProceeding(owner, {
      matterId,
      courtId: courtAppealId,
      instance: 'APPEAL',
      parentProceedingId: firstProceedingId,
      numberText: '2202',
      yearLabel: '2026',
      registerType: 'استئناف مدني',
      idempotencyKey: crypto.randomUUID(),
    });
    appealProceedingId = p2.id;

    const h1 = await scheduleHearing(owner, {
      proceedingId: firstProceedingId,
      hearingDate: cairoToday,
      hearingTime: '09:30',
      purpose: 'جلسة أول درجة',
      idempotencyKey: crypto.randomUUID(),
    });
    firstHearingId = h1.id;

    // Seed a synthetic hearing result revision directly to verify latestResultSummary
    await prisma.hearingResult.create({
      data: {
        hearingId: firstHearingId,
        decisionText: 'حجز للحكم أول درجة',
        summary: 'ملخص حكم أول درجة التجريبي',
        nextDateDisposition: 'NONE',
        recordedAt: fixedNow,
        revision: 1,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const h2 = await scheduleHearing(owner, {
      proceedingId: appealProceedingId,
      hearingDate: tomorrowDate,
      hearingTime: '11:00',
      purpose: 'جلسة استئناف الغد',
      idempotencyKey: crypto.randomUUID(),
    });
    appealHearingId = h2.id;
    tomorrowHearingId = h2.id;

    // Today's tasks: 1 OPEN, 1 DONE, 1 CANCELLED -> truthful done=1, total=2
    await createTask(owner, {
      title: `مهمة مفتوحة اليوم ${ts}`,
      matterId,
      dueDate: cairoToday,
      dueTime: '10:00',
      priority: 'HIGH',
      idempotencyKey: crypto.randomUUID(),
    });
    const doneTask = await createTask(owner, {
      title: `مهمة منجزة اليوم ${ts}`,
      matterId,
      dueDate: cairoToday,
      dueTime: '08:30',
      priority: 'NORMAL',
      idempotencyKey: crypto.randomUUID(),
    });
    await completeTask(owner, {
      taskId: doneTask.id,
      expectedVersion: doneTask.version,
      idempotencyKey: crypto.randomUUID(),
    });
    const cancelledTask = await createTask(owner, {
      title: `مهمة ملغاة اليوم ${ts}`,
      matterId,
      dueDate: cairoToday,
      priority: 'LOW',
      idempotencyKey: crypto.randomUUID(),
    });
    await cancelTask(owner, {
      taskId: cancelledTask.id,
      expectedVersion: cancelledTask.version,
      reason: 'اختبار استبعاد المهمة الملغاة',
      idempotencyKey: crypto.randomUUID(),
    });

    // Fee agreement (15,000 EGP = 1_500_000 piastres) to confirm finance summary returns exact string piastres
    const draft = await saveFeeAgreementDraft(owner, {
      matterId,
      clientMatterPartyId: matterParty.id,
      description: `أتعاب اختبار ديوان2 ${ts}`,
      totalAmountPiastres: '1500000',
      agreementDate: cairoToday,
      chargingMethod: 'FIXED',
      idempotencyKey: crypto.randomUUID(),
    });
    await approveFeeAgreement(owner, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: cairoToday,
      installments: [
        {
          description: 'الدفعة الأولى',
          dueDate: cairoToday,
          amountPiastres: '1500000',
        },
      ],
      idempotencyKey: crypto.randomUUID(),
    });

    // Seed synthetic REVEAL_IDENTITY and auth audit events with sensitive changedFields
    // to prove neither feed leaks them.
    const secretReveal = await prisma.auditEvent.create({
      data: {
        userId: owner.id,
        action: 'REVEAL_IDENTITY',
        entityType: 'PartyIdentity',
        entityId: partyId,
        changedFields: { secretNationalId: '29901011234567' },
        createdAt: new Date(fixedNow.getTime() + 60_000),
      },
    });
    const secretMatterAudit = await prisma.auditEvent.create({
      data: {
        userId: owner.id,
        action: 'UPDATE_MATTER',
        entityType: 'Matter',
        entityId: matterId,
        changedFields: { secretMarker: 'MUST_NOT_LEAK_CHANGED_FIELDS' },
        createdAt: new Date(fixedNow.getTime() + 30_000),
      },
    });
    const sessionRevoke = await prisma.auditEvent.create({
      data: {
        userId: owner.id,
        action: 'REVOKE_SESSION',
        entityType: 'Session',
        entityId: 'session-secret-001',
        changedFields: { token: 'SUPER_SECRET_SESSION_TOKEN' },
        createdAt: new Date(fixedNow.getTime() + 45_000),
      },
    });
    createdAuditIds.push(secretReveal.id, secretMatterAudit.id, sessionRevoke.id);
  });

  afterAll(async () => {
    try {
      if (createdAuditIds.length > 0) {
        await deleteAuditEventsForTest(prisma, { id: { in: createdAuditIds } });
      }
      if (createdStandaloneTaskIds.length > 0) {
        await prisma.task.deleteMany({ where: { id: { in: createdStandaloneTaskIds } } });
      }
      if (createdMatterIds.length > 0) {
        await cleanupMatterFixtures(prisma, createdMatterIds);
      }
      if (createdPartyIds.length > 0) {
        await cleanupPartyFixtures(prisma, createdPartyIds);
      }
      await cleanupReferenceFixtures(prisma, {
        courtIds: createdCourtIds,
        storageLocationIds: createdLocationIds,
      });
      await prisma.user.deleteMany({ where: { id: owner.id } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('returns truthful HomeOverviewDTO for OWNER without leaking changedFields or security events', async () => {
    const overview = await getHomeOverview(owner, { now: fixedNow });

    expect(overview.cairoToday).toBe(cairoToday);
    expect(overview.tomorrowDate).toBe(tomorrowDate);

    // Truthful task progress excludes CANCELLED tasks and includes DONE
    const ourTasks = overview.todayTasks.filter((t) => t.matterId === matterId);
    expect(ourTasks).toHaveLength(2);
    expect(ourTasks.some((t) => t.status === 'DONE')).toBe(true);
    expect(ourTasks.some((t) => t.status === 'OPEN')).toBe(true);
    expect(ourTasks.some((t) => t.status === 'CANCELLED')).toBe(false);
    expect(overview.todayTasksTotal).toBeGreaterThanOrEqual(2);
    expect(overview.todayTasksCompleted).toBeGreaterThanOrEqual(1);
    expect(overview.todayTasksCompleted).toBeLessThanOrEqual(overview.todayTasksTotal);

    // Tomorrow's hearings
    expect(overview.tomorrowHearings.some((h) => h.id === tomorrowHearingId)).toBe(true);

    // Recent active matters include primaryClientName and paperLocationName
    const ourMatter = overview.recentActiveMatters.find((m) => m.id === matterId);
    expect(ourMatter).toBeDefined();
    expect(ourMatter?.primaryClientName).toContain('موكل تجريبي ديوان2');
    expect(ourMatter?.paperLocationName).toContain('خزانة ملفات ديوان2');

    // 5-line finance summary uses exact stringified piastres
    expect(overview.financeUnavailable).toBe(false);
    expect(overview.financeSummary).not.toBeNull();
    expect(overview.financeSummary?.currency).toBe('EGP');
    expect(BigInt(overview.financeSummary!.feesChargedPiastres)).toBeGreaterThanOrEqual(1500000n);
    expect(typeof overview.financeSummary!.feesDuePiastres).toBe('string');
    expect(typeof overview.financeSummary!.expensesDuePiastres).toBe('string');
    expect(typeof overview.financeSummary!.advanceAvailablePiastres).toBe('string');

    // Safe activity feed excludes REVEAL_IDENTITY, REVOKE_SESSION, changedFields, and userId
    expect(overview.recentActivity.length).toBeGreaterThan(0);
    expect(overview.recentActivity.length).toBeLessThanOrEqual(10);
    const serializedActivity = JSON.stringify(overview.recentActivity);
    expect(serializedActivity).not.toContain('REVEAL_IDENTITY');
    expect(serializedActivity).not.toContain('REVOKE_SESSION');
    expect(serializedActivity).not.toContain('MUST_NOT_LEAK_CHANGED_FIELDS');
    expect(serializedActivity).not.toContain('SUPER_SECRET_SESSION_TOKEN');
    expect(serializedActivity).not.toContain('29901011234567');
    expect(serializedActivity).not.toContain('changedFields');
    expect(serializedActivity).not.toContain('userId');
  });

  it('keeps FIRST_INSTANCE vs APPEAL hearings separated and sanitizes activity in getMatterDetailExtras', async () => {
    const extras = await getMatterDetailExtras(owner, matterId);
    expect(extras.matterId).toBe(matterId);

    const hFirst = extras.hearings.find((h) => h.id === firstHearingId);
    const hAppeal = extras.hearings.find((h) => h.id === appealHearingId);

    expect(hFirst).toBeDefined();
    expect(hAppeal).toBeDefined();
    expect(hFirst?.proceedingId).toBe(firstProceedingId);
    expect(hFirst?.instance).toBe('FIRST_INSTANCE');
    expect(hFirst?.courtName).toContain('ابتدائي');
    expect(hFirst?.latestResultSummary).toBe('ملخص حكم أول درجة التجريبي');

    expect(hAppeal?.proceedingId).toBe(appealProceedingId);
    expect(hAppeal?.instance).toBe('APPEAL');
    expect(hAppeal?.courtName).toContain('استئناف');
    expect(hAppeal?.latestResultSummary).toBeNull();
    expect(hFirst?.proceedingId).not.toBe(hAppeal?.proceedingId);

    // Activity includes matter update with actor display name only, never changedFields/userId/email
    expect(extras.activity.length).toBeGreaterThan(0);
    const updateEntry = extras.activity.find((a) => a.action === 'UPDATE_MATTER');
    expect(updateEntry).toBeDefined();
    expect(updateEntry?.actorName).toBe(owner.name);
    expect(updateEntry?.label).toBe('تحديث بيانات ملف قضية');

    const serialized = JSON.stringify(extras.activity);
    expect(serialized).not.toContain('MUST_NOT_LEAK_CHANGED_FIELDS');
    expect(serialized).not.toContain('REVEAL_IDENTITY');
    expect(serialized).not.toContain('REVOKE_SESSION');
    expect(serialized).not.toContain(owner.email);
    expect(serialized).not.toContain('changedFields');
    expect(serialized).not.toContain('userId');
  });

  it('validates UUID and NotFoundError for OWNER and denies MAINTAINER strictly', async () => {
    await expect(getHomeOverview(maintainer, { now: fixedNow })).rejects.toBeInstanceOf(
      AuthorizationError
    );
    await expect(getMatterDetailExtras(maintainer, matterId)).rejects.toBeInstanceOf(
      AuthorizationError
    );
    await expect(getMatterDetailExtras(owner, 'invalid-id')).rejects.toBeInstanceOf(
      MatterValidationError
    );
    await expect(
      getMatterDetailExtras(owner, '00000000-0000-4000-8000-000000000099')
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('R06: paginates complete daily print tasks while keeping getHomeOverview capped at 50', async () => {
    const r06Date = '2026-12-25';
    const r06EmptyDate = '2026-12-26';
    const r06OtherDate = '2026-12-24';
    const r06Now = new Date('2026-12-25T10:00:00.000Z');
    const r06DateUtc = parseCalendarDateToUtcDate(r06Date)!;
    const r06OtherUtc = parseCalendarDateToUtcDate(r06OtherDate)!;

    // 0 tasks on empty date
    const emptyPage = await listHomePrintTasksPage(owner, { date: r06EmptyDate });
    expect(emptyPage).toEqual({
      cairoDate: r06EmptyDate,
      items: [],
      total: 0,
      completedCount: 0,
      page: 1,
      limit: 100,
      totalPages: 1,
      hasMore: false,
      datasetFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    // Validation and authorization checks
    await expect(listHomePrintTasksPage(maintainer, { date: r06Date })).rejects.toBeInstanceOf(
      AuthorizationError
    );
    await expect(listHomePrintTasksPage(owner, { date: '2026-02-30' })).rejects.toBeInstanceOf(
      ProductivityValidationError
    );
    await expect(listHomePrintTasksPage(owner, { date: 'bad-date' })).rejects.toBeInstanceOf(
      ProductivityValidationError
    );
    await expect(listHomePrintTasksPage(owner, { date: r06Date, page: 0 })).rejects.toBeInstanceOf(
      ProductivityValidationError
    );
    await expect(listHomePrintTasksPage(owner, { date: r06Date, limit: 101 })).rejects.toBeInstanceOf(
      ProductivityValidationError
    );

    // Seed 54 visible tasks (3 DONE, 51 OPEN) + 1 CANCELLED on r06Date + 1 OPEN on r06OtherDate
    const seededIds: string[] = [];
    const baseTimeMs = new Date('2026-12-20T08:00:00.000Z').getTime();
    const taskRows = Array.from({ length: 54 }, (_, i) => {
      const id = crypto.randomUUID();
      seededIds.push(id);
      const isDone = i < 3;
      const hour = String(8 + (i % 10)).padStart(2, '0');
      const min = String(i % 60).padStart(2, '0');
      return {
        id,
        title: `مهمة طباعة ${String(i + 1).padStart(2, '0')} ${ts}`,
        matterId,
        dueDate: r06DateUtc,
        dueTime: i < 40 ? `${hour}:${min}` : null,
        priority: 'NORMAL' as 'NORMAL' | 'LOW',
        status: isDone ? ('DONE' as const) : ('OPEN' as const),
        completedAt: isDone ? r06Now : null,
        completedById: isDone ? owner.id : null,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseTimeMs + i * 1000),
      };
    });
    const cancelledId = crypto.randomUUID();
    const otherDateId = crypto.randomUUID();
    seededIds.push(cancelledId, otherDateId);
    taskRows.push(
      {
        id: cancelledId,
        title: `مهمة ملغاة طباعة ${ts}`,
        matterId,
        dueDate: r06DateUtc,
        dueTime: '09:00',
        priority: 'LOW',
        status: 'OPEN',
        completedAt: null,
        completedById: null,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseTimeMs + 90_000),
      },
      {
        id: otherDateId,
        title: `مهمة يوم آخر ${ts}`,
        matterId,
        dueDate: r06OtherUtc,
        dueTime: '09:00',
        priority: 'NORMAL',
        status: 'OPEN',
        completedAt: null,
        completedById: null,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseTimeMs + 95_000),
      }
    );
    await prisma.task.createMany({ data: taskRows });
    await prisma.task.update({ where: { id: cancelledId }, data: { status: 'CANCELLED' } });
    createdStandaloneTaskIds.push(...seededIds);

    // getHomeOverview stays capped at 50 while reporting truthful total 54 and completed 3
    const overview = await getHomeOverview(owner, { now: r06Now });
    expect(overview.todayTasks).toHaveLength(50);
    expect(overview.todayTasksTotal).toBe(54);
    expect(overview.todayTasksCompleted).toBe(3);

    // Exact 50/51/54 pagination checks with stable disjoint ordering
    const page1 = await listHomePrintTasksPage(owner, { date: r06Date, page: 1, limit: 50 });
    const page2 = await listHomePrintTasksPage(owner, { date: r06Date, page: 2, limit: 50 });
    expect(page1.items).toHaveLength(50);
    expect(page1.total).toBe(54);
    expect(page1.completedCount).toBe(3);
    expect(page1.totalPages).toBe(2);
    expect(page1.hasMore).toBe(true);

    expect(page2.items).toHaveLength(4);
    expect(page2.total).toBe(54);
    expect(page2.completedCount).toBe(3);
    expect(page2.totalPages).toBe(2);
    expect(page2.hasMore).toBe(false);

    const p1Ids = page1.items.map((t) => t.id);
    const p2Ids = page2.items.map((t) => t.id);
    const union = new Set([...p1Ids, ...p2Ids]);
    expect(union.size).toBe(54);
    expect(union.has(cancelledId)).toBe(false);
    expect(union.has(otherDateId)).toBe(false);

    // Matches getHomeOverview ordering for first 50 items
    expect(p1Ids).toEqual(overview.todayTasks.map((t) => t.id));

    // Page of 51 boundary
    const page51 = await listHomePrintTasksPage(owner, { date: r06Date, page: 1, limit: 51 });
    expect(page51.items).toHaveLength(51);
    expect(page51.hasMore).toBe(true);

    // Single page with default limit 100 returns all 54
    const allPage = await listHomePrintTasksPage(owner, { date: r06Date });
    expect(allPage.items).toHaveLength(54);
    expect(allPage.totalPages).toBe(1);
    expect(allPage.hasMore).toBe(false);
  });

  it('R07: resolves pinned matters by ID independently of recency, preserves order, caps at 50, and enforces auth', async () => {
    // Seed 37 synthetic active matters directly with deterministic createdAt order
    const oldestCode = `R07-${ts}-041`;
    const seededMatterIds: string[] = [];
    const baseMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const matterRows = Array.from({ length: 37 }, (_, i) => {
      const id = crypto.randomUUID();
      seededMatterIds.push(id);
      return {
        id,
        fileCode: i === 0 ? oldestCode : `R07-${ts}-${String(i + 1).padStart(3, '0')}`,
        title: `ملف مثبت ${i + 1} ${ts}`,
        titleNormalized: `ملف مثبت ${i + 1} ${ts}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseMs + i * 60_000),
      };
    });
    await prisma.matter.createMany({ data: matterRows });
    createdMatterIds.push(...seededMatterIds);

    const oldestId = seededMatterIds[0];
    const newestId = seededMatterIds[36];

    // Resolves older matter even among 37+ matters, deduplicates, strips invalid/missing, preserves order
    const resolved = await listMattersByIds(owner, [
      'not-a-uuid',
      newestId,
      oldestId,
      oldestId.toUpperCase(),
      '00000000-0000-4000-8000-000000000088',
    ]);
    expect(resolved.map((m) => m.id)).toEqual([newestId, oldestId]);
    expect(resolved[1]?.fileCode).toBe(oldestCode);

    // Caps at 50 IDs
    const sixtyIds = [
      oldestId,
      ...Array.from({ length: 58 }, () => crypto.randomUUID()),
      newestId,
    ];
    const capped = await listMattersByIds(owner, sixtyIds);
    expect(capped.map((m) => m.id)).toEqual([oldestId]);

    // Empty / invalid only returns []
    expect(await listMattersByIds(owner, [])).toEqual([]);
    expect(await listMattersByIds(owner, ['invalid'])).toEqual([]);

    // Unauthorized actor denied
    await expect(listMattersByIds(maintainer, [oldestId])).rejects.toBeInstanceOf(
      AuthorizationError
    );
  });

  it('R08: searches parties by fileCode/proceeding number (ASCII & Arabic digits), filters scoped roles, deduplicates, and hides finance fields', async () => {
    const token = `R08${String(ts).slice(-6)}`;
    const dualParty = await saveParty(owner, {
      kind: 'PERSON',
      name: `طرف مزدوج الصفه ${token}`,
      primaryPhone: '01200011223',
      idempotencyKey: crypto.randomUUID(),
    });
    const clientOnlyParty = await saveParty(owner, {
      kind: 'PERSON',
      name: `موكل منفرد ${token}`,
      primaryPhone: '01200011224',
      idempotencyKey: crypto.randomUUID(),
    });
    const unrelatedParty = await saveParty(owner, {
      kind: 'PERSON',
      name: `طرف غير مرتبط ${token}`,
      primaryPhone: '01200011225',
      idempotencyKey: crypto.randomUUID(),
    });
    createdPartyIds.push(dualParty.party.id, clientOnlyParty.party.id, unrelatedParty.party.id);

    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    const fileCodeA = `2026-041-${token}`;
    const fileCodeB = `2026-042-${token}`;
    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: fileCodeA,
          title: `قضية بحث أ ${token}`,
          titleNormalized: `قضيه بحث ا ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: fileCodeB,
          title: `قضية بحث ب ${token}`,
          titleNormalized: `قضيه بحث ب ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });
    createdMatterIds.push(matterAId, matterBId);

    await prisma.matterParty.createMany({
      data: [
        {
          matterId: matterAId,
          partyId: dualParty.party.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          matterId: matterBId,
          partyId: dualParty.party.id,
          role: 'OPPONENT',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          matterId: matterBId,
          partyId: clientOnlyParty.party.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });

    // Two matching proceedings on matterA for dualParty to prove deduplication before count & paging
    await addProceeding(owner, {
      matterId: matterAId,
      courtId: courtFirstId,
      instance: 'FIRST_INSTANCE',
      numberText: '1420',
      yearLabel: '2025',
      registerType: 'مدني',
      idempotencyKey: crypto.randomUUID(),
    });
    await addProceeding(owner, {
      matterId: matterAId,
      courtId: courtAppealId,
      instance: 'APPEAL',
      numberText: '1420',
      yearLabel: '2026',
      registerType: 'استئناف',
      idempotencyKey: crypto.randomUUID(),
    });
    await addProceeding(owner, {
      matterId: matterBId,
      courtId: courtFirstId,
      instance: 'FIRST_INSTANCE',
      numberText: '7771',
      yearLabel: '2026',
      registerType: 'تجاري',
      idempotencyKey: crypto.randomUUID(),
    });

    // Match by fileCode
    const byFileCode = await searchParties(owner, { query: fileCodeA });
    expect(byFileCode.parties.map((p) => p.id)).toEqual([dualParty.party.id]);
    expect(byFileCode.totalCount).toBe(1);
    expect(byFileCode.parties[0]?.matterRoles).toEqual(['CLIENT', 'OPPONENT']);

    // Match by proceeding number (ASCII) — deduplicated across 2 proceedings
    const byProcAscii = await searchParties(owner, { query: '1420' });
    const dualMatchesAscii = byProcAscii.parties.filter((p) => p.id === dualParty.party.id);
    expect(dualMatchesAscii).toHaveLength(1);
    expect(byProcAscii.parties.some((p) => p.id === unrelatedParty.party.id)).toBe(false);

    // Match by proceeding number (Eastern Arabic digits)
    const byProcArabic = await searchParties(owner, { query: '١٤٢٠' });
    expect(byProcArabic.parties.some((p) => p.id === dualParty.party.id)).toBe(true);
    expect(byProcArabic.parties.some((p) => p.id === clientOnlyParty.party.id)).toBe(false);

    // Match by docket pair 1420/2025
    const byPair = await searchParties(owner, { query: '1420/2025' });
    expect(byPair.parties.filter((p) => p.id === dualParty.party.id)).toHaveLength(1);
    expect(byPair.parties.some((p) => p.id === clientOnlyParty.party.id)).toBe(false);
    expect(byPair.parties.some((p) => p.id === unrelatedParty.party.id)).toBe(false);

    // Matter-scoped role filters: dualParty appears in BOTH CLIENT and OPPONENT
    const asClient = await searchParties(owner, { query: token, role: 'CLIENT' });
    expect(asClient.parties.map((p) => p.id).sort()).toEqual(
      [dualParty.party.id, clientOnlyParty.party.id].sort()
    );
    const asOpponent = await searchParties(owner, { query: token, role: 'OPPONENT' });
    expect(asOpponent.parties.map((p) => p.id)).toEqual([dualParty.party.id]);

    // Existing name & phone search still works
    const byName = await searchParties(owner, { query: `طرف غير مرتبط ${token}` });
    expect(byName.parties.map((p) => p.id)).toEqual([unrelatedParty.party.id]);
    const byPhone = await searchParties(owner, { query: '01200011225' });
    expect(byPhone.parties.some((p) => p.id === unrelatedParty.party.id)).toBe(true);

    // Zero financial fields leaked
    const serialized = JSON.stringify(byFileCode.parties[0]);
    expect(serialized).not.toContain('piastres');
    expect(serialized).not.toContain('Piastres');
    expect(serialized).not.toContain('billingEnabled');
    expect(serialized).not.toContain('balance');
    expect(serialized).not.toContain('feesDue');
  });

  it('D2-R2-R08a: scopes party role filter to the matching matter/proceeding, handles archives, pagination, kind filter, and hides finance fields', async () => {
    const token = `D2R2R08A${String(ts).slice(-6)}`;
    const phoneBase = `015${String(ts).slice(-7)}`;

    const partyX = await saveParty(owner, {
      kind: 'PERSON',
      name: `طرف سين سكوب ${token}`,
      primaryPhone: `${phoneBase}1`,
      idempotencyKey: crypto.randomUUID(),
    });
    const partyY = await saveParty(owner, {
      kind: 'ORGANIZATION',
      name: `شركة صاد سكوب ${token}`,
      primaryPhone: `${phoneBase}2`,
      idempotencyKey: crypto.randomUUID(),
    });
    const partyZ = await saveParty(owner, {
      kind: 'PERSON',
      name: `طرف عين سكوب ${token}`,
      primaryPhone: `${phoneBase}3`,
      idempotencyKey: crypto.randomUUID(),
    });
    createdPartyIds.push(partyX.party.id, partyY.party.id, partyZ.party.id);

    const matterAId = crypto.randomUUID();
    const matterBId = crypto.randomUUID();
    const fileCodeA = `2026-041-${token}`;
    const fileCodeB = `PX-0002-${token}`;

    await prisma.matter.createMany({
      data: [
        {
          id: matterAId,
          fileCode: fileCodeA,
          title: `قضية سكوب أ ${token}`,
          titleNormalized: `قضيه سكوب ا ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          id: matterBId,
          fileCode: fileCodeB,
          title: `قضية سكوب ب ${token}`,
          titleNormalized: `قضيه سكوب ب ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });
    createdMatterIds.push(matterAId, matterBId);

    // Matter A: X = CLIENT, Y = OPPONENT
    // Matter B: X = OPPONENT, Z = CLIENT
    await prisma.matterParty.createMany({
      data: [
        {
          matterId: matterAId,
          partyId: partyX.party.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          matterId: matterAId,
          partyId: partyY.party.id,
          role: 'OPPONENT',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          matterId: matterBId,
          partyId: partyX.party.id,
          role: 'OPPONENT',
          createdById: owner.id,
          updatedById: owner.id,
        },
        {
          matterId: matterBId,
          partyId: partyZ.party.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
      ],
    });

    // Two matching proceedings on Matter A (1420/2025 & 1420/2026) and distinct proceeding on Matter B (8831/2025)
    const procA1 = await addProceeding(owner, {
      matterId: matterAId,
      courtId: courtFirstId,
      instance: 'FIRST_INSTANCE',
      numberText: '1420',
      yearLabel: '2025',
      registerType: 'مدني',
      idempotencyKey: crypto.randomUUID(),
    });
    await addProceeding(owner, {
      matterId: matterAId,
      courtId: courtAppealId,
      instance: 'APPEAL',
      numberText: '1420',
      yearLabel: '2026',
      registerType: 'استئناف',
      idempotencyKey: crypto.randomUUID(),
    });
    await addProceeding(owner, {
      matterId: matterBId,
      courtId: courtFirstId,
      instance: 'FIRST_INSTANCE',
      numberText: '8831',
      yearLabel: '2025',
      registerType: 'تجاري',
      idempotencyKey: crypto.randomUUID(),
    });

    // 1. fileCodeA + OPPONENT -> EXACTLY [Y], totalCount: 1
    const fileCodeAOpp = await searchParties(owner, { query: fileCodeA, role: 'OPPONENT' });
    expect(fileCodeAOpp.parties.map((p) => p.id)).toEqual([partyY.party.id]);
    expect(fileCodeAOpp.totalCount).toBe(1);

    // 2. 1420 / ١٤٢٠ / 1420/2025 + OPPONENT -> contains Y (deduplicated), excludes X and Z
    for (const procQuery of ['1420', '١٤٢٠', '1420/2025']) {
      const res = await searchParties(owner, { query: procQuery, role: 'OPPONENT' });
      expect(res.parties.filter((p) => p.id === partyY.party.id)).toHaveLength(1);
      expect(res.parties.some((p) => p.id === partyX.party.id)).toBe(false);
      expect(res.parties.some((p) => p.id === partyZ.party.id)).toBe(false);
    }

    // 3. fileCodeA + CLIENT -> EXACTLY [X], totalCount: 1
    const fileCodeAClient = await searchParties(owner, { query: fileCodeA, role: 'CLIENT' });
    expect(fileCodeAClient.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(fileCodeAClient.totalCount).toBe(1);

    // 4. fileCodeA + no role -> [X, Y] sorted, totalCount: 2
    const fileCodeAAll = await searchParties(owner, { query: fileCodeA });
    expect(fileCodeAAll.parties.map((p) => p.id).sort()).toEqual(
      [partyX.party.id, partyY.party.id].sort()
    );
    expect(fileCodeAAll.totalCount).toBe(2);

    // 5. fileCodeB + OPPONENT -> EXACTLY [X], totalCount: 1
    const fileCodeBOpp = await searchParties(owner, { query: fileCodeB, role: 'OPPONENT' });
    expect(fileCodeBOpp.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(fileCodeBOpp.totalCount).toBe(1);

    // 6. fileCodeB + CLIENT -> EXACTLY [Z], totalCount: 1
    const fileCodeBClient = await searchParties(owner, { query: fileCodeB, role: 'CLIENT' });
    expect(fileCodeBClient.parties.map((p) => p.id)).toEqual([partyZ.party.id]);
    expect(fileCodeBClient.totalCount).toBe(1);

    // 7. Kind filter (PERSON vs ORGANIZATION), standalone and combined with scoped role
    const fileCodeAPerson = await searchParties(owner, { query: fileCodeA, kind: 'PERSON' });
    expect(fileCodeAPerson.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(fileCodeAPerson.totalCount).toBe(1);

    const fileCodeAOrg = await searchParties(owner, { query: fileCodeA, kind: 'ORGANIZATION' });
    expect(fileCodeAOrg.parties.map((p) => p.id)).toEqual([partyY.party.id]);
    expect(fileCodeAOrg.totalCount).toBe(1);

    const fileCodeAOppPerson = await searchParties(owner, {
      query: fileCodeA,
      role: 'OPPONENT',
      kind: 'PERSON',
    });
    expect(fileCodeAOppPerson.parties).toEqual([]);
    expect(fileCodeAOppPerson.totalCount).toBe(0);

    const fileCodeAOppOrg = await searchParties(owner, {
      query: fileCodeA,
      role: 'OPPONENT',
      kind: 'ORGANIZATION',
    });
    expect(fileCodeAOppOrg.parties.map((p) => p.id)).toEqual([partyY.party.id]);
    expect(fileCodeAOppOrg.totalCount).toBe(1);

    // 9. Deduplication with second matching proceeding on Matter A before count & pagination
    const page1 = await searchParties(owner, { query: fileCodeA, page: 1, limit: 1 });
    const page2 = await searchParties(owner, { query: fileCodeA, page: 2, limit: 1 });
    expect(page1.totalCount).toBe(2);
    expect(page1.totalPages).toBe(2);
    expect(page1.parties).toHaveLength(1);
    expect(page2.totalCount).toBe(2);
    expect(page2.totalPages).toBe(2);
    expect(page2.parties).toHaveLength(1);
    expect(new Set([page1.parties[0]!.id, page2.parties[0]!.id])).toEqual(
      new Set([partyX.party.id, partyY.party.id])
    );

    const by1420NoRole = await searchParties(owner, { query: '1420' });
    expect(by1420NoRole.parties.filter((p) => p.id === partyY.party.id)).toHaveLength(1);
    expect(by1420NoRole.parties.filter((p) => p.id === partyX.party.id)).toHaveLength(1);

    // 10. Normal name/phone + role still works (X is OPPONENT on Matter B)
    const byNameOpp = await searchParties(owner, {
      query: `طرف سين سكوب ${token}`,
      role: 'OPPONENT',
    });
    expect(byNameOpp.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(byNameOpp.totalCount).toBe(1);

    const byPhoneOpp = await searchParties(owner, {
      query: `${phoneBase}1`,
      role: 'OPPONENT',
    });
    expect(byPhoneOpp.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(byPhoneOpp.totalCount).toBe(1);

    // 11. Zero finance fields leaked
    const serialized = JSON.stringify(fileCodeAAll.parties);
    expect(serialized).not.toContain('piastres');
    expect(serialized).not.toContain('Piastres');
    expect(serialized).not.toContain('billingEnabled');
    expect(serialized).not.toContain('balance');
    expect(serialized).not.toContain('feesDue');

    // 8. Archive handling: archived proceeding excluded when includeArchived=false, included when true
    const archivedAt = new Date('2026-12-20T12:00:00.000Z');
    await prisma.proceeding.update({
      where: { id: procA1.id },
      data: { archivedAt },
    });

    const procArchivedExcluded = await searchParties(owner, {
      query: '1420/2025',
      role: 'OPPONENT',
      includeArchived: false,
    });
    expect(procArchivedExcluded.parties.some((p) => p.id === partyY.party.id)).toBe(false);
    expect(procArchivedExcluded.parties.some((p) => p.id === partyX.party.id)).toBe(false);

    const procArchivedIncluded = await searchParties(owner, {
      query: '1420/2025',
      role: 'OPPONENT',
      includeArchived: true,
    });
    expect(procArchivedIncluded.parties.filter((p) => p.id === partyY.party.id)).toHaveLength(1);
    expect(procArchivedIncluded.parties.some((p) => p.id === partyX.party.id)).toBe(false);

    // Active second proceeding A2 (1420/2026) still matches Y when includeArchived=false
    const stillActiveViaA2 = await searchParties(owner, {
      query: '1420',
      role: 'OPPONENT',
      includeArchived: false,
    });
    expect(stillActiveViaA2.parties.filter((p) => p.id === partyY.party.id)).toHaveLength(1);
    expect(stillActiveViaA2.parties.some((p) => p.id === partyX.party.id)).toBe(false);

    // Archived Matter A excluded when includeArchived=false, included when true; Matter B remains active
    await prisma.matter.update({
      where: { id: matterAId },
      data: { status: 'ARCHIVED', archivedAt },
    });

    const matterArchivedExcluded = await searchParties(owner, {
      query: fileCodeA,
      role: 'OPPONENT',
      includeArchived: false,
    });
    expect(matterArchivedExcluded.parties).toEqual([]);
    expect(matterArchivedExcluded.totalCount).toBe(0);

    const matterArchivedIncluded = await searchParties(owner, {
      query: fileCodeA,
      role: 'OPPONENT',
      includeArchived: true,
    });
    expect(matterArchivedIncluded.parties.map((p) => p.id)).toEqual([partyY.party.id]);
    expect(matterArchivedIncluded.totalCount).toBe(1);

    const matterBStillActive = await searchParties(owner, {
      query: fileCodeB,
      role: 'OPPONENT',
      includeArchived: false,
    });
    expect(matterBStillActive.parties.map((p) => p.id)).toEqual([partyX.party.id]);
    expect(matterBStillActive.totalCount).toBe(1);
  });

  it('D2-R2-R07a: enforces listMattersByIds server boundary at 49, 50, and 51 IDs', async () => {
    const baseMs = new Date('2026-02-01T00:00:00.000Z').getTime();
    const boundaryIds: string[] = [];
    const rows = Array.from({ length: 51 }, (_, i) => {
      const id = crypto.randomUUID();
      boundaryIds.push(id);
      return {
        id,
        fileCode: `R07B-${ts}-${String(i + 1).padStart(3, '0')}`,
        title: `ملف حد الخمسين ${i + 1} ${ts}`,
        titleNormalized: `ملف حد الخمسين ${i + 1} ${ts}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseMs + i * 1000),
      };
    });
    await prisma.matter.createMany({ data: rows });
    createdMatterIds.push(...boundaryIds);

    const res49 = await listMattersByIds(owner, boundaryIds.slice(0, 49));
    expect(res49.map((m) => m.id)).toEqual(boundaryIds.slice(0, 49));

    const res50 = await listMattersByIds(owner, boundaryIds.slice(0, 50));
    expect(res50.map((m) => m.id)).toEqual(boundaryIds.slice(0, 50));

    const res51 = await listMattersByIds(owner, boundaryIds);
    expect(res51).toHaveLength(50);
    expect(res51.map((m) => m.id)).toEqual(boundaryIds.slice(0, 50));
    expect(res51.some((m) => m.id === boundaryIds[50])).toBe(false);
  });

  it('D2-R2-R07a: resolves 105 pinned matters across 3 bounded batches (50+50+5) with order preserved and denies MAINTAINER', async () => {
    const baseMs = new Date('2026-03-01T00:00:00.000Z').getTime();
    const ids105: string[] = [];
    const rows = Array.from({ length: 105 }, (_, i) => {
      const id = crypto.randomUUID();
      ids105.push(id);
      return {
        id,
        fileCode: `R07BATCH-${ts}-${String(i + 1).padStart(3, '0')}`,
        title: `ملف دفعة مثبت ${i + 1} ${ts}`,
        titleNormalized: `ملف دفعه مثبت ${i + 1} ${ts}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseMs + i * 1000),
      };
    });
    await prisma.matter.createMany({ data: rows });
    createdMatterIds.push(...ids105);

    const requestedOrder = [...ids105].reverse();
    const batchSizes: number[] = [];

    const outcome = await resolvePinnedMattersInBatches(
      [...requestedOrder, requestedOrder[0]!.toUpperCase()],
      async (batchIds) => {
        batchSizes.push(batchIds.length);
        try {
          const data = await listMattersByIds(owner, batchIds);
          return { success: true, data };
        } catch (err) {
          return {
            success: false,
            code: err instanceof AuthorizationError ? 'FORBIDDEN' : 'INTERNAL_ERROR',
            error: err instanceof Error ? err.message : 'failed',
          };
        }
      }
    );

    expect(batchSizes).toEqual([50, 50, 5]);
    expect(outcome.status).toBe('complete');
    if (outcome.status === 'complete') {
      expect(outcome.items).toHaveLength(105);
      expect(outcome.items.map((m) => m.id)).toEqual(requestedOrder);
      expect(new Set(outcome.items.map((m) => m.id)).size).toBe(105);
    }

    const deniedBatchSizes: number[] = [];
    const denied = await resolvePinnedMattersInBatches(requestedOrder, async (batchIds) => {
      deniedBatchSizes.push(batchIds.length);
      try {
        const data = await listMattersByIds(maintainer, batchIds);
        return { success: true, data };
      } catch (err) {
        return {
          success: false,
          code: err instanceof AuthorizationError ? 'FORBIDDEN' : 'INTERNAL_ERROR',
          error: err instanceof Error ? err.message : 'denied',
        };
      }
    });

    expect(deniedBatchSizes).toEqual([50]);
    expect(denied.status).toBe('auth_error');
    if (denied.status === 'auth_error') {
      expect(denied.code).toBe('FORBIDDEN');
    }
  });

  it('D2-R3-R06b: enforces snapshot consistency fingerprint across 105 tasks and detects equal-count mutations', async () => {
    const r06bDate = '2026-12-27';
    const r06bNow = new Date('2026-12-27T10:00:00.000Z');
    const r06bDateUtc = parseCalendarDateToUtcDate(r06bDate)!;
    const baseTimeMs = new Date('2026-12-21T08:00:00.000Z').getTime();

    // Seed 105 authorized tasks due on r06bDate; orderBy is dueTime ASC, createdAt DESC, id ASC.
    // All tasks have null dueTime, so higher createdAt appears first. Place the sole DONE task at index 102 (page 2).
    const ids: string[] = [];
    const taskRows = Array.from({ length: 105 }, (_, i) => {
      const id = crypto.randomUUID();
      ids.push(id);
      const isDone = i === 102;
      return {
        id,
        title: `مهمة بصمة ${String(i + 1).padStart(3, '0')} ${ts}`,
        matterId,
        dueDate: r06bDateUtc,
        dueTime: null,
        priority: 'NORMAL' as const,
        status: isDone ? ('DONE' as const) : ('OPEN' as const),
        completedAt: isDone ? r06bNow : null,
        completedById: isDone ? owner.id : null,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(baseTimeMs + (105 - i) * 1000),
      };
    });
    await prisma.task.createMany({ data: taskRows });
    createdStandaloneTaskIds.push(...ids);

    // 1. Initial 2-page snapshot (100 + 5)
    const p1 = await listHomePrintTasksPage(owner, { date: r06bDate, page: 1, limit: 100 });
    const p2 = await listHomePrintTasksPage(owner, { date: r06bDate, page: 2, limit: 100 });

    expect(p1.items).toHaveLength(100);
    expect(p2.items).toHaveLength(5);
    expect(p1.total).toBe(105);
    expect(p2.total).toBe(105);
    expect(p1.completedCount).toBe(1);
    expect(p2.completedCount).toBe(1);
    expect(p1.totalPages).toBe(2);
    expect(p2.totalPages).toBe(2);
    expect(p1.hasMore).toBe(true);
    expect(p2.hasMore).toBe(false);
    expect(p1.datasetFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(p1.datasetFingerprint).toBe(p2.datasetFingerprint);

    const p1Ids = new Set(p1.items.map((t) => t.id));
    const p2Ids = new Set(p2.items.map((t) => t.id));
    expect(p1Ids.size).toBe(100);
    expect(p2Ids.size).toBe(5);
    for (const id of p2Ids) {
      expect(p1Ids.has(id)).toBe(false);
    }
    expect(p1.items.filter((t) => t.status === 'DONE')).toHaveLength(0);
    expect(p2.items.filter((t) => t.status === 'DONE')).toHaveLength(1);

    const assembledInitial = validateAssembledPrintSnapshot({
      targetDate: r06bDate,
      pages: [p1, p2],
    });
    expect(assembledInitial.ok).toBe(true);

    const initialFingerprint = p1.datasetFingerprint;
    const page1OpenTask = p1.items[0]!;
    const page2DoneTask = p2.items.find((t) => t.status === 'DONE')!;

    // 2. Equal-count swap in $transaction (mark page-1 open task DONE + reopen page-2 DONE task)
    await prisma.$transaction([
      prisma.task.update({
        where: { id: page1OpenTask.id },
        data: {
          status: 'DONE',
          completedAt: r06bNow,
          completedById: owner.id,
          version: { increment: 1 },
        },
      }),
      prisma.task.update({
        where: { id: page2DoneTask.id },
        data: {
          status: 'OPEN',
          completedAt: null,
          completedById: null,
          version: { increment: 1 },
        },
      }),
    ]);

    const afterSwapP1 = await listHomePrintTasksPage(owner, { date: r06bDate, page: 1, limit: 100 });
    const afterSwapP2 = await listHomePrintTasksPage(owner, { date: r06bDate, page: 2, limit: 100 });
    expect(afterSwapP1.total).toBe(105);
    expect(afterSwapP1.completedCount).toBe(1);
    expect(afterSwapP1.datasetFingerprint).toBe(afterSwapP2.datasetFingerprint);
    expect(afterSwapP1.datasetFingerprint).not.toBe(initialFingerprint);

    // Mixing stale page 1 with post-swap page 2 must be rejected
    const mixedSwap = validateAssembledPrintSnapshot({
      targetDate: r06bDate,
      pages: [p1, afterSwapP2],
    });
    expect(mixedSwap.ok).toBe(false);
    if (!mixedSwap.ok) {
      expect(mixedSwap.reason).toBe('metadata_mismatch');
    }

    const afterSwapFingerprint = afterSwapP1.datasetFingerprint;

    // 3. Equal-count title edit on page-1 task
    const titleEditTask = afterSwapP1.items[1]!;
    await prisma.task.update({
      where: { id: titleEditTask.id },
      data: {
        title: `${titleEditTask.title} - معدّلة`,
        version: { increment: 1 },
      },
    });

    const afterTitleEditP1 = await listHomePrintTasksPage(owner, {
      date: r06bDate,
      page: 1,
      limit: 100,
    });
    expect(afterTitleEditP1.total).toBe(105);
    expect(afterTitleEditP1.completedCount).toBe(1);
    expect(afterTitleEditP1.datasetFingerprint).not.toBe(afterSwapFingerprint);
    const afterTitleEditFingerprint = afterTitleEditP1.datasetFingerprint;

    // 4. Equal-count row replacement (delete 1 open task + create 1 open task)
    const deletedTaskId = afterTitleEditP1.items[2]!.id;
    const replacementTaskId = crypto.randomUUID();
    createdStandaloneTaskIds.push(replacementTaskId);

    await prisma.$transaction([
      prisma.task.delete({ where: { id: deletedTaskId } }),
      prisma.task.create({
        data: {
          id: replacementTaskId,
          title: `مهمة بديلة متساوية العدد ${ts}`,
          matterId,
          dueDate: r06bDateUtc,
          dueTime: null,
          priority: 'NORMAL',
          status: 'OPEN',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
          createdAt: new Date(baseTimeMs + 200_000),
        },
      }),
    ]);

    const afterReplaceP1 = await listHomePrintTasksPage(owner, {
      date: r06bDate,
      page: 1,
      limit: 100,
    });
    expect(afterReplaceP1.total).toBe(105);
    expect(afterReplaceP1.completedCount).toBe(1);
    expect(afterReplaceP1.datasetFingerprint).not.toBe(afterTitleEditFingerprint);

    // 5. MAINTAINER is denied
    await expect(listHomePrintTasksPage(maintainer, { date: r06bDate })).rejects.toBeInstanceOf(
      AuthorizationError
    );
  });

  it('D2-R3-R07b: refreshes renamed/updated pinned matters outside recency, keeps archived, omits deleted, caps at 50, and denies MAINTAINER', async () => {
    const token = `R07B3-${String(ts).slice(-6)}`;
    const clientOld = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل قديم ${token}`,
        nameNormalized: `موكل قديم ${token}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const clientNew = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل محدث ${token}`,
        nameNormalized: `موكل محدث ${token}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdPartyIds.push(clientOld.id, clientNew.id);

    const targetMatterId = crypto.randomUUID();
    const archivedMatterId = crypto.randomUUID();
    const deletedMatterId = crypto.randomUUID();
    const baseMs = new Date('2026-04-01T00:00:00.000Z').getTime();

    await prisma.matter.createMany({
      data: [
        {
          id: targetMatterId,
          fileCode: `OLD-${token}`,
          title: `عنوان قديم ${token}`,
          titleNormalized: `عنوان قديم ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
          createdAt: new Date(baseMs),
          updatedAt: new Date(baseMs),
        },
        {
          id: archivedMatterId,
          fileCode: `ARCH-${token}`,
          title: `ملف مؤرشف مثبت ${token}`,
          titleNormalized: `ملف مؤرشف مثبت ${token}`,
          kind: 'LITIGATION',
          status: 'ARCHIVED',
          archivedAt: new Date(baseMs + 5_000),
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
          createdAt: new Date(baseMs + 1_000),
          updatedAt: new Date(baseMs + 5_000),
        },
        {
          id: deletedMatterId,
          fileCode: `DEL-${token}`,
          title: `ملف محذوف ${token}`,
          titleNormalized: `ملف محذوف ${token}`,
          kind: 'LITIGATION',
          status: 'ACTIVE',
          version: 1,
          createdById: owner.id,
          updatedById: owner.id,
          createdAt: new Date(baseMs + 2_000),
          updatedAt: new Date(baseMs + 2_000),
        },
      ],
    });
    createdMatterIds.push(targetMatterId, archivedMatterId);

    const oldLink = await prisma.matterParty.create({
      data: {
        matterId: targetMatterId,
        partyId: clientOld.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Rename targetMatter and replace its primary client BEFORE pushing it out of recentActiveMatters
    await prisma.$transaction([
      prisma.matter.update({
        where: { id: targetMatterId },
        data: {
          title: `عنوان محدّث ${token}`,
          titleNormalized: `عنوان محدث ${token}`,
          fileCode: `NEW-${token}`,
          version: { increment: 1 },
          updatedAt: new Date(baseMs + 10_000),
        },
      }),
      prisma.matterParty.update({
        where: { id: oldLink.id },
        data: { isPrimaryContact: false },
      }),
      prisma.matterParty.create({
        data: {
          matterId: targetMatterId,
          partyId: clientNew.id,
          role: 'CLIENT',
          isPrimaryContact: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
      }),
    ]);

    // Delete the deletedMatterId row cleanly
    await prisma.matter.delete({ where: { id: deletedMatterId } });

    // Add +15 newer active matters so targetMatter is outside recentActiveMatters (limit 12)
    const newerBaseMs = new Date('2026-12-28T12:00:00.000Z').getTime();
    const newerIds: string[] = [];
    const newerRows = Array.from({ length: 15 }, (_, i) => {
      const id = crypto.randomUUID();
      newerIds.push(id);
      return {
        id,
        fileCode: `NEWER-${token}-${String(i + 1).padStart(2, '0')}`,
        title: `ملف حديث دفع ${i + 1} ${token}`,
        titleNormalized: `ملف حديث دفع ${i + 1} ${token}`,
        kind: 'LITIGATION' as const,
        status: 'ACTIVE' as const,
        version: 1,
        createdById: owner.id,
        updatedById: owner.id,
        createdAt: new Date(newerBaseMs + i * 60_000),
        updatedAt: new Date(newerBaseMs + i * 60_000),
      };
    });
    await prisma.matter.createMany({ data: newerRows });
    createdMatterIds.push(...newerIds);

    // Ensure Prisma @updatedAt didn't bump targetMatter past the 15 newer active matters
    await prisma.$executeRaw`UPDATE "matter" SET "updatedAt" = ${new Date(baseMs + 10_000)} WHERE id = ${targetMatterId}`;

    const home = await getHomeOverview(owner, { now: fixedNow });
    expect(home.recentActiveMatters.some((m) => m.id === targetMatterId)).toBe(false);

    const resolved = await listMattersByIds(owner, [
      targetMatterId,
      archivedMatterId,
      deletedMatterId,
    ]);
    expect(resolved.map((m) => m.id)).toEqual([targetMatterId, archivedMatterId]);
    expect(resolved[0]?.title).toBe(`عنوان محدّث ${token}`);
    expect(resolved[0]?.fileCode).toBe(`NEW-${token}`);
    expect(resolved[0]?.primaryClientName).toBe(`موكل محدث ${token}`);
    expect(resolved[1]?.status).toBe('ARCHIVED');
    expect(resolved[1]?.archivedAt).toBeTruthy();

    // Preserves <=50 cap
    const capCheck = await listMattersByIds(owner, [
      ...Array.from({ length: 50 }, (_, i) => (i < newerIds.length ? newerIds[i]! : crypto.randomUUID())),
      targetMatterId,
    ]);
    expect(capCheck.length).toBeLessThanOrEqual(50);
    expect(capCheck.some((m) => m.id === targetMatterId)).toBe(false);

    // Denies MAINTAINER
    await expect(listMattersByIds(maintainer, [targetMatterId])).rejects.toBeInstanceOf(
      AuthorizationError
    );
  });
});
