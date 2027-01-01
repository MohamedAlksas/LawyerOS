import { createHash } from 'node:crypto';
import { Prisma, type TaskStatus } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import {
  addCairoDays,
  formatTimeOrUnspecified,
  formatUtcDateToIsoDate,
  getCairoTodayDateString,
  parseCalendarDateToUtcDate,
  validateStrictCalendarDate,
} from '@/lib/cairo-date';
import { assertAuthorized, authorize } from '@/modules/identity/authorize';
import type { Actor } from '@/modules/identity/types';
import { listFinanceOverview } from '@/modules/finance/finance-service';
import { getTodayOverview, listAgenda } from './productivity-service';
import {
  ProductivityValidationError,
  type HomeActiveMatterDTO,
  type HomeActivityItemDTO,
  type HomeFinanceSummaryDTO,
  type HomeOverviewDTO,
  type HomePrintTasksPageDTO,
  type HomeTaskItemDTO,
} from './productivity-types';

const prisma = new Proxy({} as ReturnType<typeof getPrismaClient>, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

export const SAFE_ACTIVITY_FALLBACK_LABEL = 'إجراء مسجّل';

export const EXCLUDED_OFFICE_ACTIVITY_ACTIONS = [
  'REVEAL_IDENTITY',
  'CONFIRM_OWNER_PROVISIONING',
  'REGENERATE_RECOVERY_CODES',
  'REJECT_RECOVERY_CODE_REGENERATION',
  'REVOKE_SESSION',
  'REVOKE_OTHER_SESSIONS',
] as const;

export const EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES = [
  'PartyIdentity',
  'User',
  'Session',
  'TwoFactor',
  'Account',
  'Verification',
  'OfficeBootstrap',
] as const;

export const FINANCE_ACTIVITY_ACTIONS = [
  'APPROVE_FEE_AGREEMENT',
  'FINANCE_FEE_ADJUSTMENT_POSTED',
  'FINANCE_REFUND_POSTED',
  'FINANCE_TRANSACTION_REVERSED',
  'POST_ADVANCE_RECEIPT',
  'POST_ADVANCE_SPEND',
  'POST_ADVANCE_TO_FEE',
  'POST_EXPENSE_REIMBURSEMENT',
  'POST_FEE_PAYMENT',
  'POST_MIXED_RECEIPT',
  'POST_OPENING_BALANCE',
  'POST_REIMBURSABLE_EXPENSE',
] as const;

const FINANCE_ACTIVITY_ACTION_SET = new Set<string>(FINANCE_ACTIVITY_ACTIONS);
const EXCLUDED_OFFICE_ACTIVITY_ACTION_SET = new Set<string>(EXCLUDED_OFFICE_ACTIVITY_ACTIONS);
const EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPE_SET = new Set<string>(EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES);

const RESOLVABLE_MATTER_ENTITY_TYPES = new Set([
  'Matter',
  'Proceeding',
  'Hearing',
  'Task',
  'Deadline',
  'Document',
]);

export const SAFE_AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ADD_DOCUMENT_VERSION: 'إضافة إصدار جديد لمستند',
  ADD_PROCEEDING: 'إضافة قيد قضائي للملف',
  APPROVE_FEE_AGREEMENT: 'اعتماد اتفاق أتعاب',
  ARCHIVE_MATTER: 'أرشفة ملف قضية',
  ARCHIVE_PROCEEDING: 'أرشفة قيد قضائي',
  CANCEL_DEADLINE: 'إلغاء موعد قانوني',
  CANCEL_DOCUMENT_UPLOAD: 'إلغاء رفع مستند',
  CANCEL_HEARING: 'إلغاء جلسة',
  CANCEL_STALE_FAILED_REMINDER_JOB: 'إلغاء مهمة تذكير متعثرة قديمة',
  CANCEL_TASK: 'إلغاء مهمة',
  CHANGE_DEADLINE_DATE: 'تعديل تاريخ موعد قانوني',
  COMMIT_IMPORT_BATCH: 'اعتماد دفعة استيراد',
  COMPLETE_DEADLINE: 'إتمام موعد قانوني',
  COMPLETE_EXPORT: 'اكتمال تصدير بيانات',
  COMPLETE_TASK: 'إنجاز مهمة',
  CONFIRM_DEADLINE: 'تأكيد موعد قانوني',
  CORRECT_HEARING_RESULT: 'تصحيح نتيجة جلسة',
  CREATE_DEADLINE: 'إضافة مسودة موعد قانوني',
  CREATE_DOCUMENT: 'إضافة مستند جديد',
  CREATE_MATTER: 'فتح ملف قضية جديد',
  CREATE_PARTY: 'إضافة طرف جديد',
  CREATE_TASK: 'إضافة مهمة جديدة',
  DOWNLOAD_DOCUMENT: 'تحميل مستند',
  DOWNLOAD_EXPORT: 'تحميل ملف تصدير',
  FINANCE_FEE_ADJUSTMENT_POSTED: 'تسجيل تسوية أتعاب',
  FINANCE_REFUND_POSTED: 'تسجيل استرداد مالي',
  FINANCE_TRANSACTION_REVERSED: 'عكس قيد مالي',
  IMPORT_ROLLBACK_BLOCKED: 'منع التراجع عن دفعة استيراد',
  INITIATE_DOCUMENT_UPLOAD: 'بدء رفع مستند',
  INITIATE_DOCUMENT_VERSION_UPLOAD: 'بدء رفع إصدار جديد لمستند',
  LINK_MATTER_AUTHORIZATION: 'ربط توكيل بالملف',
  LINK_MATTER_PARTY: 'ربط طرف بالملف',
  LINK_PROCEEDING_PARTY: 'ربط طرف بقيد قضائي',
  MARK_REMINDER_READ: 'تحديد تنبيه كمقروء',
  PIN_DOCUMENT_VERSIONS_FOR_BACKUP: 'تثبيت إصدارات المستندات للنسخ الاحتياطي',
  POST_ADVANCE_RECEIPT: 'تسجيل استلام دفعة مقدمة',
  POST_ADVANCE_SPEND: 'تسجيل صرف من دفعة مقدمة',
  POST_ADVANCE_TO_FEE: 'تسوية أتعاب من دفعة مقدمة',
  POST_EXPENSE_REIMBURSEMENT: 'تسجيل سداد مصاريف مستردة',
  POST_FEE_PAYMENT: 'تسجيل دفعة أتعاب',
  POST_MIXED_RECEIPT: 'تسجيل تحصيل مختلط',
  POST_OPENING_BALANCE: 'تسجيل رصيد افتتاحي',
  POST_REIMBURSABLE_EXPENSE: 'تسجيل مصروف قابل للاسترداد',
  PREVIEW_IMPORT_BATCH: 'معاينة دفعة استيراد',
  PROCEEDING_PARTY_CASCADE_REMOVED: 'إزالة ارتباط طرف بقيد قضائي',
  RECONCILE_DOCUMENT_STORAGE: 'مطابقة تخزين المستندات',
  RECORD_COMMUNICATION: 'تسجيل ملاحظة تواصل',
  RECORD_HEARING_RESULT: 'تسجيل نتيجة جلسة',
  RECORD_POA: 'تسجيل توكيل',
  REJECT_DOCUMENT_UPLOAD: 'رفض رفع مستند',
  RELEASE_BACKUP_FILE_PINS: 'تحرير تثبيت ملفات النسخ الاحتياطي',
  REOPEN_MATTER: 'إعادة فتح ملف قضية',
  REOPEN_PROCEEDING: 'إعادة فتح قيد قضائي',
  REQUEST_EXPORT: 'طلب تصدير بيانات',
  RESCHEDULE_HEARING: 'إعادة جدولة جلسة',
  RETRY_EXPORT: 'إعادة محاولة تصدير بيانات',
  RETRY_REMINDER_JOB: 'إعادة محاولة تذكير',
  ROLLBACK_IMPORT_BATCH: 'التراجع عن دفعة استيراد',
  SCHEDULE_HEARING: 'جدولة جلسة جديدة',
  UNLINK_MATTER_AUTHORIZATION: 'فك ارتباط توكيل عن الملف',
  UNLINK_MATTER_PARTY: 'فك ارتباط طرف عن الملف',
  UNLINK_PROCEEDING_PARTY: 'فك ارتباط طرف عن قيد قضائي',
  UPDATE_DEADLINE_DRAFT: 'تحديث مسودة موعد قانوني',
  UPDATE_DOCUMENT_METADATA: 'تحديث بيانات مستند',
  UPDATE_MATTER: 'تحديث بيانات ملف قضية',
  UPDATE_MATTER_PARTY: 'تحديث صفة طرف في الملف',
  UPDATE_OFFICE_SETTINGS: 'تحديث إعدادات المكتب',
  UPDATE_PARTY: 'تحديث بيانات طرف',
  UPDATE_POA: 'تحديث بيانات توكيل',
  UPDATE_PROCEEDING: 'تحديث بيانات قيد قضائي',
  UPDATE_PROCEEDING_PARTY: 'تحديث صفة طرف في قيد قضائي',
  UPDATE_REMINDER_RULE: 'تحديث قاعدة تذكير',
  UPDATE_TASK: 'تحديث بيانات مهمة',
});

