import type {
  ExportReportType,
  MatterArchiveZipData,
  ReportPreviewDTO,
} from '@/modules/operations/export-types';

export type ArchivePreviewGuardStatus =
  | 'FRESH'
  | 'READY'
  | 'STALE_RECOVERY'
  | 'REFRESH_REQUIRED';

export interface ArchiveDocMeta {
  documentId: string;
  versionId: string;
  sizeBytes: number;
  title: string;
  originalFileName: string;
}

export type ArchiveSelectionState =
  | { mode: 'ALL_MINUS_EXCLUDED'; excludedDocs: Record<string, ArchiveDocMeta> }
  | { mode: 'EXPLICIT_SUBSET'; selectedDocs: Record<string, ArchiveDocMeta> };

export interface ArchiveSelectionStats {
  selectedCount: number;
  selectedBytes: number;
  maxArchiveBytes: number;
  maxArchiveDocuments: number;
  exceedsBytes: boolean;
  exceedsCount: boolean;
  isOversized: boolean;
  isEmptySubset: boolean;
  isPartialSubset: boolean;
}

export function createInitialArchiveSelectionState(): ArchiveSelectionState {
  return { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: {} };
}

export function isArchiveDocumentChecked(
  state: ArchiveSelectionState,
  documentId: string
): boolean {
  if (state.mode === 'ALL_MINUS_EXCLUDED') {
    return !Object.prototype.hasOwnProperty.call(state.excludedDocs, documentId);
  }
  return Object.prototype.hasOwnProperty.call(state.selectedDocs, documentId);
}

export function toggleArchiveDocument(
  state: ArchiveSelectionState,
  doc: ArchiveDocMeta,
  checked: boolean
): ArchiveSelectionState {
  if (state.mode === 'ALL_MINUS_EXCLUDED') {
    if (!checked) {
      return {
        mode: 'ALL_MINUS_EXCLUDED',
        excludedDocs: { ...state.excludedDocs, [doc.documentId]: doc },
      };
    }
    if (!Object.prototype.hasOwnProperty.call(state.excludedDocs, doc.documentId)) {
      return state;
    }
    const nextExcluded = { ...state.excludedDocs };
    delete nextExcluded[doc.documentId];
    return { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: nextExcluded };
  }

  if (checked) {
    return {
      mode: 'EXPLICIT_SUBSET',
      selectedDocs: { ...state.selectedDocs, [doc.documentId]: doc },
    };
  }
  if (!Object.prototype.hasOwnProperty.call(state.selectedDocs, doc.documentId)) {
    return state;
  }
  const nextSelected = { ...state.selectedDocs };
  delete nextSelected[doc.documentId];
  return { mode: 'EXPLICIT_SUBSET', selectedDocs: nextSelected };
}

export function selectArchivePage(
  state: ArchiveSelectionState,
  pageDocs: ArchiveDocMeta[],
  isCurrentlyOversized: boolean
): ArchiveSelectionState {
  if (state.mode === 'EXPLICIT_SUBSET') {
    const nextSelected = { ...state.selectedDocs };
    for (const doc of pageDocs) {
      nextSelected[doc.documentId] = doc;
    }
    return { mode: 'EXPLICIT_SUBSET', selectedDocs: nextSelected };
  }

  if (isCurrentlyOversized) {
    const nextSelected: Record<string, ArchiveDocMeta> = {};
    for (const doc of pageDocs) {
      nextSelected[doc.documentId] = doc;
    }
    return { mode: 'EXPLICIT_SUBSET', selectedDocs: nextSelected };
  }

  const nextExcluded = { ...state.excludedDocs };
  for (const doc of pageDocs) {
    delete nextExcluded[doc.documentId];
  }
  return { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: nextExcluded };
}

export function selectAllArchiveDocuments(): ArchiveSelectionState {
  return { mode: 'ALL_MINUS_EXCLUDED', excludedDocs: {} };
}

export function clearArchiveSelection(): ArchiveSelectionState {
  return { mode: 'EXPLICIT_SUBSET', selectedDocs: {} };
}

