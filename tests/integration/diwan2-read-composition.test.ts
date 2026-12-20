import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString, parseCalendarDateToUtcDate } from '@/lib/cairo-date';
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
import {
  cancelTask,
  completeTask,
  createTask,
  getHomeOverview,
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
});
