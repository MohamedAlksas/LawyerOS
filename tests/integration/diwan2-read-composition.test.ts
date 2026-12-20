import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import { AuthorizationError } from '@/modules/identity/types';
import {
  addProceeding,
  getMatterDetailExtras,
  MatterValidationError,
  NotFoundError,
  openMatter,
} from '@/modules/matters';
import { scheduleHearing } from '@/modules/scheduling';
import {
  cancelTask,
  completeTask,
  createTask,
  getHomeOverview,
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
});