export function computeArchiveSelectionStats(
  state: ArchiveSelectionState,
  data: MatterArchiveZipData,
  includeDocuments: boolean
): ArchiveSelectionStats {
  const maxArchiveBytes = data.maxArchiveBytes;
  const maxArchiveDocuments = data.maxArchiveDocuments;

  if (state.mode === 'ALL_MINUS_EXCLUDED') {
    const excludedEntries = Object.values(state.excludedDocs);
    const excludedBytes = excludedEntries.reduce((sum, d) => sum + d.sizeBytes, 0);
    const selectedCount = Math.max(0, data.totalReadyDocumentsCount - excludedEntries.length);
    const selectedBytes = Math.max(0, data.totalReadyDocumentsBytes - excludedBytes);
    const exceedsBytes =
      excludedEntries.length === 0
        ? data.exceedsByteLimit || selectedBytes > maxArchiveBytes
        : selectedBytes > maxArchiveBytes;
    const exceedsCount =
      excludedEntries.length === 0
        ? data.exceedsDocumentCountLimit || selectedCount > maxArchiveDocuments
        : selectedCount > maxArchiveDocuments;
    const isOversized = includeDocuments && (exceedsBytes || exceedsCount);
    const isEmptySubset =
      includeDocuments && data.totalReadyDocumentsCount > 0 && selectedCount === 0;
    const isPartialSubset =
      includeDocuments && selectedCount > 0 && selectedCount < data.totalReadyDocumentsCount;

    return {
      selectedCount,
      selectedBytes,
      maxArchiveBytes,
      maxArchiveDocuments,
      exceedsBytes,
      exceedsCount,
      isOversized,
      isEmptySubset,
      isPartialSubset,
    };
  }

  const selectedEntries = Object.values(state.selectedDocs);
  const selectedCount = selectedEntries.length;
  const selectedBytes = selectedEntries.reduce((sum, d) => sum + d.sizeBytes, 0);
  const exceedsBytes = selectedBytes > maxArchiveBytes;
  const exceedsCount = selectedCount > maxArchiveDocuments;
  const isOversized = includeDocuments && (exceedsBytes || exceedsCount);
  const isEmptySubset =
    includeDocuments && data.totalReadyDocumentsCount > 0 && selectedCount === 0;
  const isPartialSubset =
    includeDocuments && selectedCount > 0 && selectedCount < data.totalReadyDocumentsCount;

  return {
    selectedCount,
    selectedBytes,
    maxArchiveBytes,
    maxArchiveDocuments,
    exceedsBytes,
    exceedsCount,
    isOversized,
    isEmptySubset,
    isPartialSubset,
  };
}

export function buildArchiveExportSelectionPayload(
  state: ArchiveSelectionState,
  data: MatterArchiveZipData | null,
  boundInventoryHash?: string | null
): {
  selectedDocumentIds?: string[];
  excludedDocumentIds?: string[];
  expectedInventoryHash?: string;
  expectedDocumentVersions?: Record<string, string>;
} {
  if (!data) {
    return {};
  }

  const snapshotHash = boundInventoryHash ?? data.inventorySnapshotHash;

  if (state.mode === 'ALL_MINUS_EXCLUDED') {
    const excludedIds = Object.keys(state.excludedDocs).sort();
    return {
      ...(excludedIds.length > 0 ? { excludedDocumentIds: excludedIds } : {}),
      ...(snapshotHash ? { expectedInventoryHash: snapshotHash } : {}),
    };
  }

  const selectedIds = Object.keys(state.selectedDocs).sort();
  const expectedDocumentVersions = Object.fromEntries(
    selectedIds.map((id) => [id, state.selectedDocs[id]!.versionId])
  );
  return {
    selectedDocumentIds: selectedIds,
    ...(selectedIds.length > 0 ? { expectedDocumentVersions } : {}),
    ...(snapshotHash ? { expectedInventoryHash: snapshotHash } : {}),
  };
}

export function hasRestrictedArchiveSelection(
  state: ArchiveSelectionState,
  stats?: ArchiveSelectionStats | null
): boolean {
  return Boolean(
    state.mode === 'EXPLICIT_SUBSET' ||
      Object.keys(state.excludedDocs).length > 0 ||
      stats?.isPartialSubset ||
      stats?.isOversized ||
      stats?.isEmptySubset
  );
}

