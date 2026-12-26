import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ProceedingArchivedError } from '@/modules/productivity/productivity-types';

const {
  mockPrisma,
  claimIdempotencyKeyMock,
  completeIdempotencyKeyMock,
  recordAuditEventMock,
} = vi.hoisted(() => ({
  mockPrisma: {
    systemMaintenanceGate: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $transaction: vi.fn(),
    deadline: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    jobRun: {
      groupBy: vi.fn(),
    },
  },
  claimIdempotencyKeyMock: vi.fn(),
  completeIdempotencyKeyMock: vi.fn(),
  recordAuditEventMock: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  getPrismaClient: () => mockPrisma,
}));

vi.mock('@/lib/auth', () => ({
  getPrismaClient: () => mockPrisma,
}));

vi.mock('@/lib/idempotency', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/idempotency')>();
  return {
    ...actual,
    claimIdempotencyKey: claimIdempotencyKeyMock,
    completeIdempotencyKey: completeIdempotencyKeyMock,
  };
});

vi.mock('@/lib/audit', () => ({
  recordAuditEvent: recordAuditEventMock,
}));

import { retryFailedReminderJob } from '@/modules/reminders/reminder-service';
import { enqueueMissingSourceReminderJobsBatch } from '@/modules/reminders/reminder-outbox';
import { confirmDeadline, listDeadlines, listDeadlinesPage } from '@/modules/scheduling/deadline-service';
import { correctHearingResult } from '@/modules/scheduling/hearing-service';
import { completeTask } from '@/modules/productivity/productivity-service';
import type { Actor } from '@/modules/identity/types';

const actor: Actor = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'lawyer@example.com',
  name: 'أحمد المحامي',
  role: 'OWNER',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

