import { z } from 'zod';
import { HearingStatus, MatterStatus, TaskPriority, TaskStatus, type Prisma } from '@prisma/client';
import { recordAuditEvent } from '@/lib/audit';
import { AuthorizationError } from '../types';
import { permits, type Action, type Policy, type RecordFacts } from './policy';
import { TeamConflict } from './service';

// Action determines entity type. Only bounded state transitions can carry
// values. For free text and private fields the event contains field names only.
const targets = {
  M02: 'Matter',
  M03: 'Matter',
  M04: 'Proceeding',
  M05: 'Proceeding',
  M06: 'MatterNoteRevision',
  M07: 'MatterNoteRevision',
  M08: 'Matter',
  M09: 'Matter',
  M10: 'Matter',
  H02: 'Hearing',
  H03: 'Hearing',
  H04: 'Hearing',
  H05: 'Hearing',
  H06: 'Hearing',
  H09: 'Hearing',
  H10: 'Deadline',
  H11: 'Deadline',
  P02: 'Party',
  P03: 'Party',
  P08: 'PowerOfAttorney',
  D01: 'Document',
  D02: 'Document',
  D03: 'Document',
  D04: 'Document',
  D05: 'Document',
  D06: 'Document',
  D07: 'Document',
  D08: 'Document',
  T03: 'Task',
  T04: 'Task',
  T05: 'Task',
  T06: 'Task',
  T07: 'Task',
  T08: 'Task',
} as const satisfies Partial<Record<Action, string>>;
const fields = {
  Matter: ['title', 'kind', 'status', 'assignment', 'practiceAreaId'],
  MatterNoteRevision: ['notes'],
  Proceeding: ['courtId', 'instance', 'registration', 'status'],
  Hearing: [
    'hearingDate',
    'hearingTime',
    'purpose',
    'rollNumber',
    'courtHall',
    'status',
    'result',
    'assignment',
  ],
  Deadline: ['title', 'dueDate', 'dueTime', 'status'],
  Party: ['name', 'kind', 'primaryPhone', 'additionalPhones', 'email', 'address', 'notes'],
  PowerOfAttorney: ['poaType', 'issueDate', 'humanReviewStatus', 'documentId'],
  Document: ['title', 'documentType', 'documentDate', 'tags', 'currentVersionId', 'description'],
  Task: [
    'title',
    'details',
    'priority',
    'status',
    'dueDate',
    'dueTime',
    'assignment',
    'completedAt',
  ],
} as const;
const input = z.strictObject({
  action: z.enum(Object.keys(targets) as (keyof typeof targets)[]),
  entityId: z.uuid(),
  version: z.number().int().positive(),
  requestId: z.uuid(),
  fields: z.array(z.string()).max(16),
  transition: z
    .strictObject({ field: z.enum(['status', 'priority']), before: z.string(), after: z.string() })
    .optional(),
  reason: z
    .enum(['correction', 'reschedule', 'cancellation', 'archive', 'reopen', 'assignment'])
    .optional(),
});
export type Change = z.infer<typeof input>;
type Context = {
  userId: string;
  memberId: string;
  policy: Policy;
  revision: number;
  matterId: string;
  hearingId?: string;
  base: RecordFacts;
};

export async function recordChange(tx: Prisma.TransactionClient, context: Context, change: Change) {
  const event = input.parse(change);
  const { action, entityId: id, version, fields: changed, transition, requestId, reason } = event;
  const { policy, memberId, userId, matterId, hearingId, base, revision } = context;
  const entityType = targets[action];
  const allowed: readonly string[] = fields[entityType];
  const read = ['D01', 'D04', 'D05', 'D08'].includes(action);
  if (
    base.domain !== 'office' ||
    changed.some((f) => !allowed.includes(f)) ||
    new Set(changed).size !== changed.length ||
    (read ? changed.length || transition || reason : !changed.length)
  )
    throw new AuthorizationError();

  const facts = { ...base };
  let row: { version: number; status?: string; priority?: string } | null;
  const versionOnly = { version: true } as const;
  const party = { trashedAt: null, matterParties: { some: { matterId } } };
  switch (entityType) {
    case 'Matter':
      if (id !== matterId) throw new AuthorizationError();
      row = await tx.matter.findFirst({
        where: { id, trashedAt: null },
        select: { version: true, status: true },
      });
      break;
    case 'MatterNoteRevision': {
      row = await tx.matterNoteRevision.findFirst({
        where: { id, matterId, changedById: userId },
        select: versionOnly,
      });
      if (action === 'M07') {
        const previous = await tx.matterNoteRevision.findFirst({
          where: { matterId, version: { lt: version } },
          orderBy: { version: 'desc' },
          select: { changedById: true },
        });
        facts.ownNote = previous?.changedById === userId;
      }
      break;
    }
    case 'Proceeding':
      row = await tx.proceeding.findFirst({
        where: { id, matterId, trashedAt: null },
        select: versionOnly,
      });
      break;
    case 'Hearing':
      if (id !== hearingId) throw new AuthorizationError();
      row = await tx.hearing.findFirst({
        where: { id, trashedAt: null, proceeding: { matterId, trashedAt: null } },
        select: { version: true, status: true },
      });
      break;
    case 'Deadline':
      row = await tx.deadline.findFirst({
        where: { id, matterId, trashedAt: null },
        select: versionOnly,
      });
      break;
    case 'Party':
      row = await tx.party.findFirst({ where: { id, ...party }, select: versionOnly });
      break;
    case 'PowerOfAttorney':
      row = await tx.powerOfAttorney.findFirst({ where: { id, party }, select: versionOnly });
      break;
    case 'Task': {
      const task = await tx.task.findFirst({
        where: { id, matterId, trashedAt: null, ...(hearingId ? { hearingId } : {}) },
        select: {
          version: true,
          status: true,
          priority: true,
          teamAssignments: { where: { memberId }, select: { id: true } },
        },
      });
      facts.ownTask = !!task?.teamAssignments.length;
      row = task;
      break;
    }
    case 'Document': {
      const document = await tx.document.findFirst({
        where: {
          id,
          matterId,
          archivedAt: null,
          ...(hearingId ? { hearingId } : {}),
          sensitivity: { not: 'RESTRICTED' },
          documentType: { notIn: ['RECEIPT_COPY', 'ID_COPY'] },
          feeAgreements: { none: {} },
          expenses: { none: {} },
        },
        select: { version: true, teamVisibility: true },
      });
      facts.visibility = document?.teamVisibility;
      row = document;
      break;
    }
  }
  if (!row || !permits(policy, action, facts)) throw new AuthorizationError();
  if (row.version !== version) throw new TeamConflict();
  if (transition) {
    const { field, before, after } = transition;
    const states: readonly string[] =
      field === 'priority'
        ? Object.values(TaskPriority)
        : entityType === 'Matter'
          ? Object.values(MatterStatus)
          : entityType === 'Hearing'
            ? Object.values(HearingStatus)
            : Object.values(TaskStatus);
    if (
      !changed.includes(field) ||
      before === after ||
      !states.includes(before) ||
      row[field] !== after
    )
      throw new AuthorizationError();
  }
  await recordAuditEvent(tx, {
    userId,
    action: 'TEAM_' + action,
    entityType,
    entityId: id,
    requestId,
    reason,
    changedFields: {
      matterId,
      version,
      policyRevision: revision,
      fields: changed,
      ...(transition ? { transition } : {}),
    },
  });
}
