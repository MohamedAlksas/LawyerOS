import { Prisma, type PrismaClient } from '@prisma/client';
import { getRecoveryPrisma } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  IdempotencyPayloadMismatchError,
} from '@/lib/idempotency';
import { getCairoTodayDateString, formatUtcDateToIsoDate } from '@/lib/cairo-date';
import { assertWritesAllowedInTx } from '@/modules/operations/backup-gate';
import {
  cancelSourceReminderJobs,
  enqueueSourceReminderJob,
  listEnabledRulesForEventType,
  reminderEventTypeFromSourceType,
} from '@/modules/reminders/reminder-outbox';
import type { Actor } from '@/modules/identity/types';
import { z } from 'zod';

const kinds = ['Matter', 'Party', 'Proceeding', 'Hearing', 'Task', 'Deadline'] as const;
export type RecoveryKind = (typeof kinds)[number];
type Tx = Prisma.TransactionClient;
const command = z
  .object({
    kind: z.enum(kinds),
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    version: z.number().int().positive(),
    reason: z.string().trim().min(1).max(250).optional(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/),
  })
  .strict();
export type RecoveryInput = z.infer<typeof command>;
export class RecoveryError extends Error {}
function block(message: string): never {
  throw new RecoveryError(message);
}
function owner(actor: Actor) {
  if (!actor || actor.role !== 'OWNER' || !actor.id) block('هذا الإجراء متاح لمالك المكتب فقط.');
}

const tables: Record<RecoveryKind, string> = {
  Matter: 'matter',
  Party: 'party',
  Proceeding: 'proceeding',
  Hearing: 'hearing',
  Task: 'task',
  Deadline: 'deadline',
};
const parentMessage = 'افتح الملف والقيد المرتبط أولاً قبل الاستعادة.';
const dependencyMessage =
  'يوجد سجل مرتبط بهذا البند. راجع الارتباطات أولاً، أو استخدم الإلغاء أو الأرشفة حسب الحالة.';
const protectedMessage =
  'هذا السجل له إجراءات محفوظة. استخدم التصحيح أو الإلغاء المناسب للحفاظ على تاريخه.';

