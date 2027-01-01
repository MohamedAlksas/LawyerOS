import type { Prisma } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { addCairoDays, getCairoTodayDateString, parseCalendarDateToUtcDate } from '@/lib/cairo-date';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import type { TodayList } from './productivity-types';

// The preview, its counts and the paged list must agree on record visibility.
export function agendaVisibility(courtFilterId?: string) {
  const hearingProceedingWhere: Prisma.ProceedingWhereInput = {
    archivedAt: null,
    ...(courtFilterId ? { courtId: courtFilterId } : {}),
    matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
  };
  const deadlineBaseWhere: Prisma.DeadlineWhereInput = {
    matter: { archivedAt: null, status: { not: 'ARCHIVED' } },
    AND: [
      { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
      ...(courtFilterId ? [{ proceeding: { courtId: courtFilterId } }] : []),
    ],
  };

  const taskBaseAnd: Prisma.TaskWhereInput[] = [
    {
      OR: [
        { matterId: null },
        { matter: { archivedAt: null, status: { not: 'ARCHIVED' } } },
      ],
    },
    { OR: [{ proceedingId: null }, { proceeding: { archivedAt: null } }] },
    { OR: [{ hearingId: null }, { hearing: { proceeding: { archivedAt: null } } }] },
    {
      OR: [
        { deadlineId: null },
        { deadline: { proceedingId: null } },
        { deadline: { proceeding: { archivedAt: null } } },
      ],
    },
    ...(courtFilterId
      ? [
          {
            OR: [
              { proceeding: { courtId: courtFilterId } },
              { hearing: { proceeding: { courtId: courtFilterId } } },
              { deadline: { proceeding: { courtId: courtFilterId } } },
            ],
          },
        ]
      : []),
  ];
  return { hearingProceedingWhere, deadlineBaseWhere, taskBaseAnd };
}

export const AGENDA_BUCKET_LIMIT = 200;
const PAGE_SIZE = 50;

function dailyFilters(day: Date) {
  const { hearingProceedingWhere, deadlineBaseWhere, taskBaseAnd } = agendaVisibility();
  return {
    hearing: { proceeding: hearingProceedingWhere, status: 'SCHEDULED', hearingDate: day } satisfies Prisma.HearingWhereInput,
    deadline: { ...deadlineBaseWhere, status: 'CONFIRMED', dueDate: { lte: day } } satisfies Prisma.DeadlineWhereInput,
    task: { AND: taskBaseAnd, status: { in: ['OPEN', 'IN_PROGRESS'] }, dueDate: { lte: day } } satisfies Prisma.TaskWhereInput,
  };
}

// Only count a bucket when its sentinel row proves there are more records.
// Today's date and overdue (< today) are disjoint. Count their union once.
export async function countDailyOverflow(day: Date, overflow: {
  hearings: boolean;
  deadlines: boolean;
  tasks: boolean;
  undated: boolean;
}) {
  const db = getPrismaClient();
  const { hearing, deadline, task } = dailyFilters(day);
  const [counts, deadlines, tasks, undated] = await Promise.all([
    overflow.hearings ? db.hearing.count({ where: hearing, select: { _all: true, hearingTime: true } }) : undefined,
    overflow.deadlines ? db.deadline.count({ where: deadline }) : undefined,
    overflow.tasks ? db.task.count({ where: task }) : undefined,
    overflow.undated ? db.task.count({ where: { ...task, dueDate: null } }) : undefined,
  ]);
  return { hearings: counts?._all, untimed: counts && counts._all - counts.hearingTime, deadlines, tasks, undated };
}

interface DailyRow {
  id: string;
  title: string;
  date: Date | null;
  time: string | null;
  href: string | null;
  fileCode?: string;
  done?: boolean;
}

export async function listTodaySection(actor: Actor, section: TodayList, page: number, now = new Date()) {
  assertAuthorized(actor, 'READ_CLIENT_DATA');
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new RangeError('Invalid page');
  const db = getPrismaClient();
  const today = getCairoTodayDateString(now);
  const date = section === 'tomorrow' ? addCairoDays(today, 1) : today;
  const day = parseCalendarDateToUtcDate(date)!;
  const { hearing, deadline, task } = dailyFilters(day);
  const bounds = { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE + 1 };
  const matter = { select: { fileCode: true, title: true } };
  let rows: DailyRow[];
  if (section === 'hearings' || section === 'tomorrow' || section === 'untimed') {
    const results = await db.hearing.findMany({
      ...bounds,
      where: { ...hearing, ...(section === 'untimed' ? { hearingTime: null } : {}) },
      select: { id: true, hearingTime: true, proceeding: { select: { matter, court: { select: { name: true } } } } },
      orderBy: [{ hearingTime: 'asc' }, { id: 'asc' }],
    });
    rows = results.map(h => ({
      id: h.id, title: h.proceeding.court.name + ' · ' + h.proceeding.matter.title,
      date: day, time: h.hearingTime, href: '/hearings/' + h.id, fileCode: h.proceeding.matter.fileCode,
    }));
  } else if (section === 'deadlines' || section === 'drafts') {
    const results = await db.deadline.findMany({
      ...bounds,
      where: section === 'drafts' ? { ...agendaVisibility().deadlineBaseWhere, status: 'DRAFT' } : deadline,
      select: { id: true, matterId: true, title: true, dueDate: true, dueTime: true, matter },
      orderBy: [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
    });
    rows = results.map(d => ({
      id: d.id, title: d.title, date: d.dueDate, time: d.dueTime, fileCode: d.matter.fileCode,
      href: section === 'drafts' ? '/deadlines?review=' + d.id : '/matters/' + d.matterId,
    }));
  } else {
    const results = await db.task.findMany({
      ...bounds,
      where: section === 'home-tasks'
        ? { ...task, dueDate: day, status: { in: ['OPEN', 'IN_PROGRESS', 'DONE'] } }
        : section === 'undated' ? { ...task, dueDate: null } : task,
      select: { id: true, matterId: true, title: true, dueDate: true, dueTime: true, matter, status: true },
      orderBy: section === 'undated' ? [{ createdAt: 'desc' }, { id: 'asc' }]
        : [{ dueDate: 'asc' }, { dueTime: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
    });
    rows = results.map(t => ({
      id: t.id, title: t.title, date: t.dueDate, time: t.dueTime, fileCode: t.matter?.fileCode,
      href: t.matterId ? '/matters/' + t.matterId : null, done: t.status === 'DONE',
    }));
  }
  return { date, rows: rows.slice(0, PAGE_SIZE), hasNext: rows.length > PAGE_SIZE };
}
