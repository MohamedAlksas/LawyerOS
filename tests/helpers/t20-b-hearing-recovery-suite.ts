import crypto from 'node:crypto';
import type { ReminderEventType, ReminderRule, WorkerHeartbeat } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POST as postHearingResultRoute } from '@/app/api/scheduling/hearings/[id]/result/route';
import { getAuth, getRecoveryPrisma } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { AuthorizationError } from '@/modules/identity/types';
import { addProceeding, openMatter } from '@/modules/matters/matter-service';
import { MaintenanceWriteBlockedError } from '@/modules/operations/backup-gate';
import { changeRecovery, RecoveryError, type RecoveryKind } from '@/modules/recovery';
import { DEFAULT_REMINDER_RULE_SPECS } from '@/modules/reminders/reminder-outbox';
import {
  cancelHearing,
  confirmDeadline,
  correctHearingResult,
  createDeadline,
  listHearingsForProceeding,
  scheduledOnDate,
  recordHearingResult,
  rescheduleHearing,
  scheduleHearing,
  SchedulingValidationError,
} from '@/modules/scheduling';
import { runReminderWorkerTick } from '@/worker/reminder-worker';
import { cairoLocalToUtcMsStrict, formatCairoOffsetYmd } from './cairo-test-date';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from './matter-test-helper';
import {
  cleanupPartyFixtures,
  createSyntheticActor,
  createSyntheticMaintainer,
  setupTestEncryptionKeys,
} from './party-test-helper';
import { deleteAuditEventsForTest, deleteHearingResultsForTest } from './test-db';

