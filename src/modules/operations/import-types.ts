export const IMPORT_TEMPLATE_TYPE = 'V1_LIMITED_SINGLE_FILE_MATTERS' as const;
export const IMPORT_TEMPLATE_VERSION = '1.0' as const;

export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_IMPORT_ROWS = 500;
export const SOURCE_NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;

export const IMPORT_TEMPLATE_COLUMNS = [
  'source_row_id',
  'paper_file_code',
  'matter_title',
  'client_name',
  'client_phone',
  'work_type',
  'practice_area',
  'court_name',
  'register_type',
  'case_number',
  'case_year',
  'next_hearing_date',
  'next_hearing_time',
  'paper_location',
  'review_status',
  'reviewer_name',
  'review_date',
] as const;

export type ImportTemplateColumn = (typeof IMPORT_TEMPLATE_COLUMNS)[number];

export const IMPORT_TEMPLATE_COLUMN_LABELS_AR: Record<ImportTemplateColumn, string> = {
  source_row_id: 'معرّف الصف المصدري (إلزامي)',
  paper_file_code: 'كود الملف الورقي',
  matter_title: 'عنوان الملف / الموضوع (إلزامي)',
  client_name: 'اسم الموكل',
  client_phone: 'هاتف الموكل',
  work_type: 'نوع العمل (LITIGATION / CONSULTATION / CONTRACT / OTHER)',
  practice_area: 'التخصص / القسم',
  court_name: 'اسم المحكمة',
  register_type: 'نوع الجدول / القيد',
  case_number: 'رقم القضية',
  case_year: 'سنة القضية',
  next_hearing_date: 'تاريخ الجلسة القادمة (YYYY-MM-DD)',
  next_hearing_time: 'وقت الجلسة القادمة (HH:mm اختياري)',
  paper_location: 'مكان الملف الورقي',
  review_status: 'حالة المراجعة (UNREVIEWED / VERIFIED / DISPUTED)',
  reviewer_name: 'اسم المراجع',
  review_date: 'تاريخ المراجعة (YYYY-MM-DD)',
};

export const IMPORT_HEADER_ALIASES: Record<ImportTemplateColumn, readonly string[]> = {
  source_row_id: ['source_row_id', 'source_id', 'row_id', 'معرف_الصف', 'معرّف الصف', 'كود_الصف'],
  paper_file_code: ['paper_file_code', 'paper_code', 'file_code', 'كود_الملف_الورقي', 'كود الملف الورقي'],
  matter_title: ['matter_title', 'title', 'subject', 'عنوان_الملف', 'عنوان الملف', 'موضوع_الملف'],
  client_name: ['client_name', 'client', 'party_name', 'اسم_الموكل', 'اسم الموكل', 'الموكل'],
  client_phone: ['client_phone', 'phone', 'mobile', 'هاتف_الموكل', 'هاتف الموكل', 'الهاتف'],
  work_type: ['work_type', 'matter_kind', 'kind', 'نوع_العمل', 'نوع العمل'],
  practice_area: ['practice_area', 'category', 'specialty', 'التخصص', 'القسم'],
  court_name: ['court_name', 'court', 'اسم_المحكمة', 'المحكمة'],
  register_type: ['register_type', 'docket_type', 'جدول', 'نوع_الجدول', 'نوع الجدول'],
  case_number: ['case_number', 'number', 'docket_number', 'رقم_القضية', 'رقم القضية'],
  case_year: ['case_year', 'year', 'year_label', 'سنة_القضية', 'سنة القضية'],
  next_hearing_date: ['next_hearing_date', 'hearing_date', 'تاريخ_الجلسة', 'تاريخ الجلسة القادمة'],
  next_hearing_time: ['next_hearing_time', 'hearing_time', 'وقت_الجلسة', 'وقت الجلسة'],
  paper_location: ['paper_location', 'storage_location', 'location', 'مكان_الملف', 'مكان الملف الورقي'],
  review_status: ['review_status', 'verification_status', 'حالة_المراجعة', 'حالة المراجعة'],
  reviewer_name: ['reviewer_name', 'verified_by', 'اسم_المراجع', 'المراجع'],
  review_date: ['review_date', 'verified_date', 'تاريخ_المراجعة', 'تاريخ المراجعة'],
};