export function isExcludedOfficeActivityAction(action: string): boolean {
  return EXCLUDED_OFFICE_ACTIVITY_ACTION_SET.has(action);
}

export function isExcludedOfficeActivityEntityType(entityType: string): boolean {
  return EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPE_SET.has(entityType);
}

export function getSafeAuditActionLabel(action: string): string {
  if (typeof action !== 'string' || action.length === 0) {
    return SAFE_ACTIVITY_FALLBACK_LABEL;
  }
  if (EXCLUDED_OFFICE_ACTIVITY_ACTION_SET.has(action)) {
    return SAFE_ACTIVITY_FALLBACK_LABEL;
  }
  return Object.prototype.hasOwnProperty.call(SAFE_AUDIT_ACTION_LABELS, action)
    ? SAFE_AUDIT_ACTION_LABELS[action]
    : SAFE_ACTIVITY_FALLBACK_LABEL;
}

export interface RawSafeAuditRow {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  createdAt: Date;
}

export interface ResolvedMatterRef {
  matterId: string;
  matterTitle: string;
}

export function mapAuditRowToHomeActivityItem(
  row: RawSafeAuditRow,
  matterRef: ResolvedMatterRef | null
): HomeActivityItemDTO {
  const safeMatterRef =
    matterRef && RESOLVABLE_MATTER_ENTITY_TYPES.has(row.entityType) ? matterRef : null;
  return {
    id: row.id,
    action: row.action,
    label: getSafeAuditActionLabel(row.action),
    entityType: row.entityType,
    entityId: row.entityId,
    matterId: safeMatterRef?.matterId ?? null,
    matterTitle: safeMatterRef?.matterTitle ?? null,
    createdAtIso: row.createdAt.toISOString(),
    cairoDate: getCairoTodayDateString(row.createdAt),
  };
}