async function validateEntry(tx: Tx, kind: RecoveryKind, id: string, restore: boolean) {
  if (await tx.importSourceLink.findFirst({ where: { targetId: id }, select: { id: true } }))
    block('هذا البند مرتبط باستيراد سابق. راجع سجل الاستيراد.');
  if (kind === 'Matter' || kind === 'Party' || kind === 'Hearing' || kind === 'Proceeding') {
    const target = {
      Matter: 'matterId',
      Party: 'partyId',
      Hearing: 'hearingId',
      Proceeding: 'proceedingId',
    }[kind];
    if (await tx.uploadAttempt.findFirst({ where: { [target]: id }, select: { id: true } }))
      block(dependencyMessage);
  }
  const where = { id };
  switch (kind) {
    case 'Matter': {
      const m = await tx.matter.findUniqueOrThrow({
        where,
        select: { status: true, archivedAt: true, _count: true },
      });
      if (m.archivedAt || !['DRAFT', 'ACTIVE'].includes(m.status)) block(protectedMessage);
      if (m._count.proceedings || m._count.deadlines)
        block('راجع الجلسات والمواعيد المرتبطة بهذا الملف أولاً.');
      if (Object.values(m._count).some(Boolean))
        block(
          'لا يمكن نقل ملف مرتبط بأطراف أو قيود أو مستندات أو حسابات. راجع الملف أو استخدم الأرشفة.'
        );
      break;
    }
    case 'Party': {
      const p = await tx.party.findUniqueOrThrow({
        where,
        select: { archivedAt: true, _count: true, nameNormalized: true },
      });
      if (p.archivedAt || Object.values(p._count).some(Boolean)) block(dependencyMessage);
      if (
        restore &&
        (await tx.party.findFirst({
          where: { nameNormalized: p.nameNormalized, id: { not: id }, trashedAt: null },
          select: { id: true },
        }))
      )
        block('يوجد طرف آخر بنفس الاسم. راجع الأطراف قبل الاستعادة.');
      break;
    }
    case 'Proceeding': {
      const p = await tx.proceeding.findUniqueOrThrow({
        where,
        include: { matter: true, _count: true },
      });
      if (
        p.status !== 'DRAFT' ||
        p.archivedAt ||
        p.parentProceedingId ||
        Object.values(p._count).some(Boolean)
      )
        block(dependencyMessage);
      if (p.matter.trashedAt || p.matter.archivedAt || p.matter.status === 'CLOSED')
        block(parentMessage);
      if (
        restore &&
        p.numberNormalized &&
        (await tx.proceeding.findFirst({
          where: {
            id: { not: id },
            courtId: p.courtId,
            numberNormalized: p.numberNormalized,
            yearNormalized: p.yearNormalized,
            trashedAt: null,
          },
          select: { id: true },
        }))
      )
        block('يوجد قيد مطابق. راجع رقم القيد والسنة.');
      break;
    }
    case 'Deadline': {
      const d = await tx.deadline.findUniqueOrThrow({
        where,
        include: { matter: true, proceeding: true, _count: true },
      });
      if (
        d.status !== 'DRAFT' ||
        d.sourceDocumentId ||
        d.confirmedAt ||
        d.dateChangeReason ||
        d._count.tasks
      )
        block('يمكن نقل مسودة مستقلة فقط. استخدم إلغاء الموعد للموعد المؤكد.');
      if (
        d.matter?.archivedAt ||
        d.matter?.trashedAt ||
        d.matter?.status === 'CLOSED' ||
        d.proceeding?.archivedAt ||
        d.proceeding?.trashedAt ||
        d.proceeding?.status === 'CLOSED'
      )
        block(parentMessage);
      break;
    }
    case 'Task': {
      const t = await tx.task.findUniqueOrThrow({
        where,
        include: { matter: true, proceeding: true },
      });
      if (t.status !== 'OPEN' || t.hearingId || t.deadlineId || t.completedAt)
        block(protectedMessage);
      if (
        t.matter?.archivedAt ||
        t.matter?.trashedAt ||
        t.matter?.status === 'CLOSED' ||
        t.proceeding?.archivedAt ||
        t.proceeding?.trashedAt ||
        t.proceeding?.status === 'CLOSED'
      )
        block(parentMessage);
      if (
        restore &&
        (await tx.task.findFirst({
          where: {
            id: { not: id },
            title: t.title,
            matterId: t.matterId,
            proceedingId: t.proceedingId,
            dueDate: t.dueDate,
            status: 'OPEN',
            trashedAt: null,
          },
          select: { id: true },
        }))
      )
        block('توجد مهمة مطابقة. راجع المهام قبل الاستعادة.');
      break;
    }
    case 'Hearing': {
      const h = await tx.hearing.findUniqueOrThrow({
        where,
        include: { proceeding: { include: { matter: true } }, _count: true },
      });
      if (
        h.status !== 'SCHEDULED' ||
        h.supersedesHearingId ||
        Object.values(h._count).some(Boolean)
      )
        block('يمكن نقل جلسة مجدولة مستقلة فقط. راجع القرارات والمرفقات والجلسات المرتبطة.');
      const p = h.proceeding;
      if (
        p.archivedAt ||
        p.trashedAt ||
        p.status === 'CLOSED' ||
        p.matter.archivedAt ||
        p.matter.trashedAt ||
        p.matter.status === 'CLOSED'
      )
        block(parentMessage);
      if (
        restore &&
        (await tx.hearing.findFirst({
          where: {
            id: { not: id },
            proceedingId: p.id,
            hearingDate: h.hearingDate,
            status: 'SCHEDULED',
            trashedAt: null,
          },
          select: { id: true },
        }))
      )
        block('هناك جلسة مجدولة لنفس القيد في هذا التاريخ. راجع الأجندة أولاً.');
    }
  }
}