function signSessionTokenCookie(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

async function waitForLockWaiter(
  queryDb: ReturnType<typeof getRecoveryPrisma>,
  blockedPid: number,
  timeoutMs = 5_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await queryDb.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND pid <> ${blockedPid}
      ) AS waiting
    `;
    if (rows[0]?.waiting) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

export function registerT20BHearingRecoveryIntegrationSuite(): void {
  describe('Task B Integration Tests: DIWAN-07 Future Outcome Guard, DIWAN-08 Same-Day Recovery & DIWAN-11 Duplicate Warnings', () => {
    const rawDb = getRecoveryPrisma();
    const runSuffix = crypto.randomUUID().slice(0, 8);

    const owner = createSyntheticActor({
      id: `t20b-owner-${runSuffix}`,
      name: 'مالك المكتب اختبار T20-B',
      email: `t20b.owner.${runSuffix}@lawoffice.test`,
      sessionId: `t20b-owner-session-${runSuffix}`,
      twoFactorVerified: true,
    });
    const maintainer = createSyntheticMaintainer({
      id: `t20b-maint-${runSuffix}`,
      email: `t20b.maint.${runSuffix}@lawoffice.test`,
      sessionId: `t20b-maint-session-${runSuffix}`,
    });

    let trustedOrigin: string;
    let ownerCookie: string;
    let maintainerCookie: string;
    let courtId: string;
    let partyId: string;
    let matterId: string;
    let proceedingAId: string;
    let proceedingBId: string;

    let initialReminderRules: ReminderRule[] = [];
    let initialWorkerHeartbeat: WorkerHeartbeat | null = null;
    let prevRestoreMode: string | undefined;
    let prevDispatchDisabled: string | undefined;

    const createdUserIds: string[] = [];
    const createdMatterIds: string[] = [];
    const createdPartyIds: string[] = [];
    const createdCourtIds: string[] = [];
    const createdHearingIds: string[] = [];
    const createdTaskIds: string[] = [];
    const createdDeadlineIds: string[] = [];
    const createdTempRuleIds: string[] = [];

    async function restoreReminderRulesSnapshot(snapshot: ReminderRule[]): Promise<void> {
      if (createdTempRuleIds.length > 0) {
        await rawDb.reminderRule.deleteMany({
          where: { id: { in: createdTempRuleIds } },
        });
        createdTempRuleIds.length = 0;
      }
      const snapshotIds = new Set(snapshot.map((r) => r.id));
      for (const rule of snapshot) {
        await rawDb.reminderRule.updateMany({
          where: { id: rule.id },
          data: {
            dayOffset: rule.dayOffset,
            reminderTime: rule.reminderTime,
            enabled: rule.enabled,
            version: rule.version,
          },
        });
      }
      const current = await rawDb.reminderRule.findMany({ select: { id: true } });
      const extraIds = current.filter((r) => !snapshotIds.has(r.id)).map((r) => r.id);
      if (extraIds.length > 0) {
        const referenced = await rawDb.reminderDelivery.findMany({
          where: { ruleId: { in: extraIds } },
          select: { ruleId: true },
        });
        const refSet = new Set(
          referenced.map((r) => r.ruleId).filter((id): id is string => Boolean(id))
        );
        const deletable = extraIds.filter((id) => !refSet.has(id));
        if (deletable.length > 0) {
          await rawDb.reminderRule.deleteMany({ where: { id: { in: deletable } } });
        }
      }
    }

    async function restoreWorkerHeartbeatSnapshot(snapshot: WorkerHeartbeat | null): Promise<void> {
      if (!snapshot) {
        await rawDb.workerHeartbeat.deleteMany({ where: { id: 'reminder-worker' } });
        return;
      }
      await rawDb.workerHeartbeat.upsert({
        where: { id: 'reminder-worker' },
        create: {
          id: snapshot.id,
          workerId: snapshot.workerId,
          lastPollAt: snapshot.lastPollAt,
          lastSuccessAt: snapshot.lastSuccessAt,
          lastErrorAt: snapshot.lastErrorAt,
          lastError: snapshot.lastError,
          restoreMode: snapshot.restoreMode,
        },
        update: {
          workerId: snapshot.workerId,
          lastPollAt: snapshot.lastPollAt,
          lastSuccessAt: snapshot.lastSuccessAt,
          lastErrorAt: snapshot.lastErrorAt,
          lastError: snapshot.lastError,
          restoreMode: snapshot.restoreMode,
        },
      });
    }

    async function withConfiguredRules<T>(
      eventType: ReminderEventType,
      specs: Array<{ id?: string; dayOffset: number; reminderTime: string; enabled?: boolean }>,
      fn: () => Promise<T>
    ): Promise<T> {
      const before = await rawDb.reminderRule.findMany({ orderBy: { id: 'asc' } });
      const tempIdsLocal: string[] = [];
      try {
        await rawDb.reminderRule.updateMany({
          where: { eventType, channel: 'IN_APP' },
          data: { enabled: false },
        });
        for (const spec of specs) {
          const existing = await rawDb.reminderRule.findUnique({
            where: {
              eventType_dayOffset_channel: {
                eventType,
                dayOffset: spec.dayOffset,
                channel: 'IN_APP',
              },
            },
          });
          if (existing) {
            await rawDb.reminderRule.update({
              where: { id: existing.id },
              data: {
                reminderTime: spec.reminderTime,
                enabled: spec.enabled ?? true,
              },
            });
          } else {
            const created = await rawDb.reminderRule.create({
              data: {
                ...(spec.id ? { id: spec.id } : {}),
                eventType,
                dayOffset: spec.dayOffset,
                reminderTime: spec.reminderTime,
                channel: 'IN_APP',
                enabled: spec.enabled ?? true,
                version: 1,
              },
            });
            tempIdsLocal.push(created.id);
            createdTempRuleIds.push(created.id);
          }
        }
        return await fn();
      } finally {
        if (tempIdsLocal.length > 0) {
          await rawDb.reminderRule.deleteMany({ where: { id: { in: tempIdsLocal } } });
          for (const id of tempIdsLocal) {
            const idx = createdTempRuleIds.indexOf(id);
            if (idx >= 0) createdTempRuleIds.splice(idx, 1);
          }
        }
        for (const rule of before) {
          if (rule.eventType !== eventType) continue;
          await rawDb.reminderRule.updateMany({
            where: { id: rule.id },
            data: {
              dayOffset: rule.dayOffset,
              reminderTime: rule.reminderTime,
              enabled: rule.enabled,
              version: rule.version,
            },
          });
        }
      }
    }

    async function withEnvFlags<T>(
      flags: Partial<Record<'RESTORE_MODE' | 'REMINDER_DISPATCH_DISABLED', string | undefined>>,
      fn: () => Promise<T>
    ): Promise<T> {
      const saved = {
        RESTORE_MODE: process.env.RESTORE_MODE,
        REMINDER_DISPATCH_DISABLED: process.env.REMINDER_DISPATCH_DISABLED,
      };
      try {
        for (const [key, val] of Object.entries(flags)) {
          if (val === undefined) delete process.env[key];
          else process.env[key] = val;
        }
        return await fn();
      } finally {
        for (const [key, val] of Object.entries(saved)) {
          if (val === undefined) delete process.env[key];
          else process.env[key] = val;
        }
      }
    }

    let procSeq = 100;
    async function createIsolatedProceeding(tag: string) {
      procSeq += 1;
      return addProceeding(owner, {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        numberText: `${procSeq}-${tag}-${runSuffix}`,
        yearLabel: '2027',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        idempotencyKey: crypto.randomUUID(),
      });
    }

    async function createDirectHearing(opts: {
      proceedingId: string;
      ymd: string;
      hearingTime?: string | null;
      status?: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';
      trashedAt?: Date | null;
      trashedById?: string | null;
      trashReason?: string | null;
      version?: number;
    }) {
      const row = await rawDb.hearing.create({
        data: {
          proceedingId: opts.proceedingId,
          hearingDate: new Date(`${opts.ymd}T00:00:00.000Z`),
          hearingTime: opts.hearingTime ?? null,
          status: opts.status ?? 'SCHEDULED',
          version: opts.version ?? 1,
          trashedAt: opts.trashedAt ?? null,
          trashedById: opts.trashedById ?? null,
          trashReason: opts.trashReason ?? null,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      createdHearingIds.push(row.id);
      return row;
    }

    async function createDirectTask(opts: {
      title: string;
      dueDateYmd: string;
      dueTime?: string | null;
      status?: 'OPEN' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';
      completedAt?: Date | null;
      trashedAt?: Date | null;
      trashedById?: string | null;
      trashReason?: string | null;
      version?: number;
    }) {
      const row = await rawDb.task.create({
        data: {
          title: opts.title,
          matterId,
          dueDate: new Date(`${opts.dueDateYmd}T00:00:00.000Z`),
          dueTime: opts.dueTime ?? null,
          status: opts.status ?? 'OPEN',
          completedAt: opts.completedAt ?? null,
          completedById: opts.completedAt ? owner.id : null,
          version: opts.version ?? 1,
          trashedAt: opts.trashedAt ?? null,
          trashedById: opts.trashedById ?? null,
          trashReason: opts.trashReason ?? null,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      createdTaskIds.push(row.id);
      return row;
    }

    async function snapshotHearingAttempt(hearingId: string, proceedingId: string, idempotencyKey: string) {
      const [hearing, hearingResults, proceedingHearings, links, tasks, deadlines, jobs, audits, idemCount] =
        await Promise.all([
          rawDb.hearing.findUniqueOrThrow({ where: { id: hearingId } }),
          rawDb.hearingResult.count({ where: { hearingId } }),
          rawDb.hearing.count({ where: { proceedingId } }),
          rawDb.hearingLink.count({
            where: { OR: [{ fromHearingId: hearingId }, { toHearingId: hearingId }] },
          }),
          rawDb.task.count({ where: { proceedingId } }),
          rawDb.deadline.count({ where: { matterId } }),
          rawDb.jobRun.findMany({
            where: { sourceType: 'Hearing', sourceId: hearingId },
            orderBy: { id: 'asc' },
            select: {
              id: true,
              status: true,
              sourceVersion: true,
              scheduledAt: true,
              availableAt: true,
              deduplicationKey: true,
            },
          }),
          rawDb.auditEvent.count({ where: { entityType: 'Hearing', entityId: hearingId } }),
          rawDb.idempotencyRecord.count({ where: { actorId: owner.id, key: idempotencyKey } }),
        ]);
      return {
        hearing: {
          id: hearing.id,
          status: hearing.status,
          version: hearing.version,
          hearingDate: hearing.hearingDate.toISOString(),
          trashedAt: hearing.trashedAt?.toISOString() ?? null,
        },
        hearingResults,
        proceedingHearings,
        links,
        tasks,
        deadlines,
        jobs: jobs.map((j) => ({
          ...j,
          scheduledAt: j.scheduledAt.toISOString(),
          availableAt: j.availableAt.toISOString(),
        })),
        audits,
        idemCount,
      };
    }

    async function trashAndRestore(kind: RecoveryKind, id: string, now: Date, reason = 'خطأ تجريبي') {
      await changeRecovery(
        owner,
        { kind, id, version: 1, reason, idempotencyKey: crypto.randomUUID() },
        false,
        rawDb,
        { now }
      );
      await changeRecovery(
        owner,
        { kind, id, version: 2, idempotencyKey: crypto.randomUUID() },
        true,
        rawDb,
        { now }
      );
    }

    beforeAll(async () => {
      setupTestEncryptionKeys();
      prevRestoreMode = process.env.RESTORE_MODE;
      prevDispatchDisabled = process.env.REMINDER_DISPATCH_DISABLED;
      delete process.env.RESTORE_MODE;
      delete process.env.REMINDER_DISPATCH_DISABLED;

      initialReminderRules = await rawDb.reminderRule.findMany({ orderBy: { id: 'asc' } });
      initialWorkerHeartbeat = await rawDb.workerHeartbeat.findUnique({ where: { id: 'reminder-worker' } });

      getAuth();
      const env = getEnv();
      trustedOrigin = new URL(env.BETTER_AUTH_URL).origin;

      await rawDb.user.createMany({
        data: [
          {
            id: owner.id,
            name: owner.name,
            email: owner.email,
            emailVerified: true,
            role: 'OWNER',
            twoFactorEnabled: true,
            credentialVersion: 1,
          },
          {
            id: maintainer.id,
            name: maintainer.name,
            email: maintainer.email,
            emailVerified: true,
            role: 'MAINTAINER',
            twoFactorEnabled: false,
            credentialVersion: 1,
          },
        ],
      });
      createdUserIds.push(owner.id, maintainer.id);

      await rawDb.twoFactor.create({
        data: {
          id: crypto.randomUUID(),
          userId: owner.id,
          secret: 'SYNTHETIC_T20B_TOTP_SECRET',
          backupCodes: '[]',
          verified: true,
        },
      });

      const ownerToken = crypto.randomBytes(24).toString('hex');
      const maintainerToken = crypto.randomBytes(24).toString('hex');
      const futureExp = new Date(Date.now() + 6 * 60 * 60 * 1000);
      await rawDb.session.createMany({
        data: [
          {
            id: owner.sessionId,
            userId: owner.id,
            token: ownerToken,
            expiresAt: futureExp,
            credentialVersion: 1,
          },
          {
            id: maintainer.sessionId,
            userId: maintainer.id,
            token: maintainerToken,
            expiresAt: futureExp,
            credentialVersion: 1,
          },
        ],
      });
      ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
      maintainerCookie = signSessionTokenCookie(maintainerToken, env.BETTER_AUTH_SECRET);

      const court = await rawDb.court.create({
        data: {
          name: `محكمة القاهرة اختبار T20-B ${runSuffix}`,
          code: `T20B-${runSuffix}`,
          isActive: true,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      courtId = court.id;
      createdCourtIds.push(court.id);

      const party = await rawDb.party.create({
        data: {
          kind: 'PERSON',
          name: `موكل اختبار T20-B ${runSuffix}`,
          nameNormalized: `موكل اختبار T20-B ${runSuffix}`,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });
      partyId = party.id;
      createdPartyIds.push(party.id);

      const matter = await openMatter(owner, {
        title: `ملف اختبار DIWAN-07-08-11 ${runSuffix}`,
        kind: 'LITIGATION',
        initialClientId: partyId,
        idempotencyKey: crypto.randomUUID(),
      });
      matterId = matter.matter.id;
      createdMatterIds.push(matterId);

      const procA = await addProceeding(owner, {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        numberText: `101-${runSuffix}`,
        yearLabel: '2027',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        idempotencyKey: crypto.randomUUID(),
      });
      proceedingAId = procA.id;

      const procB = await addProceeding(owner, {
        matterId,
        courtId,
        instance: 'APPEAL',
        numberText: `102-${runSuffix}`,
        yearLabel: '2027',
        registerType: 'استئناف مدني',
        status: 'ACTIVE',
        idempotencyKey: crypto.randomUUID(),
      });
      proceedingBId = procB.id;
    }, 60_000);

    afterAll(async () => {
      try {
        const mHearings = createdMatterIds.length
          ? (
              await rawDb.hearing.findMany({
                where: { proceeding: { matterId: { in: createdMatterIds } } },
                select: { id: true },
              })
            ).map((r) => r.id)
          : [];
        const mTasks = createdMatterIds.length
          ? (
              await rawDb.task.findMany({
                where: { matterId: { in: createdMatterIds } },
                select: { id: true },
              })
            ).map((r) => r.id)
          : [];
        const mDeadlines = createdMatterIds.length
          ? (
              await rawDb.deadline.findMany({
                where: { matterId: { in: createdMatterIds } },
                select: { id: true },
              })
            ).map((r) => r.id)
          : [];

        const allHearingIds = Array.from(new Set([...createdHearingIds, ...mHearings]));
        const allTaskIds = Array.from(new Set([...createdTaskIds, ...mTasks]));
        const allDeadlineIds = Array.from(new Set([...createdDeadlineIds, ...mDeadlines]));
        const allSourceIds = [...allHearingIds, ...allTaskIds, ...allDeadlineIds];

        if (createdUserIds.length > 0 || allSourceIds.length > 0) {
          await rawDb.reminderDelivery.deleteMany({
            where: {
              OR: [
                ...(createdUserIds.length > 0 ? [{ recipientUserId: { in: createdUserIds } }] : []),
                ...(allSourceIds.length > 0 ? [{ sourceId: { in: allSourceIds } }] : []),
              ],
            },
          });
        }
        if (allSourceIds.length > 0) {
          await rawDb.jobRun.deleteMany({ where: { sourceId: { in: allSourceIds } } });
        }
        if (allHearingIds.length > 0) {
          await deleteHearingResultsForTest(rawDb, { hearingId: { in: allHearingIds } });
          await rawDb.hearingLink.deleteMany({
            where: {
              OR: [
                { fromHearingId: { in: allHearingIds } },
                { toHearingId: { in: allHearingIds } },
              ],
            },
          });
        }
        if (allTaskIds.length > 0) {
          await rawDb.task.deleteMany({ where: { id: { in: allTaskIds } } });
        }
        if (allDeadlineIds.length > 0) {
          await rawDb.deadline.deleteMany({ where: { id: { in: allDeadlineIds } } });
        }
        await cleanupMatterFixtures(rawDb, createdMatterIds);
        await cleanupPartyFixtures(rawDb, createdPartyIds);
        await cleanupReferenceFixtures(rawDb, { courtIds: createdCourtIds });

        if (createdUserIds.length > 0) {
          await deleteAuditEventsForTest(rawDb, { userId: { in: createdUserIds } });
          await rawDb.idempotencyRecord.deleteMany({ where: { actorId: { in: createdUserIds } } });
          await rawDb.session.deleteMany({ where: { userId: { in: createdUserIds } } });
          await rawDb.twoFactor.deleteMany({ where: { userId: { in: createdUserIds } } });
          await rawDb.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
      } finally {
        await restoreReminderRulesSnapshot(initialReminderRules);
        await restoreWorkerHeartbeatSnapshot(initialWorkerHeartbeat);
        if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
        else process.env.RESTORE_MODE = prevRestoreMode;
        if (prevDispatchDisabled === undefined) delete process.env.REMINDER_DISPATCH_DISABLED;
        else process.env.REMINDER_DISPATCH_DISABLED = prevDispatchDisabled;
      }
    }, 60_000);

    describe('DIWAN-07: Future-hearing outcome guard', () => {
      it('enforces Cairo midnight, UTC boundary, and spring DST boundaries with zero mutations on rejection', async () => {
        const proc = await createIsolatedProceeding('d07-bounds');

        // Cairo midnight Winter: 2027-02-10T21:59:59.000Z => cairoToday = 2027-02-10
        const hWinter = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: '2027-02-11',
          hearingTime: '10:00',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hWinter.id);

        const winterBeforeMidnightKey = `d07_win_rej_${crypto.randomUUID()}`;
        const beforeWinterSnap = await snapshotHearingAttempt(hWinter.id, proc.id, winterBeforeMidnightKey);
        let winterErr: unknown;
        try {
          await recordHearingResult(
            owner,
            {
              hearingId: hWinter.id,
              expectedVersion: hWinter.version,
              decisionText: 'قرار مرفوض قبل منتصف ليل القاهرة',
              nextDateDisposition: 'KNOWN',
              nextHearingDate: '2027-02-25',
              tasks: [{ title: 'مهمة لا يجب إنشاؤها' }],
              idempotencyKey: winterBeforeMidnightKey,
            },
            { now: new Date('2027-02-10T21:59:59.000Z') }
          );
        } catch (err) {
          winterErr = err;
        }
        expect(winterErr).toBeInstanceOf(SchedulingValidationError);
        expect((winterErr as SchedulingValidationError).fieldErrors?.hearingDate).toBeTruthy();
        expect(await snapshotHearingAttempt(hWinter.id, proc.id, winterBeforeMidnightKey)).toEqual(beforeWinterSnap);
        expect(beforeWinterSnap.jobs.some((j) => j.status === 'PENDING')).toBe(true);

        // UTC boundary: 2027-02-10T23:30:00.000Z => UTC Feb 10, Cairo Feb 11
        const hFeb12 = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: '2027-02-12',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hFeb12.id);
        const utcRejKey = `d07_utc_rej_${crypto.randomUUID()}`;
        const beforeUtcSnap = await snapshotHearingAttempt(hFeb12.id, proc.id, utcRejKey);
        await expect(
          recordHearingResult(
            owner,
            {
              hearingId: hFeb12.id,
              expectedVersion: hFeb12.version,
              decisionText: 'مرفوض في 12 فبراير',
              nextDateDisposition: 'NONE',
              idempotencyKey: utcRejKey,
            },
            { now: new Date('2027-02-10T23:30:00.000Z') }
          )
        ).rejects.toMatchObject({
          name: 'SchedulingValidationError',
          fieldErrors: { hearingDate: expect.any(String) },
        });
        expect(await snapshotHearingAttempt(hFeb12.id, proc.id, utcRejKey)).toEqual(beforeUtcSnap);

        // Feb 11 allowed at 2027-02-10T23:30:00.000Z (and after Cairo midnight 2027-02-10T22:00:00.000Z)
        const winterAllowed = await recordHearingResult(
          owner,
          {
            hearingId: hWinter.id,
            expectedVersion: hWinter.version,
            decisionText: 'مقبول بعد منتصف ليل القاهرة رغم أن UTC لا يزال اليوم السابق',
            nextDateDisposition: 'NONE',
            idempotencyKey: crypto.randomUUID(),
          },
          { now: new Date('2027-02-10T23:30:00.000Z') }
        );
        expect(winterAllowed.hearing.status).toBe('COMPLETED');
        expect(winterAllowed.hearing.hearingDate).toBe('2027-02-11');

        // Spring DST transition: 2027-04-29T21:59:59.000Z (Cairo Apr 29) vs 2027-04-29T22:00:00.000Z (Cairo Apr 30, UTC+3)
        const hSpring = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: '2027-04-30',
          hearingTime: '14:00',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hSpring.id);

        const springRejKey = `d07_spr_rej_${crypto.randomUUID()}`;
        const beforeSpringSnap = await snapshotHearingAttempt(hSpring.id, proc.id, springRejKey);
        await expect(
          recordHearingResult(
            owner,
            {
              hearingId: hSpring.id,
              expectedVersion: hSpring.version,
              decisionText: 'مرفوض قبل بداية التوقيت الصيفي',
              nextDateDisposition: 'NONE',
              idempotencyKey: springRejKey,
            },
            { now: new Date('2027-04-29T21:59:59.000Z') }
          )
        ).rejects.toMatchObject({
          name: 'SchedulingValidationError',
          fieldErrors: { hearingDate: expect.any(String) },
        });
        expect(await snapshotHearingAttempt(hSpring.id, proc.id, springRejKey)).toEqual(beforeSpringSnap);

        const springAllowed = await recordHearingResult(
          owner,
          {
            hearingId: hSpring.id,
            expectedVersion: hSpring.version,
            decisionText: 'مقبول عند لحظة التوقيت الصيفي حتى قبل ساعة الجلسة 14:00',
            nextDateDisposition: 'NONE',
            idempotencyKey: crypto.randomUUID(),
          },
          { now: new Date('2027-04-29T22:00:00.000Z') }
        );
        expect(springAllowed.hearing.status).toBe('COMPLETED');
        expect(springAllowed.hearing.hearingDate).toBe('2027-04-30');
      });

      it('rejects future hearing via HTTP route (400), rejects unauthorized MAINTAINER (403/AuthorizationError), and preserves all DB rows', async () => {
        const proc = await createIsolatedProceeding('d07-http');
        const futureYmd = formatCairoOffsetYmd(2);
        const hFuture = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: futureYmd,
          hearingTime: '10:00',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hFuture.id);

        const httpKey = `d07_http_rej_${crypto.randomUUID()}`;
        const beforeSnap = await snapshotHearingAttempt(hFuture.id, proc.id, httpKey);
        const hostHeader = new URL(trustedOrigin).host;

        const ownerRes = await postHearingResultRoute(
          new Request(`${trustedOrigin}/api/scheduling/hearings/${hFuture.id}/result`, {
            method: 'POST',
            headers: {
              host: hostHeader,
              origin: trustedOrigin,
              'sec-fetch-site': 'same-origin',
              'content-type': 'application/json',
              cookie: ownerCookie,
            },
            body: JSON.stringify({
              hearingId: hFuture.id,
              expectedVersion: hFuture.version,
              decisionText: 'محاولة تسجيل نتيجة قبل الموعد عبر HTTP',
              nextDateDisposition: 'KNOWN',
              nextHearingDate: formatCairoOffsetYmd(10),
              tasks: [{ title: 'مهمة لا يجب إنشاؤها عبر HTTP' }],
              idempotencyKey: httpKey,
            }),
          }),
          { params: Promise.resolve({ id: hFuture.id }) }
        );
        expect(ownerRes.status).toBe(400);
        const ownerBody = (await ownerRes.json()) as {
          success: boolean;
          fieldErrors?: Record<string, string>;
        };
        expect(ownerBody.success).toBe(false);
        expect(ownerBody.fieldErrors?.hearingDate).toBeTruthy();
        expect(await snapshotHearingAttempt(hFuture.id, proc.id, httpKey)).toEqual(beforeSnap);

        const maintRes = await postHearingResultRoute(
          new Request(`${trustedOrigin}/api/scheduling/hearings/${hFuture.id}/result`, {
            method: 'POST',
            headers: {
              host: hostHeader,
              origin: trustedOrigin,
              'sec-fetch-site': 'same-origin',
              'content-type': 'application/json',
              cookie: maintainerCookie,
            },
            body: JSON.stringify({
              hearingId: hFuture.id,
              expectedVersion: hFuture.version,
              decisionText: 'محاولة غير مصرح بها',
              nextDateDisposition: 'NONE',
              idempotencyKey: crypto.randomUUID(),
            }),
          }),
          { params: Promise.resolve({ id: hFuture.id }) }
        );
        expect(maintRes.status).toBe(403);

        await expect(
          recordHearingResult(maintainer, {
            hearingId: hFuture.id,
            expectedVersion: hFuture.version,
            decisionText: 'محاولة مباشرة لمسؤول الصيانة',
            nextDateDisposition: 'NONE',
            idempotencyKey: crypto.randomUUID(),
          })
        ).rejects.toThrow(AuthorizationError);
        expect(await snapshotHearingAttempt(hFuture.id, proc.id, httpKey)).toEqual(beforeSnap);
      });

      it('allows same-day hearing with null time, same-day hearing with later time, and past hearing', async () => {
        const proc = await createIsolatedProceeding('d07-allow');
        const nowMorning = new Date(cairoLocalToUtcMsStrict('2027-02-10', '08:00'));

        const hNullTime = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10', hearingTime: null });
        const hLaterTime = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10', hearingTime: '14:00' });
        const hPast = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-01', hearingTime: '09:00' });

        for (const h of [hNullTime, hLaterTime, hPast]) {
          const res = await recordHearingResult(
            owner,
            {
              hearingId: h.id,
              expectedVersion: 1,
              decisionText: `قرار جلسة مسموح ${h.id}`,
              nextDateDisposition: 'NONE',
              idempotencyKey: crypto.randomUUID(),
            },
            { now: nowMorning }
          );
          expect(res.hearing.status).toBe('COMPLETED');
        }
      });

      it('rejects concurrent future-hearing submissions and catches stale dates changed under lock', async () => {
        const proc = await createIsolatedProceeding('d07-conc');
        const now = new Date('2027-02-10T08:00:00.000Z');
        const hFuture = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: '2027-02-20',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hFuture.id);

        const key1 = `d07_conc_1_${crypto.randomUUID()}`;
        const beforeConc = await snapshotHearingAttempt(hFuture.id, proc.id, key1);
        const outcomes = await Promise.allSettled([
          recordHearingResult(
            owner,
            {
              hearingId: hFuture.id,
              expectedVersion: hFuture.version,
              decisionText: 'طلب متزامن أول',
              nextDateDisposition: 'NONE',
              idempotencyKey: key1,
            },
            { now }
          ),
          recordHearingResult(
            owner,
            {
              hearingId: hFuture.id,
              expectedVersion: hFuture.version,
              decisionText: 'طلب متزامن ثانٍ',
              nextDateDisposition: 'NONE',
              idempotencyKey: `d07_conc_2_${crypto.randomUUID()}`,
            },
            { now }
          ),
        ]);
        expect(outcomes.every((o) => o.status === 'rejected')).toBe(true);
        for (const o of outcomes) {
          if (o.status === 'rejected') {
            expect(o.reason).toBeInstanceOf(SchedulingValidationError);
            expect((o.reason as SchedulingValidationError).fieldErrors?.hearingDate).toBeTruthy();
          }
        }
        expect(await snapshotHearingAttempt(hFuture.id, proc.id, key1)).toEqual(beforeConc);

        const hStale = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: '2027-02-10',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hStale.id);

        const staleKey = `d07_stale_${crypto.randomUUID()}`;
        let releaseLocker!: () => void;
        const lockHeld = new Promise<void>((resolve) => {
          releaseLocker = resolve;
        });
        let lockerPid = 0;

        const lockerPromise = rawDb.$transaction(async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          lockerPid = pid;
          await tx.$queryRaw`SELECT "id" FROM "matter" WHERE "id" = ${matterId} FOR UPDATE`;
          await tx.$queryRaw`SELECT "id" FROM "proceeding" WHERE "id" = ${proc.id} FOR UPDATE`;
          await tx.hearing.update({
            where: { id: hStale.id },
            data: { hearingDate: new Date('2027-02-11T00:00:00.000Z') },
          });
          releaseLocker();
          const waiterObserved = await waitForLockWaiter(rawDb, lockerPid, 5_000);
          expect(waiterObserved).toBe(true);
        });

        await lockHeld;
        const attemptPromise = recordHearingResult(
          owner,
          {
            hearingId: hStale.id,
            expectedVersion: 1,
            decisionText: 'قرار يعتمد على تاريخ قديم قبل التعديل',
            nextDateDisposition: 'NONE',
            idempotencyKey: staleKey,
          },
          { now }
        );
        const [lockerOutcome, attemptOutcome] = await Promise.allSettled([lockerPromise, attemptPromise]);
        expect(lockerOutcome.status).toBe('fulfilled');
        expect(attemptOutcome.status).toBe('rejected');
        if (attemptOutcome.status === 'rejected') {
          expect(attemptOutcome.reason).toBeInstanceOf(SchedulingValidationError);
          expect((attemptOutcome.reason as SchedulingValidationError).fieldErrors?.hearingDate).toBeTruthy();
        }
        const afterStale = await snapshotHearingAttempt(hStale.id, proc.id, staleKey);
        expect(afterStale.hearing.status).toBe('SCHEDULED');
        expect(afterStale.hearing.version).toBe(1);
        expect(afterStale.hearing.hearingDate).toBe('2027-02-11T00:00:00.000Z');
        expect(afterStale.hearingResults).toBe(0);
        expect(afterStale.idemCount).toBe(0);
      });

      it('replays idempotent today result identically, preserves correctHearingResult, and leaves manual draft Deadline untouched', async () => {
        const proc = await createIsolatedProceeding('d07-replay');
        const now = new Date(cairoLocalToUtcMsStrict('2027-02-10', '09:30'));

        const draftDeadline = await createDeadline(owner, {
          matterId,
          proceedingId: proc.id,
          title: `ميعاد مسودة يدوي ${runSuffix}`,
          dueDate: '2027-03-20',
          idempotencyKey: crypto.randomUUID(),
        });
        createdDeadlineIds.push(draftDeadline.id);

        const hToday = await createDirectHearing({
          proceedingId: proc.id,
          ymd: '2027-02-10',
          hearingTime: '11:00',
        });
        const idemKey = `d07_replay_${crypto.randomUUID()}`;
        const input = {
          hearingId: hToday.id,
          expectedVersion: 1,
          decisionText: 'تأجيل لتقديم المذكرات',
          nextDateDisposition: 'KNOWN' as const,
          nextHearingDate: '2027-02-24',
          tasks: [{ title: 'إعداد مذكرة الرد', dueDate: '2027-02-22', dueTime: '12:00' }],
          idempotencyKey: idemKey,
        };
        const first = await recordHearingResult(owner, input, { now });
        const replayed = await recordHearingResult(owner, input, { now });
        expect(replayed.resultId).toBe(first.resultId);
        expect(replayed.nextHearing).toEqual(first.nextHearing);
        expect(replayed.tasks).toEqual(first.tasks);
        if (first.nextHearing) createdHearingIds.push(first.nextHearing.id);
        if (first.taskIds.length) createdTaskIds.push(...first.taskIds);

        const corrected = await correctHearingResult(owner, {
          hearingId: hToday.id,
          currentResultId: first.resultId,
          correctionReason: 'تصحيح صياغة القرار بعد المراجعة',
          decisionText: 'تأجيل لتقديم حافظة المستندات والمذكرات',
          idempotencyKey: crypto.randomUUID(),
        });
        expect(corrected.revision).toBe(2);
        expect(corrected.supersedesResultId).toBe(first.resultId);

        const deadlineAfter = await rawDb.deadline.findUniqueOrThrow({ where: { id: draftDeadline.id } });
        expect(deadlineAfter.status).toBe('DRAFT');
        expect(deadlineAfter.version).toBe(1);
        expect(deadlineAfter.dueDate?.toISOString().slice(0, 10)).toBe('2027-03-20');
        expect(await rawDb.deadline.count({ where: { proceedingId: proc.id } })).toBe(1);
      });
    });

    describe('DIWAN-08: Same-day recovery reminders', () => {
      it('schedules short-notice fallback with default rules for same-day Hearing and Task restore', async () => {
        const proc = await createIsolatedProceeding('d08-default');
        const now = new Date(cairoLocalToUtcMsStrict('2027-02-10', '11:00'));
        const expectedFallbackMs = cairoLocalToUtcMsStrict('2027-02-09', '09:00');

        await withConfiguredRules(
          'HEARING',
          DEFAULT_REMINDER_RULE_SPECS.HEARING.map((r) => ({ ...r, enabled: true })),
          async () => {
            await withConfiguredRules(
              'TASK',
              DEFAULT_REMINDER_RULE_SPECS.TASK.map((r) => ({ ...r, enabled: true })),
              async () => {
                const h = await createDirectHearing({
                  proceedingId: proc.id,
                  ymd: '2027-02-10',
                  hearingTime: '14:00',
                });
                await trashAndRestore('Hearing', h.id, now, 'خطأ مؤقت');
                const hJobs = await rawDb.jobRun.findMany({
                  where: { sourceType: 'Hearing', sourceId: h.id, status: 'PENDING' },
                });
                expect(hJobs).toHaveLength(1);
                expect(hJobs[0]).toMatchObject({
                  sourceVersion: 3,
                  deduplicationKey: `recovery_Hearing_${h.id}_v3`,
                });
                expect(hJobs[0].scheduledAt.getTime()).toBe(expectedFallbackMs);
                expect(hJobs[0].availableAt.getTime()).toBe(expectedFallbackMs);
                expect((hJobs[0].payload as Record<string, unknown>).recipientUserId).toBe(owner.id);

                const t = await createDirectTask({
                  title: `مهمة نفس اليوم افتراضية ${runSuffix}`,
                  dueDateYmd: '2027-02-10',
                  dueTime: '15:00',
                });
                await trashAndRestore('Task', t.id, now, 'خطأ مؤقت');
                const tJobs = await rawDb.jobRun.findMany({
                  where: { sourceType: 'Task', sourceId: t.id, status: 'PENDING' },
                });
                expect(tJobs).toHaveLength(1);
                expect(tJobs[0]).toMatchObject({
                  sourceVersion: 3,
                  deduplicationKey: `recovery_Task_${t.id}_v3`,
                });
                expect(tJobs[0].scheduledAt.getTime()).toBe(expectedFallbackMs);
                expect(tJobs[0].availableAt.getTime()).toBe(expectedFallbackMs);
                expect((tJobs[0].payload as Record<string, unknown>).recipientUserId).toBe(owner.id);
              }
            );
          }
        );
      });

      it('handles dayOffset=0 rule before, at, and after due time plus midnight, UTC, spring DST, and autumn DST boundaries', async () => {
        const targetDueUtcMs = cairoLocalToUtcMsStrict('2027-02-10', '10:00');
        const cases = [
          { label: 'before due time (09:00)', now: new Date(cairoLocalToUtcMsStrict('2027-02-10', '09:00')), ymd: '2027-02-10', expectedMs: targetDueUtcMs },
          { label: 'at due time (10:00)', now: new Date(cairoLocalToUtcMsStrict('2027-02-10', '10:00')), ymd: '2027-02-10', expectedMs: targetDueUtcMs },
          { label: 'after due time (11:00)', now: new Date(cairoLocalToUtcMsStrict('2027-02-10', '11:00')), ymd: '2027-02-10', expectedMs: targetDueUtcMs },
          { label: 'Cairo midnight Feb 11 (22:00Z)', now: new Date('2027-02-10T22:00:00.000Z'), ymd: '2027-02-11', expectedMs: cairoLocalToUtcMsStrict('2027-02-11', '10:00') },
          { label: 'UTC boundary Feb 10 23:30Z (Cairo Feb 11)', now: new Date('2027-02-10T23:30:00.000Z'), ymd: '2027-02-11', expectedMs: cairoLocalToUtcMsStrict('2027-02-11', '10:00') },
          { label: 'Spring DST start 2027-04-30 (UTC+3)', now: new Date('2027-04-29T22:00:00.000Z'), ymd: '2027-04-30', expectedMs: cairoLocalToUtcMsStrict('2027-04-30', '10:00') },
          { label: 'Autumn DST 2027-10-29 (UTC+2)', now: new Date('2027-10-28T22:00:00.000Z'), ymd: '2027-10-29', expectedMs: cairoLocalToUtcMsStrict('2027-10-29', '10:00') },
        ];

        await withConfiguredRules('HEARING', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
          await withConfiguredRules('TASK', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
            for (const [idx, c] of cases.entries()) {
              const proc = await createIsolatedProceeding(`d08-0-${idx}`);
              const h = await createDirectHearing({ proceedingId: proc.id, ymd: c.ymd, hearingTime: '12:00' });
              await trashAndRestore('Hearing', h.id, c.now, c.label);
              const hJob = await rawDb.jobRun.findFirstOrThrow({
                where: { sourceType: 'Hearing', sourceId: h.id, status: 'PENDING' },
              });
              expect(hJob.scheduledAt.getTime(), c.label).toBe(c.expectedMs);
              expect(hJob.availableAt.getTime(), c.label).toBe(c.expectedMs);
              expect(hJob.deduplicationKey).toBe(`recovery_Hearing_${h.id}_v3`);

              const t = await createDirectTask({ title: `مهمة ${c.label} ${runSuffix}`, dueDateYmd: c.ymd });
              await trashAndRestore('Task', t.id, c.now, c.label);
              const tJob = await rawDb.jobRun.findFirstOrThrow({
                where: { sourceType: 'Task', sourceId: t.id, status: 'PENDING' },
              });
              expect(tJob.scheduledAt.getTime(), c.label).toBe(c.expectedMs);
              expect(tJob.availableAt.getTime(), c.label).toBe(c.expectedMs);
              expect(tJob.deduplicationKey).toBe(`recovery_Task_${t.id}_v3`);
            }
          });
        });

        await withConfiguredRules('HEARING', [{ dayOffset: 1, reminderTime: '09:00', enabled: true }], async () => {
          const procYest = await createIsolatedProceeding('d08-yest');
          const hYesterdayAtMidnight = await createDirectHearing({ proceedingId: procYest.id, ymd: '2027-02-10' });
          await trashAndRestore('Hearing', hYesterdayAtMidnight.id, new Date('2027-02-10T22:00:00.000Z'), 'أمس');
          expect(
            await rawDb.jobRun.count({
              where: { sourceType: 'Hearing', sourceId: hYesterdayAtMidnight.id, status: 'PENDING' },
            })
          ).toBe(0);

          const hSpringYesterday = await createDirectHearing({ proceedingId: procYest.id, ymd: '2027-04-29' });
          await trashAndRestore('Hearing', hSpringYesterday.id, new Date('2027-04-29T22:00:00.000Z'), 'أمس DST');
          expect(
            await rawDb.jobRun.count({
              where: { sourceType: 'Hearing', sourceId: hSpringYesterday.id, status: 'PENDING' },
            })
          ).toBe(0);

          const expected1dMs = cairoLocalToUtcMsStrict('2027-02-10', '09:00');
          for (const [label, nowIso] of [
            ['before 1d', '2027-02-10T06:00:00.000Z'],
            ['at 1d', '2027-02-10T07:00:00.000Z'],
            ['after 1d', '2027-02-10T09:00:00.000Z'],
          ] as const) {
            const procTom = await createIsolatedProceeding(`d08-tom-${label.replace(/\s+/g, '')}`);
            const hTom = await createDirectHearing({ proceedingId: procTom.id, ymd: '2027-02-11' });
            await trashAndRestore('Hearing', hTom.id, new Date(nowIso), label);
            const job = await rawDb.jobRun.findFirstOrThrow({
              where: { sourceType: 'Hearing', sourceId: hTom.id, status: 'PENDING' },
            });
            expect(job.scheduledAt.getTime(), label).toBe(expected1dMs);
          }

          const procAut = await createIsolatedProceeding('d08-aut');
          const hAut = await createDirectHearing({ proceedingId: procAut.id, ymd: '2027-10-29' });
          await trashAndRestore('Hearing', hAut.id, new Date('2027-10-28T20:59:59.000Z'), 'خريف');
          const autJob = await rawDb.jobRun.findFirstOrThrow({
            where: { sourceType: 'Hearing', sourceId: hAut.id, status: 'PENDING' },
          });
          expect(autJob.scheduledAt.getTime()).toBe(cairoLocalToUtcMsStrict('2027-10-28', '09:00'));
        });
      });

      it('creates zero jobs for yesterday Task and disabled rules, rejects terminal/confirmed entries, and leaves draft Deadline jobless', async () => {
        const proc = await createIsolatedProceeding('d08-guards');
        const now = new Date(cairoLocalToUtcMsStrict('2027-02-10', '09:00'));

        const tYesterday = await createDirectTask({ title: `مهمة أمس ${runSuffix}`, dueDateYmd: '2027-02-09' });
        await trashAndRestore('Task', tYesterday.id, now, 'خطأ');
        expect(await rawDb.jobRun.count({ where: { sourceType: 'Task', sourceId: tYesterday.id, status: 'PENDING' } })).toBe(0);

        await withConfiguredRules('HEARING', [], async () => {
          await withConfiguredRules('TASK', [], async () => {
            const hDis = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10' });
            await trashAndRestore('Hearing', hDis.id, now, 'قواعد معطلة');
            expect(await rawDb.jobRun.count({ where: { sourceType: 'Hearing', sourceId: hDis.id, status: 'PENDING' } })).toBe(0);

            const tDis = await createDirectTask({ title: `مهمة بقواعد معطلة ${runSuffix}`, dueDateYmd: '2027-02-10' });
            await trashAndRestore('Task', tDis.id, now, 'قواعد معطلة');
            expect(await rawDb.jobRun.count({ where: { sourceType: 'Task', sourceId: tDis.id, status: 'PENDING' } })).toBe(0);
          });
        });

        const hCompleted = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-09', status: 'COMPLETED' });
        const hCancelled = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-09', status: 'CANCELLED' });
        const tDone = await createDirectTask({
          title: `مهمة منجزة ${runSuffix}`,
          dueDateYmd: '2027-02-10',
          status: 'DONE',
          completedAt: now,
        });
        for (const [kind, id] of [
          ['Hearing', hCompleted.id],
          ['Hearing', hCancelled.id],
          ['Task', tDone.id],
        ] as Array<[RecoveryKind, string]>) {
          await expect(
            changeRecovery(owner, { kind, id, version: 1, reason: 'مرفوض', idempotencyKey: crypto.randomUUID() }, false, rawDb, { now })
          ).rejects.toThrow(RecoveryError);
          expect(await rawDb.jobRun.count({ where: { sourceType: kind, sourceId: id } })).toBe(0);
        }

        const hCompletedTrashed = await createDirectHearing({
          proceedingId: proc.id,
          ymd: '2027-02-10',
          status: 'COMPLETED',
          version: 2,
          trashedAt: now,
          trashedById: owner.id,
          trashReason: 'seeded',
        });
        const hCancelledTrashed = await createDirectHearing({
          proceedingId: proc.id,
          ymd: '2027-02-10',
          status: 'CANCELLED',
          version: 2,
          trashedAt: now,
          trashedById: owner.id,
          trashReason: 'seeded',
        });
        const tDoneTrashed = await createDirectTask({
          title: `مهمة منجزة محذوفة ${runSuffix}`,
          dueDateYmd: '2027-02-10',
          status: 'DONE',
          completedAt: now,
          version: 2,
          trashedAt: now,
          trashedById: owner.id,
          trashReason: 'seeded',
        });
        for (const [kind, id] of [
          ['Hearing', hCompletedTrashed.id],
          ['Hearing', hCancelledTrashed.id],
          ['Task', tDoneTrashed.id],
        ] as Array<[RecoveryKind, string]>) {
          await expect(
            changeRecovery(owner, { kind, id, version: 2, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now })
          ).rejects.toThrow(RecoveryError);
          expect(await rawDb.jobRun.count({ where: { sourceType: kind, sourceId: id } })).toBe(0);
        }

        // Overdue CONFIRMED Deadline rejected (schema DeadlineStatus has no MISSED enum value; overdue is derived).
        const dlConfirmed = await createDeadline(owner, {
          matterId,
          proceedingId: proc.id,
          title: `ميعاد مؤكد ${runSuffix}`,
          dueDate: '2027-02-09',
          idempotencyKey: crypto.randomUUID(),
        });
        createdDeadlineIds.push(dlConfirmed.id);
        const confirmed = await confirmDeadline(owner, {
          deadlineId: dlConfirmed.id,
          expectedVersion: dlConfirmed.version,
          dueDate: '2027-02-09',
          source: 'قرار محكمة',
          basisNotes: 'مراجعة بشرية كاملة',
          lawyerReviewed: true,
          confirmationAccepted: true,
          idempotencyKey: crypto.randomUUID(),
        });
        await expect(
          changeRecovery(
            owner,
            { kind: 'Deadline', id: confirmed.id, version: confirmed.version, reason: 'مرفوض', idempotencyKey: crypto.randomUUID() },
            false,
            rawDb,
            { now }
          )
        ).rejects.toThrow(RecoveryError);

        const dlDraft = await createDeadline(owner, {
          matterId,
          proceedingId: proc.id,
          title: `ميعاد مسودة للاستعادة ${runSuffix}`,
          dueDate: '2027-02-10',
          idempotencyKey: crypto.randomUUID(),
        });
        createdDeadlineIds.push(dlDraft.id);
        await trashAndRestore('Deadline', dlDraft.id, now, 'خطأ في المسودة');
        expect(await rawDb.jobRun.count({ where: { sourceType: 'Deadline', sourceId: dlDraft.id } })).toBe(0);
      });

      it('preserves delivered markers and blocks duplicate sends across all three repeated-recovery scenarios', async () => {
        const proc = await createIsolatedProceeding('d08-repeat');
        const now = new Date(cairoLocalToUtcMsStrict('2027-02-10', '09:00'));

        const hDelivered = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10' });
        const sentJob = await rawDb.jobRun.create({
          data: {
            jobType: 'REMINDER_DELIVERY',
            sourceType: 'Hearing',
            sourceId: hDelivered.id,
            sourceVersion: 1,
            scheduledAt: now,
            availableAt: now,
            status: 'SUCCEEDED',
            completedAt: now,
            deduplicationKey: `sent_marker_${hDelivered.id}`,
            payload: { hearingId: hDelivered.id, recipientUserId: owner.id },
          },
        });
        const sentDelivery = await rawDb.reminderDelivery.create({
          data: {
            sourceType: 'Hearing',
            sourceId: hDelivered.id,
            sourceVersion: 1,
            ruleKey: 'HEARING_0D_0900',
            scheduledAt: now,
            deliveredAt: now,
            channel: 'IN_APP',
            recipientUserId: owner.id,
            status: 'SENT',
            title: 'تذكير جلسة تجريبي',
            body: 'سجل إرسال سابق',
            matterId,
            jobRunId: sentJob.id,
          },
        });
        await expect(
          changeRecovery(
            owner,
            { kind: 'Hearing', id: hDelivered.id, version: 1, reason: 'محاولة إخفاء سجل مُرسل', idempotencyKey: crypto.randomUUID() },
            false,
            rawDb,
            { now }
          )
        ).rejects.toThrow(RecoveryError);
        expect(await rawDb.reminderDelivery.findUniqueOrThrow({ where: { id: sentDelivery.id } })).toMatchObject({ status: 'SENT' });
        expect(await rawDb.jobRun.count({ where: { sourceType: 'Hearing', sourceId: hDelivered.id } })).toBe(1);

        const hDeliveredTrashed = await createDirectHearing({
          proceedingId: proc.id,
          ymd: '2027-02-11',
          version: 2,
          trashedAt: now,
          trashedById: owner.id,
          trashReason: 'seeded',
        });
        await rawDb.reminderDelivery.create({
          data: {
            sourceType: 'Hearing',
            sourceId: hDeliveredTrashed.id,
            sourceVersion: 1,
            ruleKey: 'HEARING_0D_0900',
            scheduledAt: now,
            deliveredAt: now,
            channel: 'IN_APP',
            recipientUserId: owner.id,
            status: 'SENT',
            title: 'تذكير جلسة مُرسل مسبقاً',
            body: 'سجل إرسال سابق',
            matterId,
          },
        });
        await expect(
          changeRecovery(
            owner,
            { kind: 'Hearing', id: hDeliveredTrashed.id, version: 2, idempotencyKey: crypto.randomUUID() },
            true,
            rawDb,
            { now }
          )
        ).rejects.toThrow(RecoveryError);
        expect((await rawDb.hearing.findUniqueOrThrow({ where: { id: hDeliveredTrashed.id } })).trashedAt).not.toBeNull();
        expect(await rawDb.jobRun.count({ where: { sourceType: 'Hearing', sourceId: hDeliveredTrashed.id } })).toBe(0);

        await withConfiguredRules('HEARING', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
          await withConfiguredRules('TASK', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
            const procRep = await createIsolatedProceeding('d08-repeat-cycle');
            const hRep = await createDirectHearing({ proceedingId: procRep.id, ymd: '2027-02-10' });
            const tRep = await createDirectTask({ title: `مهمة تكرار الاستعادة ${runSuffix}`, dueDateYmd: '2027-02-10' });

            for (const [kind, id] of [
              ['Hearing', hRep.id],
              ['Task', tRep.id],
            ] as Array<[RecoveryKind, string]>) {
              await changeRecovery(
                owner,
                { kind, id, version: 1, reason: 'حذف أول', idempotencyKey: crypto.randomUUID() },
                false,
                rawDb,
                { now }
              );
              const restoreKey1 = `d08_rep1_${kind}_${crypto.randomUUID()}`;
              await changeRecovery(owner, { kind, id, version: 2, idempotencyKey: restoreKey1 }, true, rawDb, { now });
              await changeRecovery(owner, { kind, id, version: 2, idempotencyKey: restoreKey1 }, true, rawDb, { now });
              let pendingJobs = await rawDb.jobRun.findMany({ where: { sourceType: kind, sourceId: id, status: 'PENDING' } });
              expect(pendingJobs).toHaveLength(1);
              expect(pendingJobs[0]).toMatchObject({ sourceVersion: 3, deduplicationKey: `recovery_${kind}_${id}_v3` });

              await expect(
                changeRecovery(owner, { kind, id, version: 2, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now })
              ).rejects.toThrow(RecoveryError);
              await expect(
                changeRecovery(owner, { kind, id, version: 3, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now })
              ).rejects.toThrow(RecoveryError);
              pendingJobs = await rawDb.jobRun.findMany({ where: { sourceType: kind, sourceId: id, status: 'PENDING' } });
              expect(pendingJobs).toHaveLength(1);

              await changeRecovery(
                owner,
                { kind, id, version: 3, reason: 'حذف ثانٍ', idempotencyKey: crypto.randomUUID() },
                false,
                rawDb,
                { now }
              );
              const v3AfterTrash = await rawDb.jobRun.findUniqueOrThrow({
                where: { deduplicationKey: `recovery_${kind}_${id}_v3` },
              });
              expect(v3AfterTrash.status).toBe('CANCELLED');

              await changeRecovery(owner, { kind, id, version: 4, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now });
              const allJobs = await rawDb.jobRun.findMany({
                where: { sourceType: kind, sourceId: id },
                orderBy: { sourceVersion: 'asc' },
              });
              expect(allJobs.filter((j) => j.status === 'PENDING')).toHaveLength(1);
              expect(allJobs.find((j) => j.sourceVersion === 3)?.status).toBe('CANCELLED');
              expect(allJobs.find((j) => j.status === 'PENDING')).toMatchObject({
                sourceVersion: 5,
                deduplicationKey: `recovery_${kind}_${id}_v5`,
              });
            }
          });
        });
      });

      it('suppresses worker delivery with REMINDER_DISPATCH_DISABLED and blocks changeRecovery under RESTORE_MODE', async () => {
        const proc = await createIsolatedProceeding('d08-restore-mode');
        const now = new Date(cairoLocalToUtcMsStrict('2027-02-10', '10:30'));

        await withConfiguredRules('HEARING', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
          await withConfiguredRules('TASK', [{ dayOffset: 0, reminderTime: '10:00', enabled: true }], async () => {
            const hDis = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10' });
            const tDis = await createDirectTask({ title: `مهمة تعطيل الإرسال ${runSuffix}`, dueDateYmd: '2027-02-10' });
            await changeRecovery(owner, { kind: 'Hearing', id: hDis.id, version: 1, reason: 'اختبار', idempotencyKey: crypto.randomUUID() }, false, rawDb, { now });
            await changeRecovery(owner, { kind: 'Task', id: tDis.id, version: 1, reason: 'اختبار', idempotencyKey: crypto.randomUUID() }, false, rawDb, { now });

            await withEnvFlags({ REMINDER_DISPATCH_DISABLED: 'true', RESTORE_MODE: undefined }, async () => {
              await changeRecovery(owner, { kind: 'Hearing', id: hDis.id, version: 2, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now });
              await changeRecovery(owner, { kind: 'Task', id: tDis.id, version: 2, idempotencyKey: crypto.randomUUID() }, true, rawDb, { now });

              const tick = await runReminderWorkerTick({
                now: new Date(cairoLocalToUtcMsStrict('2027-02-10', '12:00')),
                workerId: `t20b-disabled-${runSuffix}`,
                prismaClient: rawDb,
              });
              expect(tick.restoreMode).toBe(true);
              expect(tick.claimedCount).toBe(0);
              expect(tick.deliveredCount).toBe(0);
              expect(await rawDb.reminderDelivery.count({ where: { sourceId: { in: [hDis.id, tDis.id] } } })).toBe(0);
              expect(await rawDb.jobRun.count({ where: { sourceId: { in: [hDis.id, tDis.id] }, status: 'PENDING' } })).toBe(2);
            });
          });
        });

        const hBlocked = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-11' });
        const hTrashed = await createDirectHearing({
          proceedingId: proc.id,
          ymd: '2027-02-12',
          version: 2,
          trashedAt: now,
          trashedById: owner.id,
          trashReason: 'seeded',
        });
        const blockTrashKey = `d08_rm_trash_${crypto.randomUUID()}`;
        const blockRestoreKey = `d08_rm_rest_${crypto.randomUUID()}`;
        const beforeTrash = await snapshotHearingAttempt(hBlocked.id, proc.id, blockTrashKey);
        const beforeRestore = await snapshotHearingAttempt(hTrashed.id, proc.id, blockRestoreKey);

        await withEnvFlags({ RESTORE_MODE: 'true' }, async () => {
          let trashErr: unknown;
          try {
            await changeRecovery(owner, { kind: 'Hearing', id: hBlocked.id, version: 1, reason: 'يجب المنع', idempotencyKey: blockTrashKey }, false, rawDb, { now });
          } catch (err) {
            trashErr = err;
          }
          expect(trashErr).toBeInstanceOf(MaintenanceWriteBlockedError);
          expect((trashErr as MaintenanceWriteBlockedError).code).toBe('RESTORE_MODE_ACTIVE');

          let restoreErr: unknown;
          try {
            await changeRecovery(owner, { kind: 'Hearing', id: hTrashed.id, version: 2, idempotencyKey: blockRestoreKey }, true, rawDb, { now });
          } catch (err) {
            restoreErr = err;
          }
          expect(restoreErr).toBeInstanceOf(MaintenanceWriteBlockedError);
          expect((restoreErr as MaintenanceWriteBlockedError).code).toBe('RESTORE_MODE_ACTIVE');

          const tick = await runReminderWorkerTick({
            now,
            workerId: `t20b-restore-${runSuffix}`,
            prismaClient: rawDb,
          });
          expect(tick.restoreMode).toBe(true);
          expect(tick.claimedCount).toBe(0);
          expect(tick.deliveredCount).toBe(0);
        });

        expect(await snapshotHearingAttempt(hBlocked.id, proc.id, blockTrashKey)).toEqual(beforeTrash);
        expect(await snapshotHearingAttempt(hTrashed.id, proc.id, blockRestoreKey)).toEqual(beforeRestore);
      });
    });

    describe('DIWAN-11: duplicateDateWarning accuracy across write commands and listing', () => {
      it('checks a selected date even when the matching hearings straddle or exceed the history limit', async () => {
        const proc = await createIsolatedProceeding('d11-cap');
        const ids = Array.from({ length: 502 }, () => crypto.randomUUID());
        await rawDb.hearing.createMany({
          data: ids.map((id, index) => ({
            id, proceedingId: proc.id, createdById: owner.id, updatedById: owner.id,
            hearingDate: new Date(index < 499 ? '2001-01-01' : index < 501 ? '2027-03-10' : '2027-03-11'),
            hearingTime: index === 501 ? '09:30' : null,
          })),
        });
        createdHearingIds.push(...ids);
        const history = await listHearingsForProceeding(owner, proc.id);
        expect(history).toHaveLength(500);
        expect(history[499]).toMatchObject({ hearingDate: '2027-03-10', duplicateDateWarning: true });
        expect(await scheduledOnDate(owner, proc.id, '2027-03-10')).toEqual({ count: 2, time: null });
        expect(await scheduledOnDate(owner, proc.id, '2027-03-11')).toEqual({ count: 1, time: '09:30' });
        expect(await scheduledOnDate(owner, proc.id, '2027-03-11', ids[501])).toEqual({ count: 0, time: null });
        await expect(scheduledOnDate(owner, proc.id, '2027-02-29')).rejects.toThrow();
      });

      it('flags only active non-trashed SCHEDULED same-proceeding duplicates and preserves warning on idempotent replay', async () => {
        const proc = await createIsolatedProceeding('d11-dup');
        const baseNow = new Date(cairoLocalToUtcMsStrict('2027-02-10', '08:00'));

        const dateClean = '2027-03-10';
        const hCancelled = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: dateClean,
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hCancelled.id);
        await cancelHearing(owner, {
          hearingId: hCancelled.id,
          expectedVersion: hCancelled.version,
          reason: 'ملغاة',
          idempotencyKey: crypto.randomUUID(),
        });

        await createDirectHearing({ proceedingId: proc.id, ymd: dateClean, status: 'COMPLETED' });
        await createDirectHearing({ proceedingId: proc.id, ymd: dateClean, status: 'RESCHEDULED' });
        await createDirectHearing({
          proceedingId: proc.id,
          ymd: dateClean,
          status: 'SCHEDULED',
          trashedAt: baseNow,
          trashedById: owner.id,
          trashReason: 'محذوفة',
        });
        const hOtherProc = await scheduleHearing(owner, {
          proceedingId: proceedingBId,
          hearingDate: dateClean,
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hOtherProc.id);

        const sched1 = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: dateClean,
          hearingTime: '09:00',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(sched1.id);
        expect(sched1.duplicateDateWarning).toBe(false);

        const sched2Key = `d11_s2_${crypto.randomUUID()}`;
        const sched2Input = {
          proceedingId: proc.id,
          hearingDate: dateClean,
          hearingTime: '11:00',
          idempotencyKey: sched2Key,
        };
        const sched2 = await scheduleHearing(owner, sched2Input);
        createdHearingIds.push(sched2.id);
        expect(sched2.duplicateDateWarning).toBe(true);
        const sched2Replay = await scheduleHearing(owner, sched2Input);
        expect(sched2Replay.id).toBe(sched2.id);
        expect(sched2Replay.duplicateDateWarning).toBe(true);

        const sameDayResultSrc = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-10' });
        const selfNextRes = await recordHearingResult(
          owner,
          {
            hearingId: sameDayResultSrc.id,
            expectedVersion: 1,
            decisionText: 'تأجيل لنفس اليوم',
            nextDateDisposition: 'KNOWN',
            nextHearingDate: '2027-02-10',
            idempotencyKey: crypto.randomUUID(),
          },
          { now: baseNow }
        );
        expect(selfNextRes.nextHearing?.duplicateDateWarning).toBe(false);
        if (selfNextRes.nextHearing) createdHearingIds.push(selfNextRes.nextHearing.id);

        const adjSrc = await createDirectHearing({ proceedingId: proc.id, ymd: '2027-02-09' });
        const adjKey = `d11_adj_${crypto.randomUUID()}`;
        const adjInput = {
          hearingId: adjSrc.id,
          expectedVersion: 1,
          decisionText: 'تأجيل متعمد لنفس اليوم',
          nextDateDisposition: 'KNOWN' as const,
          nextHearingDate: dateClean,
          idempotencyKey: adjKey,
        };
        const adjRes = await recordHearingResult(owner, adjInput, { now: baseNow });
        expect(adjRes.nextHearing?.duplicateDateWarning).toBe(true);
        if (adjRes.nextHearing) createdHearingIds.push(adjRes.nextHearing.id);
        const adjReplay = await recordHearingResult(owner, adjInput, { now: baseNow });
        expect(adjReplay.resultId).toBe(adjRes.resultId);
        expect(adjReplay.nextHearing?.duplicateDateWarning).toBe(true);

        const uniqueDate = '2027-03-22';
        const hUnique = await scheduleHearing(owner, {
          proceedingId: proc.id,
          hearingDate: uniqueDate,
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(hUnique.id);
        const reschedSelf = await rescheduleHearing(owner, {
          hearingId: hUnique.id,
          expectedVersion: hUnique.version,
          newHearingDate: uniqueDate,
          newHearingTime: '12:30',
          reason: 'تعديل الساعة فقط لنفس اليوم',
          idempotencyKey: crypto.randomUUID(),
        });
        createdHearingIds.push(reschedSelf.replacementHearing.id);
        expect(reschedSelf.replacementHearing.duplicateDateWarning).toBe(false);

        const reschedDupKey = `d11_rs_${crypto.randomUUID()}`;
        const reschedDupInput = {
          hearingId: reschedSelf.replacementHearing.id,
          expectedVersion: reschedSelf.replacementHearing.version,
          newHearingDate: dateClean,
          reason: 'نقل متعمد إلى تاريخ به جلسات أخرى',
          idempotencyKey: reschedDupKey,
        };
        const reschedDup = await rescheduleHearing(owner, reschedDupInput);
        createdHearingIds.push(reschedDup.replacementHearing.id);
        expect(reschedDup.replacementHearing.duplicateDateWarning).toBe(true);
        const reschedDupReplay = await rescheduleHearing(owner, reschedDupInput);
        expect(reschedDupReplay.replacementHearing.id).toBe(reschedDup.replacementHearing.id);
        expect(reschedDupReplay.replacementHearing.duplicateDateWarning).toBe(true);

        const listed = await listHearingsForProceeding(owner, proc.id);
        const activeIdsOnDateClean = new Set([
          sched1.id,
          sched2.id,
          adjRes.nextHearing!.id,
          reschedDup.replacementHearing.id,
        ]);
        const dateCleanRows = listed.filter((h) => h.hearingDate === dateClean);
        expect(dateCleanRows).toHaveLength(7);
        for (const row of dateCleanRows) {
          expect(row.duplicateDateWarning).toBe(activeIdsOnDateClean.has(row.id));
        }
        expect(listed.find((h) => h.id === selfNextRes.nextHearing!.id)?.duplicateDateWarning).toBe(false);
      });

      it('keeps unused fixture proceedings isolated', async () => {
        expect(await listHearingsForProceeding(owner, proceedingAId)).toHaveLength(0);
        expect((await listHearingsForProceeding(owner, proceedingBId)).every((h) => h.duplicateDateWarning === false)).toBe(true);
      });
    });
  });
}