export function sanitizeRecentAuditRows(
  rows: ReadonlyArray<RawSafeAuditRow>,
  resolveMatterRef: (row: RawSafeAuditRow) => ResolvedMatterRef | null,
  options: { canReadFinance: boolean; canReadDocuments?: boolean } = {
    canReadFinance: true,
    canReadDocuments: true,
  }
): HomeActivityItemDTO[] {
  const result: HomeActivityItemDTO[] = [];
  for (const row of rows) {
    if (isExcludedOfficeActivityAction(row.action)) continue;
    if (isExcludedOfficeActivityEntityType(row.entityType)) continue;
    if (options.canReadDocuments === false && row.entityType === 'Document') continue;
    if (!options.canReadFinance && FINANCE_ACTIVITY_ACTION_SET.has(row.action)) continue;
    result.push(mapAuditRowToHomeActivityItem(row, resolveMatterRef(row)));
  }
  return result;
}

const HOME_TODAY_TASKS_LIMIT = 50;
const HOME_PRINT_TASKS_DEFAULT_LIMIT = 100;
const HOME_PRINT_TASKS_MAX_LIMIT = 100;
const HOME_PRINT_MAX_SNAPSHOT_ROWS = 10_000;
const HOME_RECENT_MATTERS_LIMIT = 12;
const HOME_RECENT_ACTIVITY_LIMIT = 10;