describe('scheduling-prod bug fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claimIdempotencyKeyMock.mockResolvedValue({ isReplay: false });
    completeIdempotencyKeyMock.mockResolvedValue(undefined);
    recordAuditEventMock.mockResolvedValue(undefined);
  });

  it('#12: retryFailedReminderJob calls completeIdempotencyKey on activeSibling cancellation', async () => {
    const jobId = '22222222-2222-4222-8222-222222222222';
    const tx = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      reminderRule: {
        groupBy: vi.fn().mockResolvedValue([{ eventType: 'DEADLINE', _count: { _all: 1 } }]),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rule-1',
            eventType: 'DEADLINE',
            dayOffset: 1,
            reminderTime: '09:00',
            isEnabled: true,
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
            updatedById: null,
          },
        ]),
      },
      jobRun: {
        findUnique: vi.fn().mockResolvedValue({ jobType: 'REMINDER_DELIVERY', sourceType: 'Deadline' }),
        findFirst: vi.fn().mockResolvedValue({ id: '33333333-3333-4333-8333-333333333333' }),
        update: vi.fn().mockResolvedValue({ id: jobId, status: 'CANCELLED', attemptCount: 3 }),
      },
      $queryRaw: vi.fn().mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "reminder_rule"')) {
          return Promise.resolve([]);
        }
        return Promise.resolve([
          {
            id: jobId,
            status: 'FAILED',
            source_type: 'Deadline',
            source_id: '44444444-4444-4444-8444-444444444444',
            source_version: 1,
            scheduled_at: new Date('2026-12-20T07:00:00.000Z'),
            created_at: new Date('2026-12-10T07:00:00.000Z'),
          },
        ]);
      }),
    };
    mockPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx));

    const res = await retryFailedReminderJob(
      actor,
      { jobRunId: jobId, idempotencyKey: 'retry-active-sibling-1' },
      { now: new Date('2026-12-14T10:00:00.000Z') }
    );

    expect(res.status).toBe('CANCELLED');
    expect(completeIdempotencyKeyMock).toHaveBeenCalledTimes(1);
    expect(completeIdempotencyKeyMock).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        commandType: 'retryFailedReminderJob',
        key: 'retry-active-sibling-1',
        resultType: 'ReminderJobRetry',
        resultId: jobId,
        resultPayload: expect.objectContaining({ id: jobId, status: 'CANCELLED' }),
      })
    );
  });

  it('#12: retryFailedReminderJob calls completeIdempotencyKey when remainingRules.length === 0', async () => {
    const jobId = '22222222-2222-4222-8222-222222222222';
    const sourceId = '44444444-4444-4444-8444-444444444444';
    const tx = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      reminderRule: {
        groupBy: vi.fn().mockResolvedValue([{ eventType: 'DEADLINE', _count: { _all: 1 } }]),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rule-1',
            eventType: 'DEADLINE',
            dayOffset: 1,
            reminderTime: '09:00',
            isEnabled: true,
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
            updatedById: null,
          },
        ]),
      },
      jobRun: {
        findUnique: vi.fn().mockResolvedValue({ jobType: 'REMINDER_DELIVERY', sourceType: 'Deadline' }),
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn().mockResolvedValue({ id: jobId, status: 'CANCELLED', attemptCount: 2 }),
      },
      deadline: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: sourceId,
            title: 'ميعاد استئناف',
            status: 'CONFIRMED',
            dueDate: new Date('2026-12-20T00:00:00.000Z'),
            matterId: '55555555-5555-4555-8555-555555555555',
            matter: { archivedAt: null, status: 'ACTIVE', title: 'قضية', fileCode: 'M-1' },
            proceeding: null,
          },
        ]),
      },
      reminderDelivery: {
        findMany: vi.fn().mockResolvedValue([{ ruleKey: 'offset_1' }]),
      },
      $queryRaw: vi.fn().mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "reminder_rule"')) {
          return Promise.resolve([
            {
              id: 'rule-1',
              event_type: 'DEADLINE',
              day_offset: 1,
              send_time: '09:00',
              is_enabled: true,
              version: 1,
              updated_at: new Date('2026-12-01T00:00:00.000Z'),
              updated_by_id: null,
            },
          ]);
        }
        return Promise.resolve([
          {
            id: jobId,
            status: 'FAILED',
            source_type: 'Deadline',
            source_id: sourceId,
            source_version: 1,
            scheduled_at: new Date('2026-12-19T07:00:00.000Z'),
            created_at: new Date('2026-12-10T07:00:00.000Z'),
          },
        ]);
      }),
    };
    mockPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx));

    const res = await retryFailedReminderJob(
      actor,
      { jobRunId: jobId, idempotencyKey: 'retry-no-rules-1' },
      { now: new Date('2026-12-14T10:00:00.000Z') }
    );

    expect(res.status).toBe('CANCELLED');
    expect(completeIdempotencyKeyMock).toHaveBeenCalledTimes(1);
    expect(completeIdempotencyKeyMock).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        commandType: 'retryFailedReminderJob',
        key: 'retry-no-rules-1',
        resultType: 'ReminderJobRetry',
        resultId: jobId,
      })
    );
  });

  it('#13: enqueueMissingSourceReminderJobsBatch preserves retryable FAILED job when no replacement is enqueued and rule still applies', async () => {
    const updateManyMock = vi.fn().mockResolvedValue({ count: 0 });
    const createManyMock = vi.fn().mockResolvedValue({ count: 0 });
    const tx = {
      reminderRule: {
        groupBy: vi.fn().mockResolvedValue([{ eventType: 'DEADLINE', _count: { _all: 1 } }]),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rule-1',
            eventType: 'DEADLINE',
            dayOffset: 1,
            reminderTime: '09:00',
            isEnabled: true,
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
            updatedById: null,
          },
        ]),
      },
      jobRun: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: updateManyMock,
        createMany: createManyMock,
      },
      reminderDelivery: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      $queryRaw: vi.fn().mockResolvedValue([
        {
          id: 'rule-1',
          event_type: 'DEADLINE',
          day_offset: 1,
          send_time: '09:00',
          is_enabled: true,
          version: 1,
          updated_at: new Date('2026-12-01T00:00:00.000Z'),
          updated_by_id: null,
        },
      ]),
    };

    // Event date 2026-12-10, offset 1 -> 2026-12-09 09:00 Cairo, already elapsed vs referenceDate 2026-12-14
    await enqueueMissingSourceReminderJobsBatch(
      tx as never,
      'Deadline',
      [
        {
          sourceId: 'dl-elapsed',
          sourceVersion: 1,
          eventDateYmd: '2026-12-10',
          deduplicationKey: 'dl-elapsed:v1',
          payload: { sourceId: 'dl-elapsed' },
        },
      ],
      new Date('2026-12-14T10:00:00.000Z')
    );

    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it('#13: enqueueMissingSourceReminderJobsBatch cancels FAILED job when replacement is enqueued or all rules delivered', async () => {
    const updateManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const createManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      reminderRule: {
        groupBy: vi.fn().mockResolvedValue([{ eventType: 'DEADLINE', _count: { _all: 1 } }]),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rule-1',
            eventType: 'DEADLINE',
            dayOffset: 1,
            reminderTime: '09:00',
            isEnabled: true,
            version: 1,
            updatedAt: new Date('2026-12-01T00:00:00.000Z'),
            updatedById: null,
          },
        ]),
      },
      jobRun: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: updateManyMock,
        createMany: createManyMock,
      },
      reminderDelivery: {
        findMany: vi.fn().mockResolvedValue([
          { sourceId: 'dl-delivered', sourceVersion: 1, ruleKey: 'offset_1' },
        ]),
      },
      $queryRaw: vi.fn().mockResolvedValue([
        {
          id: 'rule-1',
          event_type: 'DEADLINE',
          day_offset: 1,
          send_time: '09:00',
          is_enabled: true,
          version: 1,
          updated_at: new Date('2026-12-01T00:00:00.000Z'),
          updated_by_id: null,
        },
      ]),
    };

    await enqueueMissingSourceReminderJobsBatch(
      tx as never,
      'Deadline',
      [
        {
          sourceId: 'dl-future',
          sourceVersion: 1,
          eventDateYmd: '2026-12-20',
          deduplicationKey: 'dl-future:v1',
          payload: { sourceId: 'dl-future' },
        },
        {
          sourceId: 'dl-delivered',
          sourceVersion: 1,
          eventDateYmd: '2026-12-10',
          deduplicationKey: 'dl-delivered:v1',
          payload: { sourceId: 'dl-delivered' },
        },
      ],
      new Date('2026-12-14T10:00:00.000Z')
    );

    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          sourceId: { in: ['dl-future', 'dl-delivered'] },
          status: 'FAILED',
        }),
      })
    );
    expect(createManyMock).toHaveBeenCalledTimes(1);
  });

  it('#14: listDeadlinesPage enforces tab filtering, truthful counts, due-date ordering, and page clamping', async () => {
    const now = new Date('2026-12-15T10:00:00.000Z');
    const dataset = [
      {
        id: 'dl-overdue',
        matterId: 'm1',
        proceedingId: null,
        sourceDocumentId: null,
        title: 'موعد متأخر',
        deadlineType: 'APPEAL',
        status: 'CONFIRMED',
        dueDate: new Date('2026-12-10T00:00:00.000Z'),
        dueTime: '09:00',
        notes: null,
        legalBasis: null,
        confirmedAt: new Date('2026-12-01T00:00:00.000Z'),
        confirmedById: actor.id,
        completedAt: null,
        completedById: null,
        cancelledAt: null,
        cancelledById: null,
        version: 1,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
        matter: { fileCode: 'M-1', title: 'قضية 1' },
        proceeding: null,
        sourceDocument: null,
      },
      {
        id: 'dl-today',
        matterId: 'm1',
        proceedingId: null,
        sourceDocumentId: null,
        title: 'موعد اليوم',
        deadlineType: 'FILING',
        status: 'CONFIRMED',
        dueDate: new Date('2026-12-15T00:00:00.000Z'),
        dueTime: '11:00',
        notes: null,
        legalBasis: null,
        confirmedAt: new Date('2026-12-02T00:00:00.000Z'),
        confirmedById: actor.id,
        completedAt: null,
        completedById: null,
        cancelledAt: null,
        cancelledById: null,
        version: 1,
        createdAt: new Date('2026-12-02T00:00:00.000Z'),
        updatedAt: new Date('2026-12-02T00:00:00.000Z'),
        matter: { fileCode: 'M-1', title: 'قضية 1' },
        proceeding: null,
        sourceDocument: null,
      },
      {
        id: 'dl-draft-undated',
        matterId: 'm1',
        proceedingId: null,
        sourceDocumentId: null,
        title: 'مسودة بدون تاريخ',
        deadlineType: 'OTHER',
        status: 'DRAFT',
        dueDate: null,
        dueTime: null,
        notes: null,
        legalBasis: null,
        confirmedAt: null,
        confirmedById: null,
        completedAt: null,
        completedById: null,
        cancelledAt: null,
        cancelledById: null,
        version: 1,
        createdAt: new Date('2026-12-03T00:00:00.000Z'),
        updatedAt: new Date('2026-12-03T00:00:00.000Z'),
        matter: { fileCode: 'M-1', title: 'قضية 1' },
        proceeding: null,
        sourceDocument: null,
      },
      {
        id: 'dl-closed',
        matterId: 'm1',
        proceedingId: null,
        sourceDocumentId: null,
        title: 'موعد منجز',
        deadlineType: 'FILING',
        status: 'COMPLETED',
        dueDate: new Date('2026-12-12T00:00:00.000Z'),
        dueTime: null,
        notes: null,
        legalBasis: null,
        confirmedAt: new Date('2026-12-01T00:00:00.000Z'),
        confirmedById: actor.id,
        completedAt: new Date('2026-12-12T00:00:00.000Z'),
        completedById: actor.id,
        cancelledAt: null,
        cancelledById: null,
        version: 2,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: new Date('2026-12-12T00:00:00.000Z'),
        matter: { fileCode: 'M-1', title: 'قضية 1' },
        proceeding: null,
        sourceDocument: null,
      },
    ];

    const matchesWhere = (row: (typeof dataset)[number], where: Record<string, unknown> | undefined): boolean => {
      if (!where) return true;
      if (Array.isArray(where.AND)) {
        return where.AND.every((sub) => matchesWhere(row, sub as Record<string, unknown>));
      }
      if (where.status) {
        if (typeof where.status === 'string' && row.status !== where.status) return false;
        if (
          typeof where.status === 'object' &&
          where.status !== null &&
          'in' in where.status &&
          Array.isArray((where.status as { in: string[] }).in) &&
          !(where.status as { in: string[] }).in.includes(row.status)
        ) {
          return false;
        }
      }
      if (where.dueDate && typeof where.dueDate === 'object' && 'lt' in where.dueDate) {
        const lt = (where.dueDate as { lt: Date }).lt;
        if (!row.dueDate || row.dueDate.getTime() >= lt.getTime()) return false;
      }
      return true;
    };

    mockPrisma.deadline.count.mockImplementation(async ({ where }: { where?: Record<string, unknown> }) => {
      return dataset.filter((row) => matchesWhere(row, where)).length;
    });
    mockPrisma.deadline.findMany.mockImplementation(
      async ({ where, skip = 0, take = 50 }: { where?: Record<string, unknown>; skip?: number; take?: number }) => {
        const filtered = dataset
          .filter((row) => matchesWhere(row, where))
          .sort((a, b) => {
            const aDue = a.dueDate ? a.dueDate.getTime() : Number.POSITIVE_INFINITY;
            const bDue = b.dueDate ? b.dueDate.getTime() : Number.POSITIVE_INFINITY;
            if (aDue !== bDue) return aDue - bDue;
            return a.id.localeCompare(b.id);
          });
        return filtered.slice(skip, skip + take);
      }
    );
    mockPrisma.jobRun.groupBy.mockResolvedValue([]);

    const allPage = await listDeadlinesPage(actor, { tab: 'ALL', page: 1, limit: 2 }, { now });
    expect(allPage.counts).toEqual({
      all: 4,
      draft: 1,
      confirmed: 2,
      overdue: 1,
      closed: 1,
    });
    expect(allPage.total).toBe(4);
    expect(allPage.totalPages).toBe(2);
    expect(allPage.items.map((i) => i.id)).toEqual(['dl-overdue', 'dl-closed']);

    const allPageClamped = await listDeadlinesPage(actor, { tab: 'ALL', page: 9, limit: 2 }, { now });
    expect(allPageClamped.page).toBe(2);
    expect(allPageClamped.items.map((i) => i.id)).toEqual(['dl-today', 'dl-draft-undated']);

    const overduePage = await listDeadlinesPage(actor, { tab: 'OVERDUE', page: 1, limit: 50 }, { now });
    expect(overduePage.total).toBe(1);
    expect(overduePage.items.map((i) => i.id)).toEqual(['dl-overdue']);

    const impossiblePage = await listDeadlinesPage(
      actor,
      { tab: 'DRAFT', status: 'CONFIRMED', page: 1, limit: 50 },
      { now }
    );
    expect(impossiblePage.total).toBe(0);
    expect(impossiblePage.items).toEqual([]);
    expect(impossiblePage.counts).toEqual({ all: 4, draft: 1, confirmed: 2, overdue: 1, closed: 1 });
  });

  it('#38: lockTaskForMutation rejects mutations when proceeding linked via task.deadline or task.hearing is archived', async () => {
    const taskId = '66666666-6666-4666-8666-666666666666';
    const matterId = '55555555-5555-4555-8555-555555555555';
    const archivedProcId = '77777777-7777-4777-8777-777777777777';

    const tx = {
      task: {
        findUnique: vi.fn().mockResolvedValue({ id: taskId, matterId }),
      },
      deadline: {
        findUnique: vi.fn().mockResolvedValue({ proceedingId: archivedProcId }),
      },
      hearing: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "matter"')) {
          return Promise.resolve([{ id: matterId, status: 'ACTIVE', archivedAt: null }]);
        }
        if (sql.includes('FROM "task"')) {
          return Promise.resolve([
            {
              id: taskId,
              proceeding_id: null,
              deadline_id: '88888888-8888-4888-8888-888888888888',
              hearing_id: null,
            },
          ]);
        }
        if (sql.includes('FROM "proceeding"')) {
          return Promise.resolve([{ id: archivedProcId, archivedAt: new Date('2026-12-01T00:00:00.000Z') }]);
        }
        return Promise.resolve([]);
      }),
    };
    mockPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx));

    await expect(
      completeTask(actor, {
        taskId,
        expectedVersion: 1,
        idempotencyKey: 'complete-archived-dl-proc',
      })
    ).rejects.toThrow(ProceedingArchivedError);
  });

  it('#69: replayDeadline returns recorded idempotency snapshot without leaking later mutation fields', async () => {
    const deadlineId = '99999999-9999-4999-8999-999999999999';
    const matterId = '55555555-5555-4555-8555-555555555555';

    // Simulate a later mutation (e.g. completed & cancelled/date-changed fields) present on the DB row
    const mutatedRow = {
      id: deadlineId,
      matterId,
      matter: { id: matterId, fileCode: 'M-1', title: 'قضية' },
      proceedingId: null,
      proceeding: null,
      title: 'ميعاد طعن',
      dueDate: new Date('2026-12-25T00:00:00.000Z'),
      dueTime: '10:00',
      source: 'قانون المرافعات',
      basisNotes: 'مراجعة المحامي',
      sourceDocumentId: null,
      sourceDocument: null,
      status: 'COMPLETED',
      confirmedAt: new Date('2026-12-14T08:00:00.000Z'),
      confirmedById: actor.id,
      confirmedByName: actor.name,
      dateChangeReason: 'تعديل لاحق',
      completionDescription: 'تم الإيداع لاحقاً',
      completedDate: new Date('2026-12-24T00:00:00.000Z'),
      completedAt: new Date('2026-12-24T09:00:00.000Z'),
      completedById: actor.id,
      cancellationReason: 'إلغاء لاحق',
      cancelledAt: new Date('2026-12-24T10:00:00.000Z'),
      version: 4,
      createdAt: new Date('2026-12-10T08:00:00.000Z'),
      updatedAt: new Date('2026-12-24T10:00:00.000Z'),
    };

    claimIdempotencyKeyMock.mockResolvedValueOnce({
      isReplay: true,
      resultId: deadlineId,
      resultPayload: {
        id: deadlineId,
        version: 2,
        status: 'CONFIRMED',
        dueDate: '2026-12-20',
        dueTime: '09:00',
        confirmedAt: '2026-12-14T08:00:00.000Z',
        confirmedById: actor.id,
        confirmedByName: actor.name,
        dateChangeReason: null,
        completionDescription: null,
        completedDate: null,
        completedAt: null,
        completedById: null,
        cancellationReason: null,
        cancelledAt: null,
        updatedAt: '2026-12-14T08:00:00.000Z',
      },
    });

    const tx = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      deadline: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(mutatedRow),
      },
      jobRun: {
        count: vi.fn().mockResolvedValue(1),
      },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx));

    const replayed = await confirmDeadline(actor, {
      deadlineId,
      expectedVersion: 1,
      dueDate: '2026-12-20',
      dueTime: '09:00',
      source: 'قانون المرافعات',
      basisNotes: 'مراجعة المحامي',
      lawyerReviewed: true,
      confirmationAccepted: true,
      idempotencyKey: 'confirm-replay-1',
    });

    expect(replayed.status).toBe('CONFIRMED');
    expect(replayed.version).toBe(2);
    expect(replayed.completionDescription).toBeNull();
    expect(replayed.completedById).toBeNull();
    expect(replayed.cancellationReason).toBeNull();
    expect(replayed.dateChangeReason).toBeNull();
  });

  it('#70: correctHearingResult distinguishes undefined vs null for nextHearingDate and nextHearingTime in idempotency intent', async () => {
    const hearingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    claimIdempotencyKeyMock.mockResolvedValue({
      isReplay: true,
      resultId: 'res-1',
      resultPayload: { id: 'res-1', revision: 2 },
    });
    const tx = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      hearingResult: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'res-1',
          hearingId,
          revision: 2,
          decisionText: 'تأجيل',
          summary: null,
          attendance: null,
          notes: null,
          nextDateDisposition: 'UNDETERMINED',
          correctionReason: 'تصحيح',
          decisionDocumentId: null,
          decisionDocument: null,
          recordedById: actor.id,
          recordedAt: new Date('2026-12-14T10:00:00.000Z'),
          createdAt: new Date('2026-12-14T10:00:00.000Z'),
          updatedAt: new Date('2026-12-14T10:00:00.000Z'),
        }),
      },
    };
    mockPrisma.$transaction.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx));

    await correctHearingResult(actor, {
      hearingId,
      expectedVersion: 1,
      decision: 'تأجيل',
      reason: 'تصحيح',
      idempotencyKey: 'corr-1',
    });
    const firstPayload = claimIdempotencyKeyMock.mock.calls[0][1].payload as Record<string, unknown>;

    await correctHearingResult(actor, {
      hearingId,
      expectedVersion: 1,
      decision: 'تأجيل',
      reason: 'تصحيح',
      nextHearingDate: null,
      nextHearingTime: null,
      idempotencyKey: 'corr-2',
    });
    const secondPayload = claimIdempotencyKeyMock.mock.calls[1][1].payload as Record<string, unknown>;

    expect(firstPayload.nextHearingDate).toBeUndefined();
    expect(firstPayload.nextHearingTime).toBeUndefined();
    expect(secondPayload.nextHearingDate).toBeNull();
    expect(secondPayload.nextHearingTime).toBeNull();
    expect(JSON.stringify(firstPayload)).not.toBe(JSON.stringify(secondPayload));
  });
});