export const FORBIDDEN_BALANCE_COLUMN_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s_-])(opening_?)?balance(?:$|[\s_-])/i,
  /(?:^|[\s_-])fees?(_?(due|amount|paid))?(?:$|[\s_-])/i,
  /(?:^|[\s_-])(paid|collected|expense|total)_?(amount|due|fees?)?(?:$|[\s_-])/i,
  /(?:^|[\s_-])paid(?:$|[\s_-])/i,
  /(?:^|[\s_-])due(?:$|[\s_-])/i,
  /(?:^|[\s_-])advance(_?balance)?(?:$|[\s_-])/i,
  /(?:^|[\s_-])client_?advance(?:$|[\s_-])/i,
  /(?:^|[\s_-])expenses?(?:$|[\s_-])/i,
  /(?:^|[\s_-])amount(?:$|[\s_-])/i,
  /(?:^|[\s_-])debit(?:$|[\s_-])/i,
  /(?:^|[\s_-])credit(?:$|[\s_-])/i,
  /الرصيد/u,
  /رصيد/u,
  /أتعاب/u,
  /اتعاب/u,
  /مدفوع/u,
  /محصل/u,
  /مصروف/u,
  /مصاريف/u,
  /أمانة/u,
  /امانة/u,
  /امانه/u,
  /مستحق/u,
];

export type ImportBatchStatusValue =
  | 'DRAFT'
  | 'VALIDATED'
  | 'COMMITTED'
  | 'PARTIALLY_COMMITTED'
  | 'FAILED'
  | 'EXPIRED';

export type ImportApprovalModeValue = 'ALL_OR_NOTHING' | 'VALID_ONLY';
export type ImportRowStatusValue = 'PENDING' | 'INVALID' | 'COMMITTED' | 'SKIPPED';
export type ImportEntityTypeValue = 'PARTY' | 'MATTER' | 'PROCEEDING' | 'HEARING';
export type MigrationVerificationStatusValue = 'UNREVIEWED' | 'VERIFIED' | 'DISPUTED';

export interface ImportTransformationDTO {
  field: ImportTemplateColumn | string;
  originalValue: string;
  normalizedValue: string;
  rule: string;
}

export interface ImportRowIssueDTO {
  code: string;
  field?: string;
  message: string;
}

export interface SimilarPartyCandidateDTO {
  partyId: string;
  name: string;
  primaryPhone: string | null;
  matchReason: 'EXACT_NAME' | 'PHONE' | 'SIMILAR_NAME';
}

export type PartyResolutionChoice =
  | { action: 'CREATE_NEW' }
  | { action: 'LINK_EXISTING'; partyId: string };

export interface ImportRowDTO {
  id: string;
  rowNumber: number;
  sourceRowId: string;
  entityType: ImportEntityTypeValue;
  rowHash: string;
  isDuplicateInBatch: boolean;
  rawPayload: Record<string, string> | null;
  normalizedPayload: Record<string, string | null> | null;
  transformations: ImportTransformationDTO[] | null;
  errors: ImportRowIssueDTO[];
  warnings: ImportRowIssueDTO[];
  similarPartyCandidates: SimilarPartyCandidateDTO[] | null;
  partyResolution: PartyResolutionChoice | null;
  willCreateDraftMatter: boolean;
  willCreateDraftProceeding: boolean;
  status: ImportRowStatusValue;
  outcomeCode: string | null;
  resultPartyId: string | null;
  resultMatterId: string | null;
  resultProceedingId: string | null;
  resultHearingId: string | null;
  committedAt: string | null;
}