const HOME_TODAY_TASKS_ORDER_BY: Prisma.TaskOrderByWithRelationInput[] = [
  { dueTime: 'asc' },
  { createdAt: 'desc' },
  { id: 'asc' },
];

const HOME_TASK_ITEM_SELECT = {
  id: true,
  title: true,
  status: true,
  dueDate: true,
  dueTime: true,
  matterId: true,
  priority: true,
  version: true,
  matter: {
    select: {
      title: true,
      fileCode: true,
    },
  },
} satisfies Prisma.TaskSelect;

type HomeTaskRow = Prisma.TaskGetPayload<{ select: typeof HOME_TASK_ITEM_SELECT }>;

function buildTodayTaskVisibilityWhere(
  cairoTodayUtc: Date,
  statuses: TaskStatus[] = ['OPEN', 'IN_PROGRESS', 'DONE']
): Prisma.TaskWhereInput {
  return {
    dueDate: cairoTodayUtc,
    status: { in: statuses },
    AND: [
      {
        OR: [
          { matterId: null },
          { matter: { archivedAt: null, status: { not: 'ARCHIVED' as const } } },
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
    ],
  };
}

function mapHomeTaskItem(t: HomeTaskRow): HomeTaskItemDTO {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    dueDate: formatUtcDateToIsoDate(t.dueDate),
    dueTime: t.dueTime ?? null,
    timeLabel: formatTimeOrUnspecified(t.dueTime),
    matterId: t.matterId ?? null,
    matterTitle: t.matter?.title ?? null,
    matterFileCode: t.matter?.fileCode ?? null,
    priority: t.priority,
    version: t.version,
  };
}

export async function listHomePrintTasksPage(
  actor: Actor,
  input: { date?: string; page?: number; limit?: number } = {},
  opts?: { now?: Date }
): Promise<HomePrintTasksPageDTO> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const now = opts?.now ?? new Date();
  let cairoDate: string;
  if (input.date !== undefined) {
    const trimmedDate = typeof input.date === 'string' ? input.date.trim() : '';
    if (!validateStrictCalendarDate(trimmedDate)) {
      throw new ProductivityValidationError(
        'تاريخ اليوم غير صالح (يجب أن يكون بصيغة YYYY-MM-DD وتاريخ حقيقي).',
        { date: 'تاريخ غير صالح.' }
      );
    }
    cairoDate = trimmedDate;
  } else {
    cairoDate = getCairoTodayDateString(now);
  }

  const page = input.page ?? 1;
  if (!Number.isInteger(page) || page < 1) {
    throw new ProductivityValidationError('رقم الصفحة غير صالح.', {
      page: 'رقم الصفحة يجب أن يكون عدداً صحيحاً أكبر من أو يساوي 1.',
    });
  }

  const limit = input.limit ?? HOME_PRINT_TASKS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > HOME_PRINT_TASKS_MAX_LIMIT) {
    throw new ProductivityValidationError('حجم الصفحة غير صالح (الحد المسموح من 1 إلى 100).', {
      limit: 'حجم الصفحة يجب أن يكون عدداً صحيحاً بين 1 و 100.',
    });
  }

  const cairoTodayUtc = parseCalendarDateToUtcDate(cairoDate)!;
  const where = buildTodayTaskVisibilityWhere(cairoTodayUtc);

  const snapshot = await prisma.$transaction(
    async (tx) => {
      const total = await tx.task.count({ where });
      if (total > HOME_PRINT_MAX_SNAPSHOT_ROWS) {
        throw new ProductivityValidationError(
          `تجاوز عدد مهام اليوم الحد الأقصى لقطة الطباعة (${HOME_PRINT_MAX_SNAPSHOT_ROWS} مهمة). يرجى تصفية المهام قبل الطباعة.`,
          { limit: 'تجاوز الحد الأقصى لعدد مهام لقطة الطباعة.' }
        );
      }

      const allRows = await tx.task.findMany({
        where,
        select: HOME_TASK_ITEM_SELECT,
        orderBy: HOME_TODAY_TASKS_ORDER_BY,
        take: HOME_PRINT_MAX_SNAPSHOT_ROWS,
      });

      if (allRows.length !== total) {
        throw new ProductivityValidationError(
          'تعذّر التحقق من تناسق لقطة مهام اليوم أثناء تجهيز الطباعة. يرجى إعادة المحاولة.'
        );
      }

      const completedCount = allRows.reduce(
        (acc, row) => acc + (row.status === 'DONE' ? 1 : 0),
        0
      );

      const hasher = createHash('sha256');
      const header = JSON.stringify([cairoDate, allRows.length, completedCount]);
      hasher.update(`${header.length}:${header}`);
      for (let idx = 0; idx < allRows.length; idx += 1) {
        const row = allRows[idx]!;
        const tuple = JSON.stringify([
          idx,
          row.id,
          row.version,
          row.status,
          row.title,
          formatUtcDateToIsoDate(row.dueDate),
          row.dueTime ?? '',
          row.priority,
          row.matterId ?? '',
          row.matter?.title ?? '',
          row.matter?.fileCode ?? '',
        ]);
        hasher.update(`${tuple.length}:${tuple}`);
      }
      const datasetFingerprint = hasher.digest('hex');

      return { allRows, total, completedCount, datasetFingerprint };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );

  const totalPages = Math.max(1, Math.ceil(snapshot.total / limit));
  const start = (page - 1) * limit;
  const items = snapshot.allRows.slice(start, start + limit).map(mapHomeTaskItem);

  return {
    cairoDate,
    items,
    total: snapshot.total,
    completedCount: snapshot.completedCount,
    page,
    limit,
    totalPages,
    hasMore: page < totalPages,
    datasetFingerprint: snapshot.datasetFingerprint,
  };
}