async function reminders(
  tx: Tx,
  kind: RecoveryKind,
  id: string,
  restore: boolean,
  actorId: string,
  now: Date
) {
  if (kind !== 'Task' && kind !== 'Hearing' && kind !== 'Deadline') return;
  const eventType =
    restore && (kind === 'Hearing' || kind === 'Task')
      ? reminderEventTypeFromSourceType(kind)
      : null;
  const enabledRules = eventType
    ? await listEnabledRulesForEventType(tx, eventType)
    : undefined;
  const jobs = await tx.$queryRaw<{ status: string }[]>`
    SELECT status::text FROM job_run WHERE source_type=${kind} AND source_id=${id}
    AND job_type='REMINDER_DELIVERY' ORDER BY id FOR UPDATE NOWAIT`;
  if (
    jobs.some((j) => !['PENDING', 'CANCELLED', 'FAILED'].includes(j.status)) ||
    (await tx.reminderDelivery.findFirst({
      where: { sourceType: kind, sourceId: id },
      select: { id: true },
    }))
  ) {
    block('يوجد تذكير بدأ إرساله أو سُجل سابقاً. راجع التنبيهات قبل اتخاذ إجراء.');
  }
  if (!restore) return cancelSourceReminderJobs(tx, kind, id, now);
  if (kind === 'Deadline') return;
  const h = kind === 'Hearing' ? await tx.hearing.findUnique({ where: { id } }) : null;
  const t = kind === 'Task' ? await tx.task.findUnique({ where: { id } }) : null;
  if (kind === 'Hearing' && (!h || h.status !== 'SCHEDULED' || h.trashedAt !== null)) return;
  if (
    kind === 'Task' &&
    (!t || !['OPEN', 'IN_PROGRESS'].includes(t.status) || t.completedAt !== null || t.trashedAt !== null)
  ) {
    return;
  }
  const date = formatUtcDateToIsoDate(h?.hearingDate ?? t?.dueDate);
  const version = h?.version ?? t?.version;
  const todayCairo = getCairoTodayDateString(now);
  if (!date || !version || date < todayCairo) return;
  if (jobs.some((j) => j.status === 'PENDING' || j.status === 'FAILED')) {
    await cancelSourceReminderJobs(tx, kind, id, now);
  }
  const common = {
    sourceVersion: version,
    recipientUserId: actorId,
    proceedingId: h?.proceedingId ?? t?.proceedingId ?? null,
  };
  await enqueueSourceReminderJob(
    tx,
    {
      sourceType: kind,
      sourceId: id,
      sourceVersion: version,
      eventDateYmd: date,
      deduplicationKey: `recovery_${kind}_${id}_v${version}`,
      payload: h
        ? { ...common, hearingId: id, hearingDate: date, hearingTime: h.hearingTime }
        : {
            ...common,
            taskId: id,
            matterId: t?.matterId ?? null,
            dueDate: date,
            dueTime: t?.dueTime ?? null,
          },
    },
    enabledRules,
    now
  );
}

