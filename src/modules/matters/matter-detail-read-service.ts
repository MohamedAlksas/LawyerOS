import { z } from 'zod';
import type { HearingStatus, ProceedingInstance } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  getCairoTodayDateString,
} from '@/lib/cairo-date';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import {
  EXCLUDED_OFFICE_ACTIVITY_ACTIONS,
  EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES,
  FINANCE_ACTIVITY_ACTIONS,
  getSafeAuditActionLabel,
} from '@/modules/productivity/home-overview-service';
import { MatterValidationError, NotFoundError } from './matter-types';

const prisma = new Proxy({} as ReturnType<typeof getPrismaClient>, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

const matterIdSchema = z.string().uuid('معرف ملف القضية غير صالح.');

export interface MatterDetailHearingDTO {
  id: string;
  proceedingId: string;
  proceedingLabel: string;
  instance: ProceedingInstance;
  courtName: string;
  circuit: string | null;
  hearingDate: string;
  hearingTime: string | null;
  timeLabel: string;
  courtHall: string | null;
  purpose: string | null;
  rollNumber: string | null;
  status: HearingStatus;
  version: number;
  latestResultSummary: string | null;
}

export interface MatterDetailActivityItemDTO {
  id: string;
  action: string;
  label: string;
  entityType: string;
  entityId: string;
  actorName: string | null;
  createdAtIso: string;
  cairoDate: string;
}

export interface MatterDetailExtrasDTO {
  matterId: string;
  hearings: MatterDetailHearingDTO[];
  hearingCount: number;
  activity: MatterDetailActivityItemDTO[];
}

function buildProceedingLabel(proceeding: {
  court: { name: string };
  numberText: string | null;
  yearLabel: string | null;
}): string {
  const docket = proceeding.numberText
    ? `${proceeding.numberText}${proceeding.yearLabel ? ` / ${proceeding.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
  return `${proceeding.court.name} — ${docket}`;
}

const MATTER_HEARINGS_LIMIT = 100;
const MATTER_ACTIVITY_LIMIT = 50;

export async function getMatterDetailExtras(
  actor: Actor,
  matterId: string
): Promise<MatterDetailExtrasDTO> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const parsedId = matterIdSchema.safeParse(matterId);
  if (!parsedId.success) {
    throw new MatterValidationError('معرف ملف القضية غير صالح.');
  }
  const validMatterId = parsedId.data;

  const existingMatter = await prisma.matter.findUnique({
    where: { id: validMatterId },
    select: { id: true },
  });
  if (!existingMatter) {
    throw new NotFoundError('ملف القضية غير موجود.');
  }

  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canReadFinance = authorize(actor, 'READ_FINANCE');

  const [hearingsRaw, proceedings, tasks, deadlines, documents] = await Promise.all([
    prisma.hearing.findMany({
      where: {
        proceeding: {
          matterId: validMatterId,
        },
      },
      select: {
        id: true,
        proceedingId: true,
        hearingDate: true,
        hearingTime: true,
        courtHall: true,
        purpose: true,
        rollNumber: true,
        status: true,
        version: true,
        proceeding: {
          select: {
            id: true,
            instance: true,
            numberText: true,
            yearLabel: true,
            circuit: true,
            court: { select: { name: true } },
          },
        },
        results: {
          select: {
            summary: true,
            decisionText: true,
          },
          orderBy: [{ revision: 'desc' }],
          take: 1,
        },
      },
      orderBy: [{ hearingDate: 'desc' }, { hearingTime: 'asc' }, { id: 'asc' }],
      take: MATTER_HEARINGS_LIMIT + 1,
    }),
    prisma.proceeding.findMany({
      where: { matterId: validMatterId },
      select: { id: true },
    }),
    prisma.task.findMany({
      where: { matterId: validMatterId },
      select: { id: true },
    }),
    prisma.deadline.findMany({
      where: { matterId: validMatterId },
      select: { id: true },
    }),
    canReadDocuments
      ? prisma.document.findMany({
          where: { matterId: validMatterId },
          select: { id: true },
        })
      : Promise.resolve([]),
  ]);

  const proceedingIds = proceedings.map((p) => p.id);
  const allHearingRowsForAudit =
    proceedingIds.length > 0
      ? await prisma.hearing.findMany({
          where: { proceedingId: { in: proceedingIds } },
          select: { id: true },
        })
      : [];
  const hearingIds = allHearingRowsForAudit.map((h) => h.id);
  const taskIds = tasks.map((t) => t.id);
  const deadlineIds = deadlines.map((d) => d.id);
  const documentIds = documents.map((d) => d.id);

  const entityFilters: Array<{ entityType: string; entityId: string | { in: string[] } }> = [
    { entityType: 'Matter', entityId: validMatterId },
  ];
  if (proceedingIds.length > 0) {
    entityFilters.push({ entityType: 'Proceeding', entityId: { in: proceedingIds } });
  }
  if (hearingIds.length > 0) {
    entityFilters.push({ entityType: 'Hearing', entityId: { in: hearingIds } });
  }
  if (taskIds.length > 0) {
    entityFilters.push({ entityType: 'Task', entityId: { in: taskIds } });
  }
  if (deadlineIds.length > 0) {
    entityFilters.push({ entityType: 'Deadline', entityId: { in: deadlineIds } });
  }
  if (documentIds.length > 0 && canReadDocuments) {
    entityFilters.push({ entityType: 'Document', entityId: { in: documentIds } });
  }

  const excludedActions = canReadFinance
    ? [...EXCLUDED_OFFICE_ACTIVITY_ACTIONS]
    : [...EXCLUDED_OFFICE_ACTIVITY_ACTIONS, ...FINANCE_ACTIVITY_ACTIONS];

  const auditRows = await prisma.auditEvent.findMany({
    where: {
      OR: entityFilters,
      action: { notIn: excludedActions },
      entityType: { notIn: [...EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES] },
    },
    select: {
      id: true,
      action: true,
      entityType: true,
      entityId: true,
      userId: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: MATTER_ACTIVITY_LIMIT,
  });

  const actorIds = Array.from(new Set(auditRows.map((row) => row.userId).filter(Boolean)));
  const users =
    actorIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, name: true },
        })
      : [];
  const actorNameMap = new Map(users.map((u) => [u.id, u.name]));

  const hearingCount = hearingsRaw.length > MATTER_HEARINGS_LIMIT
    ? await prisma.hearing.count({ where: { proceeding: { matterId: validMatterId } } })
    : hearingsRaw.length;
  const hearings: MatterDetailHearingDTO[] = hearingsRaw.slice(0, MATTER_HEARINGS_LIMIT).map((h) => {
    const latestResult = h.results[0];
    const latestResultSummary =
      latestResult?.summary?.trim() || latestResult?.decisionText?.trim() || null;
    return {
      id: h.id,
      proceedingId: h.proceedingId,
      proceedingLabel: buildProceedingLabel(h.proceeding),
      instance: h.proceeding.instance,
      courtName: h.proceeding.court.name,
      circuit: h.proceeding.circuit ?? null,
      hearingDate: formatUtcDateToIsoDate(h.hearingDate)!,
      hearingTime: h.hearingTime ?? null,
      timeLabel: formatTimeOrUnspecified(h.hearingTime),
      courtHall: h.courtHall ?? null,
      purpose: h.purpose ?? null,
      rollNumber: h.rollNumber ?? null,
      status: h.status,
      version: h.version,
      latestResultSummary,
    };
  });

  const activity: MatterDetailActivityItemDTO[] = auditRows.map((row) => ({
    id: row.id,
    action: row.action,
    label: getSafeAuditActionLabel(row.action),
    entityType: row.entityType,
    entityId: row.entityId,
    actorName: actorNameMap.get(row.userId) ?? null,
    createdAtIso: row.createdAt.toISOString(),
    cairoDate: getCairoTodayDateString(row.createdAt),
  }));

  return {
    matterId: validMatterId,
    hearingCount,
    hearings,
    activity,
  };
}