export async function getHomeOverview(
  actor: Actor,
  opts?: { now?: Date }
): Promise<HomeOverviewDTO> {
  assertAuthorized(actor, 'READ_CLIENT_DATA');

  const now = opts?.now ?? new Date();
  const canReadFinance = authorize(actor, 'READ_FINANCE');
  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');

  const todayOverview = await getTodayOverview(actor, { now });
  const cairoToday = todayOverview.cairoToday;
  const cairoTodayUtc = parseCalendarDateToUtcDate(cairoToday)!;
  const tomorrowDate = addCairoDays(cairoToday, 1);

  const todayTasksWhere = buildTodayTaskVisibilityWhere(cairoTodayUtc);
  const todayTasksCompletedWhere = buildTodayTaskVisibilityWhere(cairoTodayUtc, ['DONE']);

  const excludedActions = canReadFinance
    ? [...EXCLUDED_OFFICE_ACTIVITY_ACTIONS]
    : [...EXCLUDED_OFFICE_ACTIVITY_ACTIONS, ...FINANCE_ACTIVITY_ACTIONS];
  const excludedEntityTypes = canReadDocuments
    ? [...EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES]
    : [...EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES, 'Document'];

  const [
    tomorrowAgenda,
    todayTasksSnapshot,
    recentActiveMattersRaw,
    recentAuditRows,
  ] = await Promise.all([
    listAgenda(actor, { view: 'day', anchorDate: tomorrowDate, types: ['HEARING'] }, { now }),
    prisma.$transaction(
      async (tx) => {
        const raw = await tx.task.findMany({
          where: todayTasksWhere,
          select: HOME_TASK_ITEM_SELECT,
          orderBy: HOME_TODAY_TASKS_ORDER_BY,
          take: HOME_TODAY_TASKS_LIMIT,
        });
        const total = await tx.task.count({
          where: todayTasksWhere,
        });
        const completed = await tx.task.count({
          where: todayTasksCompletedWhere,
        });
        return { raw, total, completed };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
    ),
    prisma.matter.findMany({
      where: {
        status: 'ACTIVE',
        archivedAt: null,
      },
      select: {
        id: true,
        fileCode: true,
        title: true,
        kind: true,
        status: true,
        updatedAt: true,
        paperLocation: { select: { name: true } },
        parties: {
          where: { role: 'CLIENT', party: { archivedAt: null } },
          select: { party: { select: { name: true } } },
          orderBy: [{ isPrimaryContact: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      take: HOME_RECENT_MATTERS_LIMIT,
    }),
    prisma.auditEvent.findMany({
      where: {
        action: { notIn: excludedActions },
        entityType: { notIn: excludedEntityTypes },
      },
      select: {
        id: true,
        action: true,
        entityType: true,
        entityId: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: HOME_RECENT_ACTIVITY_LIMIT,
    }),
  ]);

  let financeSummary: HomeFinanceSummaryDTO | null = null;
  let financeUnavailable = false;
  if (canReadFinance) {
    try {
      const financeOverview = await listFinanceOverview(actor, { limit: 1 });
      financeSummary = {
        currency: 'EGP',
        feesChargedPiastres: financeOverview.totals.feesChargedPiastres,
        feesCollectedPiastres: financeOverview.totals.feesCollectedPiastres,
        feesDuePiastres: financeOverview.totals.feesDuePiastres,
        expensesDuePiastres: financeOverview.totals.expensesDuePiastres,
        advanceAvailablePiastres: financeOverview.totals.advanceAvailablePiastres,
      };
    } catch {
      financeSummary = null;
      financeUnavailable = true;
    }
  }

  // Resolve matterId/matterTitle strictly for authorized entity types only.
  const matterIds = new Set<string>();
  const proceedingIds = new Set<string>();
  const hearingIds = new Set<string>();
  const taskIds = new Set<string>();
  const deadlineIds = new Set<string>();
  const documentIds = new Set<string>();

  for (const row of recentAuditRows) {
    if (!row.entityId) continue;
    switch (row.entityType) {
      case 'Matter':
        matterIds.add(row.entityId);
        break;
      case 'Proceeding':
        proceedingIds.add(row.entityId);
        break;
      case 'Hearing':
        hearingIds.add(row.entityId);
        break;
      case 'Task':
        taskIds.add(row.entityId);
        break;
      case 'Deadline':
        deadlineIds.add(row.entityId);
        break;
      case 'Document':
        if (canReadDocuments) documentIds.add(row.entityId);
        break;
      default:
        break;
    }
  }

  const [mattersRes, proceedingsRes, hearingsRes, tasksRes, deadlinesRes, documentsRes] =
    await Promise.all([
      matterIds.size > 0
        ? prisma.matter.findMany({
            where: { id: { in: Array.from(matterIds) } },
            select: { id: true, title: true },
          })
        : Promise.resolve([]),
      proceedingIds.size > 0
        ? prisma.proceeding.findMany({
            where: { id: { in: Array.from(proceedingIds) } },
            select: { id: true, matterId: true, matter: { select: { title: true } } },
          })
        : Promise.resolve([]),
      hearingIds.size > 0
        ? prisma.hearing.findMany({
            where: { id: { in: Array.from(hearingIds) } },
            select: {
              id: true,
              proceeding: { select: { matterId: true, matter: { select: { title: true } } } },
            },
          })
        : Promise.resolve([]),
      taskIds.size > 0
        ? prisma.task.findMany({
            where: { id: { in: Array.from(taskIds) } },
            select: { id: true, matterId: true, matter: { select: { title: true } } },
          })
        : Promise.resolve([]),
      deadlineIds.size > 0
        ? prisma.deadline.findMany({
            where: { id: { in: Array.from(deadlineIds) } },
            select: { id: true, matterId: true, matter: { select: { title: true } } },
          })
        : Promise.resolve([]),
      documentIds.size > 0 && canReadDocuments
        ? prisma.document.findMany({
            where: { id: { in: Array.from(documentIds) } },
            select: { id: true, matterId: true, matter: { select: { title: true } } },
          })
        : Promise.resolve([]),
    ]);

  const matterMap = new Map<string, ResolvedMatterRef>(
    mattersRes.map((m) => [m.id, { matterId: m.id, matterTitle: m.title }])
  );
  const proceedingMap = new Map<string, ResolvedMatterRef>(
    proceedingsRes.map((p) => [p.id, { matterId: p.matterId, matterTitle: p.matter.title }])
  );
  const hearingMap = new Map<string, ResolvedMatterRef>(
    hearingsRes.map((h) => [
      h.id,
      { matterId: h.proceeding.matterId, matterTitle: h.proceeding.matter.title },
    ])
  );
  const taskMap = new Map<string, ResolvedMatterRef>();
  for (const t of tasksRes) {
    if (t.matterId && t.matter) {
      taskMap.set(t.id, { matterId: t.matterId, matterTitle: t.matter.title });
    }
  }
  const deadlineMap = new Map<string, ResolvedMatterRef>(
    deadlinesRes.map((d) => [d.id, { matterId: d.matterId, matterTitle: d.matter.title }])
  );
  const documentMap = new Map<string, ResolvedMatterRef>();
  for (const d of documentsRes) {
    if (d.matterId && d.matter) {
      documentMap.set(d.id, { matterId: d.matterId, matterTitle: d.matter.title });
    }
  }

  const {
    raw: todayTasksRaw,
    total: todayTasksTotal,
    completed: todayTasksCompleted,
  } = todayTasksSnapshot;

  const todayTasks: HomeTaskItemDTO[] = todayTasksRaw.map(mapHomeTaskItem);

  const recentActiveMatters: HomeActiveMatterDTO[] = recentActiveMattersRaw.map((m) => ({
    id: m.id,
    fileCode: m.fileCode,
    title: m.title,
    kind: m.kind,
    status: m.status,
    primaryClientName: m.parties[0]?.party?.name ?? null,
    paperLocationName: m.paperLocation?.name ?? null,
    updatedAtIso: m.updatedAt.toISOString(),
  }));

  const recentActivity = sanitizeRecentAuditRows(
    recentAuditRows,
    (row) => {
      switch (row.entityType) {
        case 'Matter':
          return matterMap.get(row.entityId) ?? null;
        case 'Proceeding':
          return proceedingMap.get(row.entityId) ?? null;
        case 'Hearing':
          return hearingMap.get(row.entityId) ?? null;
        case 'Task':
          return taskMap.get(row.entityId) ?? null;
        case 'Deadline':
          return deadlineMap.get(row.entityId) ?? null;
        case 'Document':
          return canReadDocuments ? (documentMap.get(row.entityId) ?? null) : null;
        default:
          return null;
      }
    },
    { canReadFinance, canReadDocuments }
  );

  return {
    ...todayOverview,
    todayTasks,
    todayTasksTotal,
    todayTasksCompleted,
    tomorrowDate,
    tomorrowHearings: tomorrowAgenda.hearings,
    tomorrowHearingsTotal: tomorrowAgenda.dailyOverflow?.hearings ?? tomorrowAgenda.hearings.length,
    recentActiveMatters,
    financeSummary,
    financeUnavailable,
    recentActivity,
  };
}