export interface ImportBatchSummaryDTO {
  id: string;
  sourceNamespace: string;
  templateType: string;
  templateVersion: string;
  originalFilename: string;
  fileSha256: string;
  fileSizeBytes: number;
  status: ImportBatchStatusValue;
  approvalMode: ImportApprovalModeValue | null;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  duplicateRows: number;
  committedRows: number;
  skippedRows: number;
  draftRecordRows: number;
  ownerId: string;
  ownerName: string;
  previewedAt: string;
  committedAt: string | null;
  closedAt: string | null;
  expiresAt: string;
  stagingCleanedUpAt: string | null;
  rolledBackAt: string | null;
  rollbackReason: string | null;
  lastError: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ImportBatchDetailDTO extends ImportBatchSummaryDTO {
  columnMapping: Record<string, string>;
  rows: ImportRowDTO[];
  stagingRedacted: boolean;
  rollbackInspection?: ImportRollbackInspectionDTO;
}

export interface ImportRollbackBlockerDTO {
  entityType: 'MATTER' | 'PROCEEDING' | 'HEARING' | 'PARTY';
  entityId: string;
  reasonCode: string;
  message: string;
}

export interface ImportRollbackInspectionDTO {
  canRollback: boolean;
  mode: 'DISCARD_UNCOMMITTED' | 'ARCHIVE_UNLINKED_RECORDS' | 'BLOCKED_LATER_ACTIVITY' | 'ALREADY_ROLLED_BACK';
  blockers: ImportRollbackBlockerDTO[];
  summaryMessage: string;
}

export interface ImportRollbackResultDTO {
  batch: ImportBatchDetailDTO;
  archivedMatterIds: string[];
  cancelledHearingIds: string[];
}

export interface PreviewImportInput {
  sourceNamespace: string;
  filename: string;
  csvBytes: Buffer;
  columnMapping?: Partial<Record<ImportTemplateColumn, string>>;
}

export interface CommitImportInput {
  batchId: string;
  approvalMode: ImportApprovalModeValue;
  idempotencyKey: string;
  partyResolutions?: Record<string, PartyResolutionChoice>;
}

export interface RollbackImportInput {
  batchId: string;
  reason: string;
}

export interface ImportTemplateSpecDTO {
  templateType: string;
  templateVersion: string;
  maxFileBytes: number;
  maxRows: number;
  columns: Array<{
    key: ImportTemplateColumn;
    labelAr: string;
    required: boolean;
  }>;
  limitsAr: string[];
}

export class ImportValidationError extends Error {
  public readonly code = 'IMPORT_VALIDATION_ERROR';
  public readonly fieldErrors?: Record<string, string>;

  constructor(message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'ImportValidationError';
    this.fieldErrors = fieldErrors;
  }
}

export class ImportNotFoundError extends Error {
  public readonly code = 'IMPORT_NOT_FOUND';

  constructor(message = 'دفعة الاستيراد المطلوبة غير موجودة.') {
    super(message);
    this.name = 'ImportNotFoundError';
  }
}

export class ImportConflictError extends Error {
  public readonly code = 'IMPORT_CONFLICT';

  constructor(message: string) {
    super(message);
    this.name = 'ImportConflictError';
  }
}

export class ImportExpiredError extends Error {
  public readonly code = 'IMPORT_EXPIRED';

  constructor(message = 'انتهت صلاحية مسودة الاستيراد وتم تنظيف بياناتها المؤقتة.') {
    super(message);
    this.name = 'ImportExpiredError';
  }
}

export class ImportRollbackBlockedError extends Error {
  public readonly code = 'IMPORT_ROLLBACK_BLOCKED';
  public readonly blockers: ImportRollbackBlockerDTO[];

  constructor(message: string, blockers: ImportRollbackBlockerDTO[]) {
    super(message);
    this.name = 'ImportRollbackBlockedError';
    this.blockers = blockers;
  }
}

export class ImportStorageError extends Error {
  public readonly code = 'IMPORT_STORAGE_ERROR';

  constructor(message = 'تعذر حفظ أو قراءة ملف الاستيراد في التخزين الخاص.') {
    super(message);
    this.name = 'ImportStorageError';
  }
}