export function isValidReviewableArchivePreview(
  preview: unknown,
  expectedMatterId: string,
  includeDocuments: boolean
): preview is ReportPreviewDTO & { data: MatterArchiveZipData } {
  if (!preview || typeof preview !== 'object') {
    return false;
  }
  const data = (preview as { data?: unknown }).data;
  if (!data || typeof data !== 'object') {
    return false;
  }
  const candidate = data as Partial<MatterArchiveZipData> & {
    summary?: { matter?: { id?: unknown } } | null;
  };
  if (candidate.kind !== 'MATTER_ARCHIVE_ZIP') {
    return false;
  }
  if (
    typeof candidate.totalReadyDocumentsCount !== 'number' ||
    !Number.isInteger(candidate.totalReadyDocumentsCount) ||
    candidate.totalReadyDocumentsCount < 0
  ) {
    return false;
  }
  if (!Array.isArray(candidate.readyDocuments)) {
    return false;
  }
  if (
    typeof candidate.documentsPage !== 'number' ||
    !Number.isInteger(candidate.documentsPage) ||
    candidate.documentsPage < 1
  ) {
    return false;
  }
  if (
    typeof candidate.documentsTotalPages !== 'number' ||
    !Number.isInteger(candidate.documentsTotalPages) ||
    candidate.documentsTotalPages < 1
  ) {
    return false;
  }
  if (expectedMatterId && candidate.summary?.matter?.id !== expectedMatterId) {
    return false;
  }
  if (
    includeDocuments &&
    (typeof candidate.inventorySnapshotHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(candidate.inventorySnapshotHash))
  ) {
    return false;
  }
  return true;
}

export function evaluateArchiveExportEligibility(input: {
  reportType: ExportReportType;
  isPreviewLoading: boolean;
  guardStatus: ArchivePreviewGuardStatus;
  includeDocuments: boolean;
  hasActiveArchivePreview: boolean;
  boundInventoryHash: string | null;
  selectionState: ArchiveSelectionState;
  selectionStats: ArchiveSelectionStats | null;
}): { allowed: boolean; reason: string; arabicMessage: string | null } {
  if (input.reportType !== 'MATTER_ARCHIVE_ZIP') {
    return { allowed: true, reason: 'ALLOWED', arabicMessage: null };
  }
  if (input.isPreviewLoading) {
    return {
      allowed: false,
      reason: 'PREVIEW_LOADING',
      arabicMessage: 'انتظر انتهاء تحديث المعاينة قبل التصدير.',
    };
  }
  if (input.guardStatus === 'STALE_RECOVERY') {
    return {
      allowed: false,
      reason: 'STALE_RECOVERY_REQUIRED',
      arabicMessage:
        'اتغيّرت مستندات الملف أثناء الاختيار. حدّث المعاينة وراجع اختيارك قبل التصدير.',
    };
  }
  if (input.guardStatus === 'REFRESH_REQUIRED') {
    return {
      allowed: false,
      reason: 'REFRESH_REQUIRED',
      arabicMessage:
        'تعذر تحديث المعاينة السابقة للمستندات المختارة. أعد تحديث المعاينة ومراجعة المستندات قبل التصدير.',
    };
  }
  if (!input.includeDocuments) {
    return { allowed: true, reason: 'ALLOWED', arabicMessage: null };
  }
  if (
    hasRestrictedArchiveSelection(input.selectionState, input.selectionStats) &&
    (!input.hasActiveArchivePreview || !input.boundInventoryHash)
  ) {
    return {
      allowed: false,
      reason: 'MISSING_PREVIEW_FOR_RESTRICTED_SELECTION',
      arabicMessage: 'يرجى تحديث المعاينة ومراجعة المستندات المحددة قبل التصدير.',
    };
  }
  if (input.selectionStats?.isOversized) {
    return {
      allowed: false,
      reason: 'OVERSIZED',
      arabicMessage: 'يتجاوز النطاق المحدد الحد الأقصى لحزمة ZIP.',
    };
  }
  if (input.selectionStats?.isEmptySubset) {
    return {
      allowed: false,
      reason: 'EMPTY_SUBSET',
      arabicMessage: 'لم يتم تحديد أي مستند لتضمينه في الحزمة.',
    };
  }
  return { allowed: true, reason: 'ALLOWED', arabicMessage: null };
}