// The row lock serializes double submits and coordinates with link and worker locks.
// Only the six constant table names above can reach Prisma.raw.
export async function changeRecovery(
  actor: Actor,
  raw: RecoveryInput,
  restore: boolean,
  db: PrismaClient = getRecoveryPrisma(),
  options?: { now?: Date }
) {
  owner(actor);
  const parsed = command.safeParse(raw);
  if (!parsed.success || (!restore && !parsed.data.reason)) block('راجع البيانات واكتب سبب النقل.');
  const { kind, id, version, reason, idempotencyKey: key } = parsed.data;
  const commandType = restore ? 'restoreEntry' : 'markMistake';
  const identity = { actorId: actor.id, commandType, key };
  const table = Prisma.raw(tables[kind]);
  try {
    return await db.$transaction(
      async (tx) => {
        const now = options?.now ?? new Date();
        await assertWritesAllowedInTx(tx, { now, blockInRestoreMode: true });
        const [row] = await tx.$queryRaw<{ version: number; hidden: boolean }[]>`
        SELECT version, trashed_at IS NOT NULL AS hidden FROM ${table} WHERE id=${id} FOR UPDATE`;
        if (!row) block('تعذر العثور على السجل.');
        const claim = await claimIdempotencyKey(tx, {
          ...identity,
          payload: { kind, id, version, reason: reason ?? null },
        });
        if (claim.isReplay) {
          if (row.hidden === restore || row.version !== version + 1)
            block('تغيرت حالة البند. حدّث الصفحة للمراجعة.');
          return;
        }
        if (row.hidden !== restore || row.version !== version)
          block('تم تعديل هذا البند من شاشة أخرى. حدّث الصفحة قبل المتابعة.');
        await validateEntry(tx, kind, id, restore);
        if (!restore) await reminders(tx, kind, id, false, actor.id, now);
        const data = {
          trashedAt: restore ? null : now,
          trashedById: restore ? null : actor.id,
          trashReason: restore ? null : reason!,
          version: { increment: 1 },
          updatedById: actor.id,
        };
        const args = { where: { id, version }, data, select: { id: true } };
        switch (kind) {
          case 'Matter':
            await tx.matter.update(args);
            break;
          case 'Party':
            await tx.party.update(args);
            break;
          case 'Proceeding':
            await tx.proceeding.update(args);
            break;
          case 'Hearing':
            await tx.hearing.update(args);
            break;
          case 'Task':
            await tx.task.update(args);
            break;
          case 'Deadline':
            await tx.deadline.update(args);
            break;
        }
        if (restore) await reminders(tx, kind, id, true, actor.id, now);
        await recordAuditEvent(tx, {
          userId: actor.id,
          action: restore ? 'RESTORE_ENTRY' : 'MARK_MISTAKEN_ENTRY',
          entityType: kind,
          entityId: id,
          changedFields: { version: version + 1, trashed: !restore },
          reason: restore ? 'RESTORE' : reason,
        });
        await completeIdempotencyKey(tx, {
          ...identity,
          resultType: kind,
          resultId: id,
          resultPayload: { version: version + 1, trashed: !restore },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );
  } catch (error) {
    if (error instanceof IdempotencyPayloadMismatchError)
      block('تم استخدام الطلب سابقاً لبيانات مختلفة. راجع السجل.');
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P2034', 'P2002', 'P2025'].includes(error.code)
    )
      block('حدث تغيير متزامن. حدّث الصفحة ثم راجع البيانات.');
    throw error;
  }
}

export interface TrashItem {
  kind: RecoveryKind;
  id: string;
  title: string;
  version: number;
  trashedAt: string;
  reason: string;
}
const projections: Record<RecoveryKind, Prisma.Sql> = {
  Matter: Prisma.sql`"fileCode" || ' — ' || title`,
  Party: Prisma.sql`name`,
  Proceeding: Prisma.sql`concat_ws(' / ', "numberText", "yearLabel", circuit)`,
  Hearing: Prisma.sql`concat_ws(' — ',hearing_date::text, (SELECT m.title FROM proceeding p JOIN matter m ON p."matterId"=m.id WHERE p.id=hearing.proceeding_id))`,
  Task: Prisma.sql`title`,
  Deadline: Prisma.sql`title`,
};

export async function listTrash(
  actor: Actor,
  filter?: string,
  page = 1,
  db: PrismaClient = getRecoveryPrisma()
) {
  owner(actor);
  const selected = kinds.filter((k) => !filter || filter === k);
  if (!selected.length || !Number.isSafeInteger(page) || page < 1 || page > 100000)
    block('تحقق من نوع السجل ورقم الصفحة.');
  const query = Prisma.join(
    selected.map(
      (k) => Prisma.sql`
    SELECT ${k}::text AS kind,id,version,${projections[k]} AS title,trashed_at AS "trashedAt",trash_reason AS reason
    FROM ${Prisma.raw(tables[k])} WHERE trashed_at IS NOT NULL`
    ),
    ' UNION ALL '
  );
  const limit = 15;
  return db.$transaction(
    async (tx) => {
      const [{ total }] = await tx.$queryRaw<
        { total: number }[]
      >`SELECT count(*)::int total FROM (${query}) entries`;
      const current = Math.min(page, Math.max(1, Math.ceil(total / limit)));
      const rows = await tx.$queryRaw<(Omit<TrashItem, 'trashedAt'> & { trashedAt: Date })[]>`
      SELECT * FROM (${query}) entries ORDER BY "trashedAt" DESC,kind,id LIMIT ${limit} OFFSET ${(current - 1) * limit}`;
      return {
        items: rows.map((r) => ({ ...r, trashedAt: r.trashedAt.toISOString() })),
        total,
        page: current,
        limit,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}
