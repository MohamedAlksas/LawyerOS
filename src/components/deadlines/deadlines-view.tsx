'use client';

import { RecoveryControl } from '@/components/recovery/control';
import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import {
  SearchableRecordPicker,
  fetchPickerRecordById,
} from '@/components/ui/searchable-record-picker';
import type {
  DeadlineDocumentPickerItemDTO,
  ProductivityMatterPickerItemDTO,
} from '@/modules/pickers/picker-types';

import React, { Suspense, useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  createDeadlineAction,
  getDeadlineAction,
  updateDeadlineDraftAction,
  confirmDeadlineAction,
  changeDeadlineDateAction,
  completeDeadlineAction,
  cancelDeadlineAction,
} from '@/modules/scheduling/deadline-actions';
import {
  EDITABLE_DRAFT_TTL_MS,
  type EditableDeadlineDraft,
  revalidateCreateDraft,
  revalidateReviewDraft,
} from './deadline-draft-revalidation';
import type {
  ActionResult,
  ChangeDeadlineDateInput,
  CompleteDeadlineInput,
  ConfirmDeadlineInput,
  CreateDeadlineInput,
  DeadlineDTO,
  DeadlineListPageDTO,
  DeadlineTab,
  DeadlineTabCountsDTO,
  LinkableDocumentSummary,
  UpdateDeadlineDraftInput,
} from '@/modules/scheduling/deadline-types';
import { DOCUMENT_TYPE_LABELS_AR, type DocumentDTO } from '@/modules/documents/document-types';
import {
  getLinkableDocumentScanBadgeClass,
  shouldShowEverydayScanAlert,
} from '@/components/documents/document-ui-helpers';
import type { SelectableMatterOptionDTO } from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic, getCairoTodayDateString } from '@/lib/cairo-date';
import { GuardedLink as Link, useCanLeavePage, useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { LoadingIndicator, ErrorContainer, EmptyStateContainer } from '@/components/presentation-state';
import { generateClientRequestId, isAuthFailureResponse, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { sanitizeContextualReturnTo } from '@/lib/sanitize-return-to';
import { classifySavedMatterAssociation } from '@/lib/contextual-return-notice';
import { parseReturnMatterTarget, useQuickAddContext } from '@/components/quick-add-context';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import {
  DEADLINE_STATUS_CLASSES,
  DEADLINE_STATUS_LABELS,
  formatCairoInstantArabic,
  isUncertainMutationOutcome,
  renderArabicTimeLabel,
} from '@/components/productivity/productivity-ui-types';

interface DeadlinesViewProps {
  actorId: string;
  initialDeadlines: DeadlineDTO[];
  initialDeadlinesMeta?: Omit<DeadlineListPageDTO, 'items'>;
  initialTab?: DeadlineTab;
  initialReviewDeadline?: DeadlineDTO | null;
  initialTodayDate?: string;
  selectableMatters: SelectableMatterOptionDTO[];
  initialMattersTotal?: number;
  initialRequestedMatter?: ProductivityMatterPickerItemDTO | null;
  initialRequestedMatterResolved?: boolean;
  canReadDocuments?: boolean;
  matterDocuments?: LinkableDocumentSummary[];
  initialDocumentsByMatter?: Record<string, LinkableDocumentSummary[]>;
  initialDocumentsTotalByMatter?: Record<string, number>;
  documentsLoadError?: string;
  initialError?: string;
  initialReviewDeadlineId?: string;
  lockedMatterId?: string;
  lockedMatterProceedings?: Array<{ id: string; label: string; courtId: string; courtName: string }>;
  isReadOnly?: boolean;
  initialCreateOpen?: boolean;
  initialMatterId?: string;
  initialReturnTo?: string;
  onDataChanged?: () => void;
}

type PendingDeadlineDraftOp =
  | { kind: 'createDraft'; payload: CreateDeadlineInput }
  | { kind: 'updateDraft'; payload: UpdateDeadlineDraftInput }
  | { kind: 'confirm'; payload: ConfirmDeadlineInput }
  | {
      kind: 'createAndConfirm';
      createPayload: CreateDeadlineInput;
      confirmIdempotencyKey: string;
    }
  | {
      kind: 'updateAndConfirm';
      updatePayload: UpdateDeadlineDraftInput;
      confirmPayload: Omit<ConfirmDeadlineInput, 'expectedVersion'>;
    };

type PendingChangeDateOp = ChangeDeadlineDateInput;
type PendingCompleteOp = CompleteDeadlineInput;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type ReviewEntry = {
  draft: EditableDeadlineDraft;
  reference: EditableDeadlineDraft | null;
};

// The shell survives browser Back. Never replace another deadline's unsaved work.
function useReviewDrafts(owner: string, scopePath: string) {
  const store = useFormDraft<ReadonlyMap<string, ReviewEntry>>(owner, scopePath);
  const write = (id: string, entry?: ReviewEntry) => {
    const next = new Map(store.read());
    const cutoff = Date.now() - EDITABLE_DRAFT_TTL_MS;
    for (const [key, value] of next) {
      if (value.draft.savedAt <= cutoff) next.delete(key);
    }
    if (entry && entry.draft.savedAt > cutoff) next.set(id, entry);
    else next.delete(id);
    if (next.size) store.keep(next);
    else store.clear();
  };
  return {
    restored: (id: string) => store.restored?.get(id),
    read: (id: string) => store.read()?.get(id),
    keep: (draft: EditableDeadlineDraft, reference: EditableDeadlineDraft | null = null) => {
      if (draft.deadlineId) write(draft.deadlineId, { draft, reference });
    },
    clear: (id?: string | null) => {
      if (id) write(id);
    },
    clearAll: store.clear,
  };
}

function buildReviewConflictMessage(
  reason: 'version_mismatch' | 'missing_base_version' | 'not_editable',
  serverRecord: DeadlineDTO | null
): string {
  if (reason === 'not_editable') {
    const statusLabel = serverRecord ? DEADLINE_STATUS_LABELS[serverRecord.status] : 'غير متاح';
    return `تم تعديل هذا الموعد أو تغيّرت حالته (${statusLabel}) ولم يعد قابلاً للتعديل كمسودة. يمكنك مراجعة تعديلاتك غير المحفوظة في هذه الصفحة ثم تحديث البيانات وإغلاق النافذة.`;
  }
  if (reason === 'missing_base_version') {
    return 'تعذر التحقق من أحدث حالة للمسودة في هذه الصفحة. يرجى تحديث البيانات ومراجعتها قبل الحفظ.';
  }
  return 'البيانات اتعدلت من شاشة تانية. يرجى تحديث البيانات ومراجعة أحدث حالة قبل الحفظ.';
}

function computeFallbackDeadlineCounts(list: DeadlineDTO[]): DeadlineTabCountsDTO {
  return {
    all: list.length,
    draft: list.filter((d) => d.status === 'DRAFT').length,
    confirmed: list.filter((d) => d.status === 'CONFIRMED').length,
    overdue: list.filter((d) => d.isOverdue).length,
    closed: list.filter((d) => d.status === 'COMPLETED' || d.status === 'CANCELLED').length,
  };
}

function parseDeadlinesQueryFromSearch(search: string): { tab: DeadlineTab; page: number } {
  const sp = new URLSearchParams(search);
  const rawTab = sp.get('tab')?.toUpperCase();
  const tab: DeadlineTab =
    rawTab === 'DRAFT' || rawTab === 'CONFIRMED' || rawTab === 'OVERDUE' || rawTab === 'CLOSED'
      ? rawTab
      : 'ALL';
  const rawPage = Number.parseInt(sp.get('page') ?? '1', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  return { tab, page };
}

function DeadlinesCreateParamSync({
  lockedMatterId,
  isReadOnly,
  onCreateParamChange,
}: {
  lockedMatterId?: string;
  isReadOnly: boolean;
  onCreateParamChange: (
    wantsCreate: boolean,
    hasReviewParam: boolean,
    requestedMatterId?: string,
    requestedReturnTo?: string
  ) => void;
}) {
  const searchParams = useSearchParams();
  const wantsCreate = !lockedMatterId && !isReadOnly && searchParams.get('create') === '1';
  const hasReviewParam = Boolean(searchParams.get('review'));
  const rawMatterId = !lockedMatterId ? searchParams.get('matterId')?.trim() || '' : '';
  const requestedMatterId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawMatterId)
    ? rawMatterId
    : undefined;
  const rawReturnTo = !lockedMatterId ? searchParams.get('returnTo') : null;
  const requestedReturnTo = rawReturnTo
    ? sanitizeContextualReturnTo(rawReturnTo, '/deadlines', requestedMatterId)
    : undefined;

  useEffect(() => {
    onCreateParamChange(wantsCreate, hasReviewParam, requestedMatterId, requestedReturnTo);
  }, [wantsCreate, hasReviewParam, requestedMatterId, requestedReturnTo, onCreateParamChange]);

  return null;
}

export function DeadlinesView({
  actorId,
  initialDeadlines,
  initialDeadlinesMeta,
  initialTab = 'ALL',
  initialReviewDeadline,
  initialTodayDate,
  selectableMatters,
  initialMattersTotal,
  initialRequestedMatter,
  initialRequestedMatterResolved,
  canReadDocuments = false,
  matterDocuments,
  initialDocumentsByMatter,
  initialDocumentsTotalByMatter,
  documentsLoadError,
  initialError,
  initialReviewDeadlineId,
  lockedMatterId,
  lockedMatterProceedings,
  isReadOnly = false,
  initialCreateOpen = false,
  initialMatterId,
  initialReturnTo,
  onDataChanged,
}: DeadlinesViewProps) {
  const router = useRouter();
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const { setPendingReturnFocus } = useQuickAddContext();
  const newDeadlineButtonRef = useRef<HTMLButtonElement>(null);
  const scopePath = lockedMatterId ? `/matters/${lockedMatterId}` : '/deadlines';

  const draftModalDraft = useFormDraft<PendingDeadlineDraftOp>(
    `${actorId}:deadline-draft-op:${lockedMatterId ?? 'all'}`,
    scopePath
  );
  const editableCreateDraft = useFormDraft<EditableDeadlineDraft>(
    `${actorId}:deadline-editable-create:${lockedMatterId ?? 'all'}`,
    scopePath
  );
  const editableReviewDraft = useReviewDrafts(
    `${actorId}:deadline-editable-review:${lockedMatterId ?? 'all'}`,
    scopePath
  );
  const changeDateDraft = useFormDraft<PendingChangeDateOp>(
    `${actorId}:deadline-date-op:${lockedMatterId ?? 'all'}`,
    scopePath
  );
  const completeDraft = useFormDraft<PendingCompleteOp>(
    `${actorId}:deadline-complete-op:${lockedMatterId ?? 'all'}`,
    scopePath
  );

  const [deadlines, setDeadlines] = useState<DeadlineDTO[]>(initialDeadlines);
  const [activeTab, setActiveTab] = useState<DeadlineTab>(initialTab);
  const [page, setPage] = useState<number>(initialDeadlinesMeta?.page ?? 1);
  const activeTabRef = useRef<DeadlineTab>(activeTab);
  const pageRef = useRef<number>(page);
  useEffect(() => {
    activeTabRef.current = activeTab;
    pageRef.current = page;
  }, [activeTab, page]);
  const [total, setTotal] = useState<number>(initialDeadlinesMeta?.total ?? initialDeadlines.length);
  const [totalPages, setTotalPages] = useState<number>(initialDeadlinesMeta?.totalPages ?? 1);
  const [counts, setCounts] = useState<DeadlineTabCountsDTO>(
    () => initialDeadlinesMeta?.counts ?? computeFallbackDeadlineCounts(initialDeadlines)
  );
  const prevInitialDeadlinesRef = useRef(initialDeadlines);
  useEffect(() => {
    if (initialDeadlines !== prevInitialDeadlinesRef.current) {
      prevInitialDeadlinesRef.current = initialDeadlines;
      setDeadlines(initialDeadlines);
      setTotal(initialDeadlinesMeta?.total ?? initialDeadlines.length);
      setTotalPages(initialDeadlinesMeta?.totalPages ?? 1);
      setCounts(initialDeadlinesMeta?.counts ?? computeFallbackDeadlineCounts(initialDeadlines));
    }
  }, [initialDeadlines, initialDeadlinesMeta]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const initialReviewRecord = initialReviewDeadlineId
    ? initialDeadlines.find((d) => d.id === initialReviewDeadlineId) ??
      (initialReviewDeadline && initialReviewDeadline.id === initialReviewDeadlineId
        ? initialReviewDeadline
        : null)
    : null;
  const initialReviewTarget =
    initialReviewRecord && initialReviewRecord.status === 'DRAFT' ? initialReviewRecord : null;

  const restoredDraftOp = draftModalDraft.restored;
  const restoredTargetId =
    restoredDraftOp?.kind === 'updateDraft'
      ? restoredDraftOp.payload.deadlineId
      : restoredDraftOp?.kind === 'confirm'
      ? restoredDraftOp.payload.deadlineId
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? restoredDraftOp.updatePayload.deadlineId
      : undefined;
  const initialReviewEntry = initialReviewDeadlineId
    ? editableReviewDraft.restored(initialReviewDeadlineId)
    : undefined;
  const [extraMattersById, setExtraMattersById] = useState<
    Record<string, SelectableMatterOptionDTO & { primaryClientName?: string | null; status?: string }>
  >(() => {
    const seed: Record<string, SelectableMatterOptionDTO & { primaryClientName?: string | null; status?: string }> = {};
    if (initialRequestedMatter) {
      seed[initialRequestedMatter.id] = initialRequestedMatter;
    }
    return seed;
  });
  const [resolvedMissingMatterIds, setResolvedMissingMatterIds] = useState<Record<string, boolean>>(() => {
    if (initialRequestedMatterResolved && !initialRequestedMatter && initialMatterId) {
      return { [initialMatterId]: true };
    }
    return {};
  });

  const knownMatters = useMemo(() => {
    const map = new Map<string, SelectableMatterOptionDTO & { primaryClientName?: string | null; status?: string }>();
    for (const m of selectableMatters) {
      map.set(m.id, m);
    }
    for (const [id, m] of Object.entries(extraMattersById)) {
      if (!map.has(id)) {
        map.set(id, m);
      }
    }
    return Array.from(map.values());
  }, [selectableMatters, extraMattersById]);

  const initialSeededMatters =
    initialRequestedMatter && !selectableMatters.some((m) => m.id === initialRequestedMatter.id)
      ? [...selectableMatters, initialRequestedMatter]
      : selectableMatters;

  const initialRevalidatedReview =
    !restoredDraftOp && !isReadOnly && initialReviewDeadlineId
      ? revalidateReviewDraft(initialReviewEntry?.draft, {
          targetDeadline: initialReviewRecord,
          expectedDeadlineId: initialReviewDeadlineId,
          lockedMatterId,
          lockedMatterProceedings,
          selectableMatters: initialSeededMatters,
          deferUnlistedMatter: true,
          canReadDocuments,
          isReadOnly,
        })
      : ({ status: 'none' } as const);
  const initialReviewConflict =
    initialRevalidatedReview.status === 'conflict' ? initialRevalidatedReview : null;
  const initialMatchedReview =
    initialRevalidatedReview.status === 'matched' ? initialRevalidatedReview : null;
  const initialDraftTarget = restoredTargetId
    ? initialDeadlines.find((d) => d.id === restoredTargetId) ?? null
    : restoredDraftOp
    ? null
    : initialReviewConflict
    ? (initialReviewRecord?.status === 'DRAFT' ? initialReviewRecord : null)
    : initialReviewTarget;
  const initialDraftMissing = Boolean(restoredTargetId && !initialDraftTarget);
  const restoredEditableCreate =
    !restoredDraftOp &&
    !lockedMatterId &&
    !isReadOnly &&
    !initialReviewDeadlineId &&
    initialCreateOpen &&
    !initialReviewTarget
      ? revalidateCreateDraft(editableCreateDraft.restored, {
          tab: initialTab,
          lockedMatterId,
          lockedMatterProceedings,
          selectableMatters: initialSeededMatters,
          deferUnlistedMatter: true,
          canReadDocuments,
          isReadOnly,
        })
      : null;
  const initialEditableDraft =
    initialMatchedReview?.draft ?? initialReviewConflict?.draft ?? restoredEditableCreate;

  // Draft / Confirm Modal State
  const [isDraftModalOpen, setIsDraftModalOpen] = useState(
    initialDraftMissing
      ? false
      : Boolean(
          restoredDraftOp ||
            initialReviewTarget ||
            initialReviewConflict ||
            (!lockedMatterId && !isReadOnly && !initialReviewDeadlineId && Boolean(initialCreateOpen))
        )
  );
  const [editingDeadline, setEditingDeadline] = useState<DeadlineDTO | null>(
    initialDraftMissing ? null : initialDraftTarget
  );
  const [title, setTitle] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.title
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.title
      : restoredDraftOp?.kind === 'updateDraft'
      ? restoredDraftOp.payload.title ?? initialDraftTarget?.title ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? restoredDraftOp.updatePayload.title ?? initialDraftTarget?.title ?? ''
      : initialEditableDraft?.title ?? initialDraftTarget?.title ?? ''
  );
  const initialPreselectedMatterId =
    !lockedMatterId &&
    !isReadOnly &&
    !initialReviewDeadlineId &&
    initialCreateOpen &&
    initialMatterId &&
    initialSeededMatters.some((m) => m.id === initialMatterId)
      ? initialMatterId
      : '';
  const [requestedMatterId, setRequestedMatterId] = useState<string | undefined>(
    !lockedMatterId && !isReadOnly && !initialReviewDeadlineId && initialCreateOpen
      ? initialMatterId
      : undefined
  );
  const [createReturnTo, setCreateReturnTo] = useState<string | undefined>(
    !lockedMatterId && !isReadOnly && !initialReviewDeadlineId && initialCreateOpen
      ? initialReturnTo
      : undefined
  );
  const [matterDraftConflictId, setMatterDraftConflictId] = useState<string | null>(() => {
    if (
      initialPreselectedMatterId &&
      initialEditableDraft &&
      !initialReviewTarget &&
      initialEditableDraft.matterId &&
      initialEditableDraft.matterId !== initialPreselectedMatterId
    ) {
      return initialPreselectedMatterId;
    }
    return null;
  });
  const [matterId, setMatterId] = useState(
    lockedMatterId ??
      (restoredDraftOp?.kind === 'createDraft'
        ? restoredDraftOp.payload.matterId
        : restoredDraftOp?.kind === 'createAndConfirm'
        ? restoredDraftOp.createPayload.matterId
        : initialEditableDraft?.matterId || initialDraftTarget?.matterId || initialPreselectedMatterId) ??
      ''
  );
  const [proceedingId, setProceedingId] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.proceedingId ?? ''
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.proceedingId ?? ''
      : restoredDraftOp?.kind === 'updateDraft'
      ? (restoredDraftOp.payload.proceedingId !== undefined
          ? restoredDraftOp.payload.proceedingId ?? ''
          : initialDraftTarget?.proceedingId ?? '')
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.updatePayload.proceedingId !== undefined
          ? restoredDraftOp.updatePayload.proceedingId ?? ''
          : initialDraftTarget?.proceedingId ?? '')
      : initialEditableDraft?.proceedingId ?? initialDraftTarget?.proceedingId ?? ''
  );
  const [dueDate, setDueDate] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.dueDate ?? ''
      : restoredDraftOp?.kind === 'updateDraft' || restoredDraftOp?.kind === 'confirm'
      ? (restoredDraftOp.payload.dueDate !== undefined
          ? restoredDraftOp.payload.dueDate ?? ''
          : initialDraftTarget?.dueDate ?? '')
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.dueDate ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.confirmPayload.dueDate !== undefined
          ? restoredDraftOp.confirmPayload.dueDate ?? ''
          : initialDraftTarget?.dueDate ?? '')
      : initialEditableDraft?.dueDate ?? initialDraftTarget?.dueDate ?? ''
  );
  const [dueTime, setDueTime] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.dueTime ?? ''
      : restoredDraftOp?.kind === 'updateDraft' || restoredDraftOp?.kind === 'confirm'
      ? (restoredDraftOp.payload.dueTime !== undefined
          ? restoredDraftOp.payload.dueTime ?? ''
          : initialDraftTarget?.dueTime ?? '')
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.dueTime ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.confirmPayload.dueTime !== undefined
          ? restoredDraftOp.confirmPayload.dueTime ?? ''
          : initialDraftTarget?.dueTime ?? '')
      : initialEditableDraft?.dueTime ?? initialDraftTarget?.dueTime ?? ''
  );
  const [source, setSource] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.source ?? ''
      : restoredDraftOp?.kind === 'updateDraft' || restoredDraftOp?.kind === 'confirm'
      ? (restoredDraftOp.payload.source !== undefined
          ? restoredDraftOp.payload.source ?? ''
          : initialDraftTarget?.source ?? '')
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.source ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.confirmPayload.source !== undefined
          ? restoredDraftOp.confirmPayload.source ?? ''
          : initialDraftTarget?.source ?? '')
      : initialEditableDraft?.source ?? initialDraftTarget?.source ?? ''
  );
  const [basisNotes, setBasisNotes] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.basisNotes ?? ''
      : restoredDraftOp?.kind === 'updateDraft' || restoredDraftOp?.kind === 'confirm'
      ? (restoredDraftOp.payload.basisNotes !== undefined
          ? restoredDraftOp.payload.basisNotes ?? ''
          : initialDraftTarget?.basisNotes ?? '')
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.basisNotes ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.confirmPayload.basisNotes !== undefined
          ? restoredDraftOp.confirmPayload.basisNotes ?? ''
          : initialDraftTarget?.basisNotes ?? '')
      : initialEditableDraft?.basisNotes ?? initialDraftTarget?.basisNotes ?? ''
  );
  const [sourceDocumentId, setSourceDocumentId] = useState(
    restoredDraftOp?.kind === 'createDraft'
      ? restoredDraftOp.payload.sourceDocumentId ?? ''
      : restoredDraftOp?.kind === 'updateDraft' || restoredDraftOp?.kind === 'confirm'
      ? (restoredDraftOp.payload.sourceDocumentId !== undefined
          ? restoredDraftOp.payload.sourceDocumentId ?? ''
          : initialDraftTarget?.sourceDocumentId ?? '')
      : restoredDraftOp?.kind === 'createAndConfirm'
      ? restoredDraftOp.createPayload.sourceDocumentId ?? ''
      : restoredDraftOp?.kind === 'updateAndConfirm'
      ? (restoredDraftOp.confirmPayload.sourceDocumentId !== undefined
          ? restoredDraftOp.confirmPayload.sourceDocumentId ?? ''
          : initialDraftTarget?.sourceDocumentId ?? '')
      : initialEditableDraft?.sourceDocumentId ?? initialDraftTarget?.sourceDocumentId ?? ''
  );
  const [fetchedDocsByMatter, setFetchedDocsByMatter] = useState<
    Record<string, Array<LinkableDocumentSummary & { archived?: boolean }>>
  >(() => initialDocumentsByMatter ?? {});
  const [docsTotalByMatter, setDocsTotalByMatter] = useState<Record<string, number>>(
    () => initialDocumentsTotalByMatter ?? {}
  );
  const [knownDocsByMatter, setKnownDocsByMatter] = useState<
    Record<string, Record<string, LinkableDocumentSummary & { archived?: boolean }>>
  >(() => ({}));
  const [docLookupAttempted, setDocLookupAttempted] = useState<Record<string, boolean>>({});
  const [docsLoadErrorByMatter, setDocsLoadErrorByMatter] = useState<Record<string, string>>({});
  const [ssrDocsLoadError, setSsrDocsLoadError] = useState<string | null | undefined>(documentsLoadError);
  const [docsFetchNonce, setDocsFetchNonce] = useState(0);
  const [lawyerReviewed, setLawyerReviewed] = useState(
    restoredDraftOp?.kind === 'confirm' ||
      restoredDraftOp?.kind === 'createAndConfirm' ||
      restoredDraftOp?.kind === 'updateAndConfirm'
  );
  const [isSubmittingDraftModal, setIsSubmittingDraftModal] = useState(false);
  const [isFrozenDraftRetry, setIsFrozenDraftRetry] = useState(
    initialDraftMissing ? false : Boolean(draftModalDraft.restored)
  );
  const [frozenDraftKind, setFrozenDraftKind] = useState<PendingDeadlineDraftOp['kind'] | null>(
    initialDraftMissing ? null : draftModalDraft.restored?.kind ?? null
  );
  const [draftSessionExpired, setDraftSessionExpired] = useState(false);
  const [draftFormError, setDraftFormError] = useState<string | null>(
    !initialDraftMissing && draftModalDraft.restored
      ? 'تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب، وتحقق من المواعيد قبل بدء طلب جديد.'
      : null
  );
  const [draftConflictError, setDraftConflictError] = useState<string | null>(
    initialReviewConflict
      ? buildReviewConflictMessage(
          initialReviewConflict.reason,
          initialReviewRecord
        )
      : null
  );
  const [draftBaseVersion, setDraftBaseVersion] = useState<number | null>(() => {
    if (initialDraftMissing) return null;
    if (restoredDraftOp) {
      if (restoredDraftOp.kind === 'updateDraft' || restoredDraftOp.kind === 'confirm') {
        return restoredDraftOp.payload.expectedVersion;
      }
      if (restoredDraftOp.kind === 'updateAndConfirm') {
        return restoredDraftOp.updatePayload.expectedVersion;
      }
      return null;
    }
    if (initialMatchedReview) return initialMatchedReview.baseVersion;
    if (initialReviewConflict) return initialReviewConflict.baseVersion;
    return initialDraftTarget?.version ?? null;
  });
  const [staleConflictReason, setStaleConflictReason] = useState<
    'version_mismatch' | 'missing_base_version' | 'not_editable' | null
  >(initialReviewConflict?.reason ?? null);
  const [staleConflictServerSnapshot, setStaleConflictServerSnapshot] = useState<DeadlineDTO | null>(
    initialReviewConflict ? initialReviewRecord : null
  );
  const [preservedLocalDraft, setPreservedLocalDraft] = useState<EditableDeadlineDraft | null>(
    initialReviewConflict ? initialReviewConflict.draft : null
  );
  const [reconciliationReferenceDraft, setReconciliationReferenceDraft] =
    useState<EditableDeadlineDraft | null>(
      initialMatchedReview ? initialReviewEntry?.reference ?? null : null
    );
  const conflictPrimaryActionRef = useRef<HTMLButtonElement>(null);
  const [draftFieldErrors, setDraftFieldErrors] = useState<Record<string, string>>({});
  const [draftDateValidityError, setDraftDateValidityError] = useState<string | null>(null);
  const [draftDateErrorTrigger, setDraftDateErrorTrigger] = useState(0);
  const pendingDraftOpRef = useRef<PendingDeadlineDraftOp | undefined>(
    initialDraftMissing ? undefined : draftModalDraft.restored
  );

  // Change Date Modal State
  const initialChangeDateTarget = changeDateDraft.restored?.deadlineId
    ? initialDeadlines.find((d) => d.id === changeDateDraft.restored!.deadlineId) ?? null
    : null;
  const initialChangeDateMissing = Boolean(changeDateDraft.restored && !initialChangeDateTarget);
  const [changeDateTarget, setChangeDateTarget] = useState<DeadlineDTO | null>(initialChangeDateTarget);
  const [newDueDate, setNewDueDate] = useState(
    initialChangeDateMissing ? '' : changeDateDraft.restored?.dueDate ?? ''
  );
  const [newDueTime, setNewDueTime] = useState(
    initialChangeDateMissing ? '' : changeDateDraft.restored?.dueTime ?? ''
  );
  const [dateChangeReason, setDateChangeReason] = useState(
    initialChangeDateMissing ? '' : changeDateDraft.restored?.reason ?? ''
  );
  const [isSubmittingDateChange, setIsSubmittingDateChange] = useState(false);
  const [isFrozenDateRetry, setIsFrozenDateRetry] = useState(
    initialChangeDateMissing ? false : Boolean(changeDateDraft.restored)
  );
  const [dateChangeSessionExpired, setDateChangeSessionExpired] = useState(false);
  const [dateChangeError, setDateChangeError] = useState<string | null>(
    !initialChangeDateMissing && changeDateDraft.restored
      ? 'تعذّر تأكيد تعديل التاريخ. أعد المحاولة بنفس الطلب، وتحقق من المواعيد قبل بدء طلب جديد.'
      : null
  );
  const [dateChangeErrorField, setDateChangeErrorField] = useState<'dueDate' | 'dueTime' | 'reason' | null>(null);
  const [dateChangeConflict, setDateChangeConflict] = useState<string | null>(null);
  const pendingDateOpRef = useRef<PendingChangeDateOp | undefined>(
    initialChangeDateMissing ? undefined : changeDateDraft.restored
  );

  // Complete Modal State
  const initialCompleteTarget = completeDraft.restored?.deadlineId
    ? initialDeadlines.find((d) => d.id === completeDraft.restored!.deadlineId) ?? null
    : null;
  const initialCompleteMissing = Boolean(completeDraft.restored && !initialCompleteTarget);
  const [completeTarget, setCompleteTarget] = useState<DeadlineDTO | null>(initialCompleteTarget);
  const [completionDate, setCompletionDate] = useState(
    () => (initialCompleteMissing ? undefined : completeDraft.restored?.completionDate) ?? initialTodayDate ?? getCairoTodayDateString()
  );
  const [completionNotes, setCompletionNotes] = useState(
    initialCompleteMissing ? '' : completeDraft.restored?.completionDescription ?? ''
  );
  const [isSubmittingComplete, setIsSubmittingComplete] = useState(false);
  const [isFrozenCompleteRetry, setIsFrozenCompleteRetry] = useState(
    initialCompleteMissing ? false : Boolean(completeDraft.restored)
  );
  const [completeSessionExpired, setCompleteSessionExpired] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(
    !initialCompleteMissing && completeDraft.restored
      ? 'تعذّر تأكيد تسجيل الإتمام. أعد المحاولة بنفس الطلب، وتحقق من المواعيد قبل بدء طلب جديد.'
      : null
  );
  const [completeErrorField, setCompleteErrorField] = useState<'completionDate' | 'completionNotes' | null>(null);
  const [completeConflict, setCompleteConflict] = useState<string | null>(null);
  const pendingCompleteOpRef = useRef<PendingCompleteOp | undefined>(
    initialCompleteMissing ? undefined : completeDraft.restored
  );

  // Cancel Modal State
  type FrozenCancelDeadlineRequest = {
    deadlineId: string;
    expectedVersion: number;
    reason: string;
    idempotencyKey: string;
  };
  const [cancelTarget, setCancelTarget] = useState<DeadlineDTO | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelConflict, setCancelConflict] = useState<string | null>(null);
  const [isSubmittingCancel, setIsSubmittingCancel] = useState(false);
  const [frozenCancelRequest, setFrozenCancelRequest] = useState<FrozenCancelDeadlineRequest | null>(null);
  const [cancelSessionExpired, setCancelSessionExpired] = useState(false);
  const draftModalSubmittingRef = useRef(false);
  const dateChangeSubmittingRef = useRef(false);
  const completeSubmittingRef = useRef(false);
  const cancelSubmittingRef = useRef(false);

  // Refs for accessibility
  const titleInputRef = useRef<HTMLInputElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const basisInputRef = useRef<HTMLTextAreaElement>(null);
  const reviewCheckboxRef = useRef<HTMLInputElement>(null);

  const changeDateInputRef = useRef<HTMLInputElement>(null);
  const changeReasonInputRef = useRef<HTMLTextAreaElement>(null);

  const completionDateInputRef = useRef<HTMLInputElement>(null);
  const completionNotesInputRef = useRef<HTMLTextAreaElement>(null);

  const cancelReasonInputRef = useRef<HTMLTextAreaElement>(null);

  const anyBusy =
    isSubmittingDraftModal ||
    isSubmittingDateChange ||
    isSubmittingComplete ||
    isSubmittingCancel;

  const requestedMatterIsAvailable = Boolean(
    requestedMatterId && knownMatters.some((m) => m.id === requestedMatterId)
  );
  const isResolvingRequestedMatter = Boolean(
    !lockedMatterId &&
      !editingDeadline &&
      requestedMatterId &&
      !requestedMatterIsAvailable &&
      !resolvedMissingMatterIds[requestedMatterId]
  );
  const contextualBaselineMatterId =
    lockedMatterId ??
    (!editingDeadline &&
    requestedMatterId &&
    requestedMatterIsAvailable
      ? requestedMatterId
      : '');
  const safeCreateReturnHref =
    !editingDeadline && !lockedMatterId
      ? (sanitizeContextualReturnTo(createReturnTo, '/deadlines', requestedMatterId) ?? null)
      : null;

  const isDraftModalDirty = editingDeadline
    ? title !== editingDeadline.title ||
      proceedingId !== (editingDeadline.proceedingId ?? '') ||
      dueDate !== (editingDeadline.dueDate ?? '') ||
      dueTime !== (editingDeadline.dueTime ?? '') ||
      source !== (editingDeadline.source ?? '') ||
      basisNotes !== (editingDeadline.basisNotes ?? '') ||
      sourceDocumentId !== (editingDeadline.sourceDocumentId ?? '') ||
      lawyerReviewed
    : Boolean(
        title ||
          matterId !== contextualBaselineMatterId ||
          proceedingId ||
          dueDate ||
          dueTime ||
          source ||
          basisNotes ||
          sourceDocumentId ||
          lawyerReviewed
      );

  const anyDirty =
    isFrozenDraftRetry ||
    isFrozenDateRetry ||
    isFrozenCompleteRetry ||
    Boolean(frozenCancelRequest) ||
    (isDraftModalOpen && isDraftModalDirty) ||
    (Boolean(changeDateTarget) &&
      (newDueDate !== (changeDateTarget?.dueDate ?? '') ||
        newDueTime !== (changeDateTarget?.dueTime ?? '') ||
        Boolean(dateChangeReason))) ||
    (Boolean(completeTarget) && Boolean(completionNotes)) ||
    (Boolean(cancelTarget) && Boolean(cancelReason));

  useLeaveGuard(anyDirty, anyBusy);

  const syncDeadlinesUrl = useCallback(
    (
      nextTab: DeadlineTab,
      nextPage: number,
      mode: 'push' | 'replace',
      opts?: { keepReview?: boolean; keepCreate?: boolean }
    ) => {
      if (lockedMatterId || typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      if (nextTab === 'ALL') {
        url.searchParams.delete('tab');
      } else {
        url.searchParams.set('tab', nextTab);
      }
      if (nextPage <= 1) {
        url.searchParams.delete('page');
      } else {
        url.searchParams.set('page', String(nextPage));
      }
      if (!opts?.keepReview) {
        url.searchParams.delete('review');
      }
      if (!opts?.keepCreate) {
        url.searchParams.delete('create');
      }
      const nextRelativeUrl = `${pathname || url.pathname}${url.search}${url.hash}`;
      const currentRelativeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextRelativeUrl === currentRelativeUrl) return;
      if (mode === 'push') {
        window.history.pushState(null, '', nextRelativeUrl);
      } else {
        router.replace(nextRelativeUrl, { scroll: false });
      }
    },
    [lockedMatterId, pathname, router]
  );

  const pendingCreateUrlClearRef = useRef(false);

  const clearCreateQueryParam = useCallback(() => {
    if (
      !lockedMatterId &&
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('create') === '1'
    ) {
      pendingCreateUrlClearRef.current = true;
    }
    syncDeadlinesUrl(activeTabRef.current, pageRef.current, 'replace', {
      keepReview: false,
      keepCreate: false,
    });
  }, [lockedMatterId, syncDeadlinesUrl]);

  const closeDraftModal = useCallback(() => {
    if (isSubmittingDraftModal) return;
    if (!editingDeadline && !lockedMatterId && safeCreateReturnHref) {
      if (isFrozenDraftRetry) return;
      if (isDraftModalDirty && !canLeavePage()) return;
      editableCreateDraft.clear();
      setIsDraftModalOpen(false);
      setCreateReturnTo(undefined);
      setRequestedMatterId(undefined);
      setMatterDraftConflictId(null);
      setTitle('');
      setMatterId('');
      setProceedingId('');
      setDueDate('');
      setDueTime('');
      setSource('');
      setBasisNotes('');
      setSourceDocumentId('');
      setLawyerReviewed(false);
      setDraftFormError(null);
      setDraftConflictError(null);
      setDraftFieldErrors({});
      setDraftDateValidityError(null);
      const target = parseReturnMatterTarget(safeCreateReturnHref);
      if (target) {
        setPendingReturnFocus({
          matterId: target.matterId,
          tab: target.tab,
          outcome: 'cancelled',
          entityKind: 'deadline',
          timestampMs: Date.now(),
        });
      }
      router.replace(safeCreateReturnHref, { scroll: false });
      return;
    }
    if (editingDeadline || staleConflictReason) {
      editableReviewDraft.clear(editingDeadline?.id ?? preservedLocalDraft?.deadlineId);
    } else {
      editableCreateDraft.clear();
    }
    setIsDraftModalOpen(false);
    if (!pendingDraftOpRef.current) {
      setEditingDeadline(null);
      setDraftBaseVersion(null);
      setStaleConflictReason(null);
      setStaleConflictServerSnapshot(null);
      setPreservedLocalDraft(null);
      setReconciliationReferenceDraft(null);
      setTitle('');
      setMatterId(lockedMatterId ?? '');
      setProceedingId('');
      setDueDate('');
      setDueTime('');
      setSource('');
      setBasisNotes('');
      setSourceDocumentId('');
      setLawyerReviewed(false);
      setDraftFormError(null);
    }
    setDraftConflictError(null);
    setDraftFieldErrors({});
    setDraftDateValidityError(null);
    clearCreateQueryParam();
  }, [
    isSubmittingDraftModal,
    editingDeadline,
    lockedMatterId,
    safeCreateReturnHref,
    isFrozenDraftRetry,
    isDraftModalDirty,
    canLeavePage,
    router,
    setPendingReturnFocus,
    staleConflictReason,
    preservedLocalDraft,
    editableCreateDraft,
    editableReviewDraft,
    clearCreateQueryParam,
    setIsDraftModalOpen,
    setCreateReturnTo,
    setRequestedMatterId,
    setMatterDraftConflictId,
    setEditingDeadline,
    setTitle,
    setMatterId,
    setProceedingId,
    setDueDate,
    setDueTime,
    setSource,
    setBasisNotes,
    setSourceDocumentId,
    setLawyerReviewed,
    setDraftFormError,
  ]);

  const closeChangeDateModal = useCallback(() => {
    if (isSubmittingDateChange) return;
    setChangeDateTarget(null);
    setDateChangeError(null);
    setDateChangeConflict(null);
  }, [isSubmittingDateChange]);

  const closeCompleteModal = useCallback(() => {
    if (isSubmittingComplete) return;
    setCompleteTarget(null);
    setCompleteError(null);
    setCompleteConflict(null);
  }, [isSubmittingComplete]);

  const closeCancelModal = useCallback(() => {
    if (isSubmittingCancel) return;
    setCancelTarget(null);
    if (!frozenCancelRequest) {
      setCancelReason('');
    }
    setCancelError(null);
    setCancelConflict(null);
  }, [isSubmittingCancel, frozenCancelRequest]);

  const upsertDeadline = (updated: DeadlineDTO) => {
    setDeadlines((prev) => {
      const exists = prev.some((d) => d.id === updated.id);
      return exists ? prev.map((d) => (d.id === updated.id ? updated : d)) : [updated, ...prev];
    });
  };

  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, []);

  const refreshDeadlines = useCallback(
    async (opts?: { tab?: DeadlineTab; page?: number; clampPage?: boolean; syncUrl?: boolean }) => {
      const targetTab = opts?.tab ?? activeTabRef.current;
      const targetPage = opts?.page ?? pageRef.current;
      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      const seq = ++refreshSeqRef.current;

      setIsLoading(true);
      setLoadError(null);
      try {
        const sp = new URLSearchParams({
          withMeta: 'true',
          tab: targetTab,
          page: String(targetPage),
          limit: '50',
        });
        if (lockedMatterId) {
          sp.set('matterId', lockedMatterId);
        }
        const res = await fetch(`/api/deadlines?${sp.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => null)) as ActionResult<DeadlineListPageDTO> | null;
        if (
          isAuthFailureResponse(res, body && !body.success ? body.code : undefined) &&
          typeof window !== 'undefined'
        ) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (seq !== refreshSeqRef.current) return;
        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(
            body && !body.success ? body.error : 'تعذر تحميل قائمة المواعيد القانونية.'
          );
        }

        let pageData = body.data;
        if (
          opts?.clampPage !== false &&
          pageData.totalPages > 0 &&
          targetPage > pageData.totalPages
        ) {
          const clampedPage = Math.max(1, pageData.totalPages);
          const clampedSp = new URLSearchParams({
            withMeta: 'true',
            tab: targetTab,
            page: String(clampedPage),
            limit: '50',
          });
          if (lockedMatterId) {
            clampedSp.set('matterId', lockedMatterId);
          }
          const clampedRes = await fetch(`/api/deadlines?${clampedSp.toString()}`, {
            cache: 'no-store',
            signal: controller.signal,
          });
          const clampedBody = (await clampedRes
            .json()
            .catch(() => null)) as ActionResult<DeadlineListPageDTO> | null;
          if (seq !== refreshSeqRef.current) return;
          if (clampedRes.ok && clampedBody?.success) {
            pageData = clampedBody.data;
          }
        }

        activeTabRef.current = targetTab;
        pageRef.current = pageData.page;
        setDeadlines(pageData.items);
        setCounts(pageData.counts);
        setTotal(pageData.total);
        setPage(pageData.page);
        setTotalPages(pageData.totalPages);
        setActiveTab(targetTab);
        if (opts?.syncUrl !== false && pageData.page !== targetPage) {
          syncDeadlinesUrl(targetTab, pageData.page, 'replace');
        }
        setFetchedDocsByMatter({});
        setDocsLoadErrorByMatter({});
        setDocsFetchNonce((n) => n + 1);
        setDraftConflictError(null);
        setDateChangeConflict(null);
        setCompleteConflict(null);
        setCancelConflict(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== refreshSeqRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل قائمة المواعيد القانونية.'));
      } finally {
        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
        }
        if (seq === refreshSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [
      lockedMatterId,
      syncDeadlinesUrl,
      setFetchedDocsByMatter,
      setDocsLoadErrorByMatter,
      setDocsFetchNonce,
    ]
  );

  useEffect(() => {
    if (lockedMatterId || typeof window === 'undefined') return;
    const handlePopState = () => {
      const next = parseDeadlinesQueryFromSearch(window.location.search);
      activeTabRef.current = next.tab;
      pageRef.current = next.page;
      setActiveTab(next.tab);
      setPage(next.page);
      void refreshDeadlines({ tab: next.tab, page: next.page, syncUrl: false });
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [lockedMatterId, refreshDeadlines]);

  const handleTabChange = (nextTab: DeadlineTab) => {
    activeTabRef.current = nextTab;
    pageRef.current = 1;
    setActiveTab(nextTab);
    setPage(1);
    syncDeadlinesUrl(nextTab, 1, 'push');
    void refreshDeadlines({ tab: nextTab, page: 1 });
  };

  const handlePageChange = (nextPage: number) => {
    const bounded = Math.max(1, Math.min(totalPages, nextPage));
    pageRef.current = bounded;
    setPage(bounded);
    syncDeadlinesUrl(activeTabRef.current, bounded, 'push');
    void refreshDeadlines({ tab: activeTabRef.current, page: bounded });
  };

  useEffect(() => {
    if (isReadOnly) {
      editableCreateDraft.clear();
      editableReviewDraft.clearAll();
    }
    if (initialDraftMissing) draftModalDraft.clear();
    if (initialChangeDateMissing) changeDateDraft.clear();
    if (initialCompleteMissing) completeDraft.clear();
    if (!restoredDraftOp && initialCreateOpen && !initialReviewTarget && editableCreateDraft.restored && !restoredEditableCreate) {
      editableCreateDraft.clear();
    }
    if (
      !restoredDraftOp &&
      initialReviewDeadlineId &&
      initialRevalidatedReview.status === 'none' &&
      initialReviewEntry
    ) {
      editableReviewDraft.clear(initialReviewDeadlineId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (isReadOnly || !isDraftModalOpen || pendingDraftOpRef.current || !editableCreateDraft.isCurrent()) {
      return;
    }
    if (staleConflictReason && preservedLocalDraft) {
      editableReviewDraft.keep(preservedLocalDraft);
      return;
    }
    if (!editingDeadline) {
      if (isDraftModalDirty) {
        editableCreateDraft.keep({
          deadlineId: null,
          baseVersion: null,
          tab: activeTab,
          title,
          matterId,
          proceedingId,
          dueDate,
          dueTime,
          source,
          basisNotes,
          sourceDocumentId,
          savedAt: Date.now(),
        });
      } else {
        editableCreateDraft.clear();
      }
      return;
    }
    if (isDraftModalDirty || reconciliationReferenceDraft) {
      editableReviewDraft.keep({
        deadlineId: editingDeadline.id,
        baseVersion: draftBaseVersion,
        tab: activeTab,
        title,
        matterId: editingDeadline.matterId,
        proceedingId,
        dueDate,
        dueTime,
        source,
        basisNotes,
        sourceDocumentId,
        savedAt: Date.now(),
      }, reconciliationReferenceDraft);
    } else {
      editableReviewDraft.clear(editingDeadline.id);
    }
  }, [
    isReadOnly,
    isDraftModalOpen,
    editingDeadline,
    draftBaseVersion,
    staleConflictReason,
    preservedLocalDraft,
    reconciliationReferenceDraft,
    isDraftModalDirty,
    activeTab,
    title,
    matterId,
    proceedingId,
    dueDate,
    dueTime,
    source,
    basisNotes,
    sourceDocumentId,
  ]);

  useEffect(() => {
    const activeMatterId = lockedMatterId || matterId;
    if (!canReadDocuments || !isDraftModalOpen || !activeMatterId) return;
    if (lockedMatterId && matterDocuments !== undefined) return;
    if (activeMatterId in fetchedDocsByMatter) return;
    if (activeMatterId in docsLoadErrorByMatter) return;

    const controller = new AbortController();
    fetch(`/api/documents?matterId=${encodeURIComponent(activeMatterId)}&limit=50`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as
          | { success: true; data: { documents: DocumentDTO[]; total?: number } }
          | { success: false; code?: string; error?: string }
          | null;
        const isAuthFailure = isAuthFailureResponse(res, body && !body.success ? body.code : undefined);
        if (isAuthFailure && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (controller.signal.aborted) return;
        if (!res.ok || !body || !body.success || !Array.isArray(body.data?.documents)) {
          const message =
            isAuthFailure
              ? 'انتهت الجلسة. يرجى إعادة تسجيل الدخول ثم إعادة تحميل مستندات القضية.'
              : (body && !body.success && body.error) || 'تعذر تحميل مستندات القضية المرتبطة.';
          setDocsLoadErrorByMatter((prev) => ({ ...prev, [activeMatterId]: message }));
          return;
        }
        const docs: Array<LinkableDocumentSummary & { archived?: boolean }> = body.data.documents
          .filter((d) => !d.archivedAt && d.currentVersionId && d.currentVersion?.isReady)
          .map((d) => ({
            id: d.id,
            title: d.title,
            documentType: d.documentType,
            currentVersionId: d.currentVersionId,
            scanStatus: d.currentVersion!.scanStatus,
            scanStatusLabel: d.currentVersion!.scanStatusLabel,
            proceedingId: d.proceedingId,
            hearingId: d.hearingId,
            archived: false,
          }));
        setDocsLoadErrorByMatter((prev) => {
          if (!(activeMatterId in prev)) return prev;
          const next = { ...prev };
          delete next[activeMatterId];
          return next;
        });
        setFetchedDocsByMatter((prev) => ({ ...prev, [activeMatterId]: docs }));
        setDocsTotalByMatter((prev) => ({
          ...prev,
          [activeMatterId]: typeof body.data.total === 'number' ? body.data.total : docs.length,
        }));
        setSsrDocsLoadError(null);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setDocsLoadErrorByMatter((prev) => ({
          ...prev,
          [activeMatterId]: 'تعذر تحميل مستندات القضية بسبب انقطاع الاتصال.',
        }));
      });

    return () => {
      controller.abort();
    };
  }, [
    canReadDocuments,
    isDraftModalOpen,
    lockedMatterId,
    matterId,
    matterDocuments,
    fetchedDocsByMatter,
    docsLoadErrorByMatter,
    docsFetchNonce,
  ]);

  // Direct resolve for requested matterId when outside the initial SSR page.
  useEffect(() => {
    if (
      lockedMatterId ||
      editingDeadline ||
      !requestedMatterId ||
      requestedMatterIsAvailable ||
      (isDraftModalOpen && matterId === requestedMatterId) ||
      resolvedMissingMatterIds[requestedMatterId]
    ) {
      return;
    }
    const controller = new AbortController();
    void fetchPickerRecordById<ProductivityMatterPickerItemDTO>(
      '/api/pickers/matters?context=productivity',
      requestedMatterId,
      controller.signal
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.authExpired) setDraftSessionExpired(true);
        setResolvedMissingMatterIds((prev) => ({ ...prev, [requestedMatterId]: true }));
        return;
      }
      if (!result.item) {
        setResolvedMissingMatterIds((prev) => ({ ...prev, [requestedMatterId]: true }));
        return;
      }
      const resolved = result.item;
      setExtraMattersById((prev) => ({ ...prev, [resolved.id]: resolved }));
      const pending = pendingDraftOpRef.current;
      const pendingMatterId =
        pending?.kind === 'createDraft'
          ? pending.payload.matterId
          : pending?.kind === 'createAndConfirm'
            ? pending.createPayload.matterId
            : null;
      if (pendingMatterId && pendingMatterId !== resolved.id) {
        setMatterDraftConflictId(resolved.id);
      } else {
        const restored = editableCreateDraft.read();
        if (restored?.matterId && restored.matterId !== resolved.id) {
          setMatterDraftConflictId(resolved.id);
        } else if (!pendingMatterId) {
          setMatterDraftConflictId(null);
          setMatterId((prev) => (prev ? prev : resolved.id));
        }
      }
    });
    return () => controller.abort();
  }, [
    lockedMatterId,
    editingDeadline,
    requestedMatterId,
    requestedMatterIsAvailable,
    isDraftModalOpen,
    matterId,
    resolvedMissingMatterIds,
    editableCreateDraft,
  ]);

  // Resolve the current form selection, including reviews opened from the table.
  // Never re-read a draft that may already have been rewritten by autosave.
  const [matterLookupFailure, setMatterLookupFailure] = useState<string | null>(null);
  const [docLookupFailure, setDocLookupFailure] = useState<string | null>(null);
  const pendingDraftResolveId =
    isDraftModalOpen && !lockedMatterId && matterId && !knownMatters.some((m) => m.id === matterId)
      ? matterId : null;
  useEffect(() => {
    if (!pendingDraftResolveId || matterLookupFailure === pendingDraftResolveId) return;
    const controller = new AbortController();
    void fetchPickerRecordById<ProductivityMatterPickerItemDTO>(
      '/api/pickers/matters?context=productivity',
      pendingDraftResolveId,
      controller.signal
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok || result.item?.id !== pendingDraftResolveId) {
        if (!result.ok && result.authExpired) setDraftSessionExpired(true);
        setMatterLookupFailure(pendingDraftResolveId);
        return;
      }
      const resolved = result.item;
      setExtraMattersById((prev) => ({ ...prev, [resolved.id]: resolved }));
    });
    return () => controller.abort();
  }, [pendingDraftResolveId, matterLookupFailure]);

  // Direct resolve for selected sourceDocumentId when it lies beyond page 1.
  const activeDocsMatterId = lockedMatterId || matterId;
  const directDocResolveKey = (() => {
    if (!canReadDocuments || !isDraftModalOpen || !activeDocsMatterId || !sourceDocumentId) return null;
    const baseDocs =
      lockedMatterId && matterDocuments !== undefined
        ? matterDocuments
        : (fetchedDocsByMatter[activeDocsMatterId] ?? []);
    const extras = knownDocsByMatter[activeDocsMatterId] ?? {};
    if (baseDocs.some((d) => d.id === sourceDocumentId) || sourceDocumentId in extras) return null;
    return `${activeDocsMatterId}:${sourceDocumentId}`;
  })();
  useEffect(() => {
    if (!directDocResolveKey || directDocResolveKey === docLookupFailure) return;
    const controller = new AbortController();
    void fetchPickerRecordById<DeadlineDocumentPickerItemDTO>(
      `/api/pickers/documents?matterId=${encodeURIComponent(activeDocsMatterId)}`,
      sourceDocumentId,
      controller.signal
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok || result.item?.id !== sourceDocumentId) {
        if (!result.ok && result.authExpired) setDraftSessionExpired(true);
        setDocLookupFailure(directDocResolveKey);
        return;
      }
      const doc = result.item;
      setDocLookupAttempted((prev) => ({ ...prev, [directDocResolveKey]: true }));
      setKnownDocsByMatter((prev) => ({
        ...prev,
        [activeDocsMatterId]: {
          ...(prev[activeDocsMatterId] ?? {}),
          [doc.id]: doc,
        },
      }));
    });
    return () => controller.abort();
  }, [activeDocsMatterId, sourceDocumentId, directDocResolveKey, docLookupFailure]);

  const FROZEN_OTHER_OP_NOTICE =
    'يوجد طلب معلق لموعد آخر لم يتأكد حفظه بعد. استكمل إعادة المحاولة أو اختر «بدء طلب جديد» أولاً.';

  const clearAllFrozenDeadlineOps = () => {
    pendingDraftOpRef.current = undefined;
    draftModalDraft.clear();
    setIsFrozenDraftRetry(false);
    setFrozenDraftKind(null);
    setDraftSessionExpired(false);
    setDraftFormError(null);
    setDraftConflictError(null);
    setDraftFieldErrors({});

    pendingDateOpRef.current = undefined;
    changeDateDraft.clear();
    setIsFrozenDateRetry(false);
    setDateChangeSessionExpired(false);
    setDateChangeError(null);
    setDateChangeConflict(null);
    setDateChangeErrorField(null);
    setChangeDateTarget(null);

    pendingCompleteOpRef.current = undefined;
    completeDraft.clear();
    setIsFrozenCompleteRetry(false);
    setCompleteSessionExpired(false);
    setCompleteError(null);
    setCompleteConflict(null);
    setCompleteErrorField(null);
    setCompleteTarget(null);

    setFrozenCancelRequest(null);
    setCancelSessionExpired(false);
    setCancelError(null);
    setCancelConflict(null);
    setCancelTarget(null);

    setActionError(null);
  };

  const hasBlockingFrozenOp = (
    target: { kind: 'new' } | { kind: 'draft' | 'date' | 'complete' | 'cancel'; deadlineId: string }
  ): boolean => {
    const draftOp = pendingDraftOpRef.current;
    if (draftOp) {
      const draftTargetId =
        draftOp.kind === 'updateDraft' || draftOp.kind === 'confirm'
          ? draftOp.payload.deadlineId
          : draftOp.kind === 'updateAndConfirm'
          ? draftOp.updatePayload.deadlineId
          : null;
      const matchesDraft =
        target.kind === 'new'
          ? draftTargetId === null
          : target.kind === 'draft' && draftTargetId === target.deadlineId;
      if (!matchesDraft) return true;
    }
    if (pendingDateOpRef.current && !(target.kind === 'date' && pendingDateOpRef.current.deadlineId === target.deadlineId)) {
      return true;
    }
    if (pendingCompleteOpRef.current && !(target.kind === 'complete' && pendingCompleteOpRef.current.deadlineId === target.deadlineId)) {
      return true;
    }
    if (frozenCancelRequest && !(target.kind === 'cancel' && frozenCancelRequest.deadlineId === target.deadlineId)) {
      return true;
    }
    return false;
  };

  const openNewDeadlineModal = (options?: { restoreEditable?: boolean }) => {
    if (hasBlockingFrozenOp({ kind: 'new' })) {
      setStatusNotice(null);
      setActionError(FROZEN_OTHER_OP_NOTICE);
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    setDocsLoadErrorByMatter({});
    const pending = pendingDraftOpRef.current;
    if (pending && (pending.kind === 'createDraft' || pending.kind === 'createAndConfirm')) {
      const src = pending.kind === 'createDraft' ? pending.payload : pending.createPayload;
      setEditingDeadline(null);
      setTitle(src.title);
      setMatterId(lockedMatterId ?? src.matterId ?? '');
      setProceedingId(src.proceedingId ?? '');
      setDueDate(src.dueDate ?? '');
      setDueTime(src.dueTime ?? '');
      setSource(src.source ?? '');
      setBasisNotes(src.basisNotes ?? '');
      setSourceDocumentId(src.sourceDocumentId ?? '');
      setLawyerReviewed(pending.kind === 'createAndConfirm');
      setIsFrozenDraftRetry(true);
      setFrozenDraftKind(pending.kind);
      setDraftConflictError(null);
      setDraftFieldErrors({});
      setDraftDateValidityError(null);
      setDraftFormError((prev) => prev ?? 'يوجد طلب معلق لم يتأكد حفظه بعد. أعد المحاولة بنفس الطلب أو اختر «بدء طلب جديد».');
      setIsDraftModalOpen(true);
      return;
    }
    setEditingDeadline(null);
    setDraftBaseVersion(null);
    setStaleConflictReason(null);
    setStaleConflictServerSnapshot(null);
    setPreservedLocalDraft(null);
    setReconciliationReferenceDraft(null);
    pendingDraftOpRef.current = undefined;
    draftModalDraft.clear();
    setIsFrozenDraftRetry(false);
    setFrozenDraftKind(null);
    setDraftSessionExpired(false);
    setDraftFormError(null);
    setDraftConflictError(null);
    setDraftFieldErrors({});
    setDraftDateValidityError(null);

    if (options?.restoreEditable) {
      const restored = revalidateCreateDraft(editableCreateDraft.read(), {
        tab: activeTabRef.current,
        lockedMatterId,
        lockedMatterProceedings,
        selectableMatters: knownMatters,
        deferUnlistedMatter: true,
        canReadDocuments,
        isReadOnly,
      });
      if (restored) {
        setTitle(restored.title);
        setMatterId(restored.matterId);
        setProceedingId(restored.proceedingId);
        setDueDate(restored.dueDate);
        setDueTime(restored.dueTime);
        setSource(restored.source);
        setBasisNotes(restored.basisNotes);
        setSourceDocumentId(restored.sourceDocumentId);
        setLawyerReviewed(false);
        setIsDraftModalOpen(true);
        return;
      }
    }

    editableCreateDraft.clear();
    setTitle('');
    setMatterId(lockedMatterId ?? '');
    setProceedingId('');
    setDueDate('');
    setDueTime('');
    setSource('');
    setBasisNotes('');
    setSourceDocumentId('');
    setLawyerReviewed(false);
    setIsDraftModalOpen(true);
  };

  const prevWantsCreateRef = useRef<boolean>(
    Boolean(!lockedMatterId && !isReadOnly && !initialReviewTarget && initialCreateOpen)
  );
  const openNewDeadlineModalRef = useRef(openNewDeadlineModal);
  useEffect(() => {
    openNewDeadlineModalRef.current = openNewDeadlineModal;
  });

  const handleCreateParamChange = useCallback(
    (
      wantsCreate: boolean,
      hasReviewParam: boolean,
      nextRequestedMatterId?: string,
      nextRequestedReturnTo?: string
    ) => {
      const prevWantsCreate = prevWantsCreateRef.current;
      prevWantsCreateRef.current = wantsCreate;
      if (wantsCreate) {
        pendingCreateUrlClearRef.current = false;
        setCreateReturnTo(nextRequestedReturnTo);
        if (nextRequestedMatterId) {
          setRequestedMatterId(nextRequestedMatterId);
        }
        if (!prevWantsCreate && !hasReviewParam && !editingDeadline && !isDraftModalOpen) {
          openNewDeadlineModalRef.current({ restoreEditable: true });
        }
        if (nextRequestedMatterId && knownMatters.some((m) => m.id === nextRequestedMatterId) && !editingDeadline) {
          const pending = pendingDraftOpRef.current;
          const pendingMatterId =
            pending?.kind === 'createDraft'
              ? pending.payload.matterId
              : pending?.kind === 'createAndConfirm'
                ? pending.createPayload.matterId
                : null;
          if (pendingMatterId && pendingMatterId !== nextRequestedMatterId) {
            setMatterDraftConflictId(nextRequestedMatterId);
          } else {
            const restored = editableCreateDraft.read();
            if (restored?.matterId && restored.matterId !== nextRequestedMatterId) {
              setMatterDraftConflictId(nextRequestedMatterId);
            } else if (!pendingMatterId) {
              setMatterDraftConflictId(null);
              setMatterId((prev) => (prev ? prev : nextRequestedMatterId));
            }
          }
        }
        return;
      }
      if (!wantsCreate && prevWantsCreate) {
        if (pendingCreateUrlClearRef.current) {
          pendingCreateUrlClearRef.current = false;
          return;
        }
        if (
          isDraftModalOpen &&
          !editingDeadline &&
          !isSubmittingDraftModal &&
          !isFrozenDraftRetry
        ) {
          setIsDraftModalOpen(false);
          setDraftConflictError(null);
          setDraftFieldErrors({});
          setDraftDateValidityError(null);
        }
      }
    },
    [
      editingDeadline,
      editableCreateDraft,
      isDraftModalOpen,
      isSubmittingDraftModal,
      isFrozenDraftRetry,
      knownMatters,
      setCreateReturnTo,
      setIsDraftModalOpen,
      setMatterDraftConflictId,
      setMatterId,
      setRequestedMatterId,
    ]
  );

  const openExistingDraftModal = (deadline: DeadlineDTO) => {
    if (hasBlockingFrozenOp({ kind: 'draft', deadlineId: deadline.id })) {
      setStatusNotice(null);
      setActionError(FROZEN_OTHER_OP_NOTICE);
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    setDocsLoadErrorByMatter({});
    const pending = pendingDraftOpRef.current;
    if (
      pending &&
      (((pending.kind === 'updateDraft' || pending.kind === 'confirm') &&
        pending.payload.deadlineId === deadline.id) ||
        (pending.kind === 'updateAndConfirm' && pending.updatePayload.deadlineId === deadline.id))
    ) {
      const sourceFields = pending.kind === 'updateAndConfirm' ? pending.confirmPayload : pending.payload;
      setEditingDeadline(deadline);
      setTitle(
        pending.kind === 'updateDraft'
          ? pending.payload.title ?? deadline.title
          : pending.kind === 'updateAndConfirm'
          ? pending.updatePayload.title ?? deadline.title
          : deadline.title
      );
      setMatterId(deadline.matterId);
      setProceedingId(
        pending.kind === 'updateDraft'
          ? (pending.payload.proceedingId !== undefined
              ? pending.payload.proceedingId ?? ''
              : deadline.proceedingId ?? '')
          : pending.kind === 'updateAndConfirm'
          ? (pending.updatePayload.proceedingId !== undefined
              ? pending.updatePayload.proceedingId ?? ''
              : deadline.proceedingId ?? '')
          : deadline.proceedingId ?? ''
      );
      setDueDate(
        sourceFields.dueDate !== undefined ? sourceFields.dueDate ?? '' : deadline.dueDate ?? ''
      );
      setDueTime(
        sourceFields.dueTime !== undefined ? sourceFields.dueTime ?? '' : deadline.dueTime ?? ''
      );
      setSource(
        sourceFields.source !== undefined ? sourceFields.source ?? '' : deadline.source ?? ''
      );
      setBasisNotes(
        sourceFields.basisNotes !== undefined
          ? sourceFields.basisNotes ?? ''
          : deadline.basisNotes ?? ''
      );
      setSourceDocumentId(
        sourceFields.sourceDocumentId !== undefined
          ? sourceFields.sourceDocumentId ?? ''
          : deadline.sourceDocumentId ?? ''
      );
      setLawyerReviewed(pending.kind === 'confirm' || pending.kind === 'updateAndConfirm');
      setDraftBaseVersion(
        pending.kind === 'updateAndConfirm'
          ? pending.updatePayload.expectedVersion
          : pending.payload.expectedVersion
      );
      setStaleConflictReason(null);
      setStaleConflictServerSnapshot(null);
      setPreservedLocalDraft(null);
      setReconciliationReferenceDraft(null);
      setIsFrozenDraftRetry(true);
      setFrozenDraftKind(pending.kind);
      setDraftConflictError(null);
      setDraftFieldErrors({});
      setDraftDateValidityError(null);
      setDraftFormError((prev) => prev ?? 'يوجد طلب معلق لم يتأكد حفظه بعد. أعد المحاولة بنفس الطلب أو اختر «بدء طلب جديد».');
      setIsDraftModalOpen(true);
      return;
    }
    setEditingDeadline(deadline);
    pendingDraftOpRef.current = undefined;
    draftModalDraft.clear();
    setIsFrozenDraftRetry(false);
    setFrozenDraftKind(null);
    setDraftSessionExpired(false);
    setDraftFormError(null);
    setDraftFieldErrors({});
    setDraftDateValidityError(null);

    const saved = editableReviewDraft.read(deadline.id);
    const revalidated = revalidateReviewDraft(saved?.draft, {
      targetDeadline: deadline,
      expectedDeadlineId: deadline.id,
      lockedMatterId,
      lockedMatterProceedings,
      selectableMatters: knownMatters,
      deferUnlistedMatter: true,
      canReadDocuments,
      isReadOnly,
    });

    setReconciliationReferenceDraft(revalidated.status === 'matched' ? saved?.reference ?? null : null);
    if (revalidated.status === 'matched') {
      setDraftBaseVersion(revalidated.baseVersion);
      setStaleConflictReason(null);
      setStaleConflictServerSnapshot(null);
      setPreservedLocalDraft(null);
      setDraftConflictError(null);
      setTitle(revalidated.draft.title);
      setMatterId(revalidated.draft.matterId);
      setProceedingId(revalidated.draft.proceedingId);
      setDueDate(revalidated.draft.dueDate);
      setDueTime(revalidated.draft.dueTime);
      setSource(revalidated.draft.source);
      setBasisNotes(revalidated.draft.basisNotes);
      setSourceDocumentId(revalidated.draft.sourceDocumentId);
    } else if (revalidated.status === 'conflict') {
      setDraftBaseVersion(revalidated.baseVersion);
      setStaleConflictReason(revalidated.reason);
      setStaleConflictServerSnapshot(deadline);
      setPreservedLocalDraft(revalidated.draft);
      setDraftConflictError(
        buildReviewConflictMessage(revalidated.reason, deadline)
      );
      setTitle(revalidated.draft.title);
      setMatterId(revalidated.draft.matterId);
      setProceedingId(revalidated.draft.proceedingId);
      setDueDate(revalidated.draft.dueDate);
      setDueTime(revalidated.draft.dueTime);
      setSource(revalidated.draft.source);
      setBasisNotes(revalidated.draft.basisNotes);
      setSourceDocumentId(revalidated.draft.sourceDocumentId);
    } else {
      setDraftBaseVersion(deadline.version);
      setStaleConflictReason(null);
      setStaleConflictServerSnapshot(null);
      setPreservedLocalDraft(null);
      setDraftConflictError(null);
      setTitle(deadline.title);
      setMatterId(deadline.matterId);
      setProceedingId(deadline.proceedingId ?? '');
      setDueDate(deadline.dueDate ?? '');
      setDueTime(deadline.dueTime ?? '');
      setSource(deadline.source ?? '');
      setBasisNotes(deadline.basisNotes ?? '');
      setSourceDocumentId(deadline.sourceDocumentId ?? '');
    }
    setLawyerReviewed(false);
    setIsDraftModalOpen(true);
  };

  const selectedMatterProceedings = lockedMatterId
    ? (lockedMatterProceedings ?? [])
    : (knownMatters.find((m) => m.id === matterId)?.proceedings ?? []);

  const hasPreloadedDocs = Boolean(lockedMatterId && matterDocuments !== undefined);
  const docsLoadError =
    !hasPreloadedDocs && activeDocsMatterId
      ? (docsLoadErrorByMatter[activeDocsMatterId] ?? null)
      : null;
  const isLoadingMatterDocs =
    isDraftModalOpen &&
    Boolean(activeDocsMatterId) &&
    !hasPreloadedDocs &&
    !(activeDocsMatterId in fetchedDocsByMatter) &&
    !docsLoadError;
  const baseMatterDocs: Array<LinkableDocumentSummary & { archived?: boolean }> =
    lockedMatterId && matterDocuments !== undefined
      ? matterDocuments
      : activeDocsMatterId
      ? (fetchedDocsByMatter[activeDocsMatterId] ?? [])
      : [];
  const extraMatterDocsMap = activeDocsMatterId ? (knownDocsByMatter[activeDocsMatterId] ?? {}) : {};
  const rawMatterDocs: Array<LinkableDocumentSummary & { archived?: boolean }> = (() => {
    const map = new Map<string, LinkableDocumentSummary & { archived?: boolean }>();
    for (const d of baseMatterDocs) {
      map.set(d.id, d);
    }
    for (const [id, d] of Object.entries(extraMatterDocsMap)) {
      if (!map.has(id)) {
        map.set(id, d);
      }
    }
    return Array.from(map.values());
  })();
  const isProceedingCompatible = (doc: LinkableDocumentSummary) =>
    !doc.proceedingId || !proceedingId || doc.proceedingId === proceedingId;
  const scopedMatterDocs = rawMatterDocs.filter(isProceedingCompatible);
  const existingSourceDoc = editingDeadline?.sourceDocument ?? null;
  const changeProceeding = (nextProceedingId: string) => {
    setProceedingId(nextProceedingId);
    if (sourceDocumentId && nextProceedingId) {
      const selectedDoc =
        rawMatterDocs.find((d) => d.id === sourceDocumentId) ??
        (editingDeadline?.sourceDocument?.id === sourceDocumentId
          ? editingDeadline.sourceDocument
          : undefined);
      if (
        selectedDoc?.proceedingId &&
        selectedDoc.proceedingId !== nextProceedingId
      ) {
        setSourceDocumentId('');
      }
    }
  };
  const resolvedExistingDocMeta =
    existingSourceDoc && activeDocsMatterId
      ? extraMatterDocsMap[existingSourceDoc.id]
      : undefined;
  const knownDocsTotal = activeDocsMatterId ? docsTotalByMatter[activeDocsMatterId] : undefined;
  const isPageDocsComplete =
    hasPreloadedDocs ||
    (Boolean(activeDocsMatterId && activeDocsMatterId in fetchedDocsByMatter) &&
      (knownDocsTotal === undefined || knownDocsTotal <= baseMatterDocs.length));
  const isExistingSourceDocMissingFromRaw = Boolean(
    existingSourceDoc &&
      (resolvedExistingDocMeta
        ? resolvedExistingDocMeta.archived === true
        : !isLoadingMatterDocs &&
          !docsLoadError &&
          isPageDocsComplete &&
          !(
            activeDocsMatterId &&
            !docLookupAttempted[`${activeDocsMatterId}:${existingSourceDoc.id}`]
          ) &&
          !rawMatterDocs.some((doc) => doc.id === existingSourceDoc.id))
  );
  const shouldPreserveExistingSourceDoc =
    Boolean(existingSourceDoc) &&
    (isProceedingCompatible(existingSourceDoc!) || sourceDocumentId === existingSourceDoc!.id) &&
    !scopedMatterDocs.some((doc) => doc.id === existingSourceDoc!.id);
  const availableSourceDocs: Array<LinkableDocumentSummary & { archived?: boolean }> =
    shouldPreserveExistingSourceDoc && existingSourceDoc
      ? [
          {
            ...existingSourceDoc,
            ...(resolvedExistingDocMeta?.archived !== undefined
              ? { archived: resolvedExistingDocMeta.archived }
              : {}),
          },
          ...scopedMatterDocs,
        ]
      : scopedMatterDocs;

  const missingProceeding = Boolean(
    !pendingDraftResolveId && proceedingId && !selectedMatterProceedings.some((p) => p.id === proceedingId)
  );
  const linkedDocument = rawMatterDocs.find((doc) => doc.id === sourceDocumentId);
  const incompatibleDocument = Boolean(
    canReadDocuments && linkedDocument &&
      (!isProceedingCompatible(linkedDocument) ||
        (linkedDocument.archived && existingSourceDoc?.id !== linkedDocument.id))
  );
  const pendingDraftLinks = !isFrozenDraftRetry && Boolean(
    pendingDraftResolveId || directDocResolveKey || missingProceeding || incompatibleDocument
  );
  const matterFailed = Boolean(pendingDraftResolveId && pendingDraftResolveId === matterLookupFailure);
  const docFailed = Boolean(directDocResolveKey && directDocResolveKey === docLookupFailure);

  const executePendingDraftOp = async (op: PendingDeadlineDraftOp) => {
    if (draftModalSubmittingRef.current) return;
    draftModalSubmittingRef.current = true;
    setIsSubmittingDraftModal(true);
    try {
      let activeOp: PendingDeadlineDraftOp = op;
      let createdDraftDuringCombined = false;
      let res: ActionResult<DeadlineDTO>;

      if (activeOp.kind === 'createAndConfirm') {
        const createdRes = await createDeadlineAction(activeOp.createPayload);
        if (!createdRes.success) {
          res = createdRes;
        } else {
          createdDraftDuringCombined = true;
          setEditingDeadline(createdRes.data);
          setDraftBaseVersion(createdRes.data.version);
          upsertDeadline(createdRes.data);
          const nextConfirmOp: PendingDeadlineDraftOp = {
            kind: 'confirm',
            payload: {
              deadlineId: createdRes.data.id,
              expectedVersion: createdRes.data.version,
              dueDate: activeOp.createPayload.dueDate!,
              dueTime: activeOp.createPayload.dueTime ?? null,
              source: activeOp.createPayload.source!,
              basisNotes: activeOp.createPayload.basisNotes!,
              ...(activeOp.createPayload.sourceDocumentId !== undefined
                ? { sourceDocumentId: activeOp.createPayload.sourceDocumentId }
                : {}),
              lawyerReviewed: true,
              confirmationAccepted: true,
              idempotencyKey: activeOp.confirmIdempotencyKey,
            },
          };
          activeOp = nextConfirmOp;
          pendingDraftOpRef.current = nextConfirmOp;
          setFrozenDraftKind(nextConfirmOp.kind);
          draftModalDraft.keep(nextConfirmOp);
          res = await confirmDeadlineAction(nextConfirmOp.payload);
        }
      } else if (activeOp.kind === 'updateAndConfirm') {
        const updatedRes = await updateDeadlineDraftAction(activeOp.updatePayload);
        if (!updatedRes.success) {
          res = updatedRes;
        } else {
          setEditingDeadline(updatedRes.data);
          setDraftBaseVersion(updatedRes.data.version);
          upsertDeadline(updatedRes.data);
          const nextConfirmOp: PendingDeadlineDraftOp = {
            kind: 'confirm',
            payload: {
              ...activeOp.confirmPayload,
              expectedVersion: updatedRes.data.version,
            },
          };
          activeOp = nextConfirmOp;
          pendingDraftOpRef.current = nextConfirmOp;
          setFrozenDraftKind(nextConfirmOp.kind);
          draftModalDraft.keep(nextConfirmOp);
          res = await confirmDeadlineAction(nextConfirmOp.payload);
        }
      } else if (activeOp.kind === 'createDraft') {
        res = await createDeadlineAction(activeOp.payload);
      } else if (activeOp.kind === 'updateDraft') {
        res = await updateDeadlineDraftAction(activeOp.payload);
      } else {
        res = await confirmDeadlineAction(activeOp.payload);
      }

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setDraftSessionExpired(true);
          setIsFrozenDraftRetry(true);
          setFrozenDraftKind(activeOp.kind);
          setDraftFormError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً بنفس بياناته.');
          return;
        }
        const uncertain = isUncertainMutationOutcome(res.code);
        setIsFrozenDraftRetry(uncertain);
        setFrozenDraftKind(uncertain ? activeOp.kind : null);
        if (!uncertain) {
          pendingDraftOpRef.current = undefined;
          draftModalDraft.clear();
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setLawyerReviewed(false);
          if (!createdDraftDuringCombined && editingDeadline) {
            const localSnapshot: EditableDeadlineDraft = {
              deadlineId: editingDeadline.id,
              baseVersion: draftBaseVersion,
              tab: activeTabRef.current,
              title,
              matterId: editingDeadline.matterId,
              proceedingId,
              dueDate,
              dueTime,
              source,
              basisNotes,
              sourceDocumentId,
              savedAt: Date.now(),
            };
            setPreservedLocalDraft(localSnapshot);
            setReconciliationReferenceDraft(null);
            editableReviewDraft.keep(localSnapshot);
            const latestRes = await getDeadlineAction(editingDeadline.id);
            if (latestRes.success && latestRes.data.status === 'DRAFT') {
              setStaleConflictServerSnapshot(latestRes.data);
              setEditingDeadline(latestRes.data);
              upsertDeadline(latestRes.data);
              setStaleConflictReason('version_mismatch');
              setDraftConflictError(
                buildReviewConflictMessage('version_mismatch', latestRes.data)
              );
            } else {
              const serverSnap = latestRes.success ? latestRes.data : null;
              setStaleConflictServerSnapshot(serverSnap);
              if (serverSnap) {
                setEditingDeadline(serverSnap);
                upsertDeadline(serverSnap);
              }
              setStaleConflictReason('not_editable');
              setDraftConflictError(
                buildReviewConflictMessage('not_editable', serverSnap)
              );
            }
            requestAnimationFrame(() => conflictPrimaryActionRef.current?.focus());
          } else {
            setDraftConflictError(
              createdDraftDuringCombined
                ? 'تم حفظ الموعد كمسودة، لكن تعذر اعتماده لأن البيانات اتعدلت من شاشة تانية. يرجى تحديث القائمة ومراجعة أحدث نسخة.'
                : 'تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة ومراجعة أحدث نسخة قبل الحفظ.'
            );
          }
        } else {
          const baseErr = res.error || 'تعذر تنفيذ العملية.';
          setDraftFormError(
            createdDraftDuringCombined
              ? `تم حفظ الموعد كمسودة، لكن تعذر اعتماده: ${baseErr}`
              : baseErr
          );
          if (res.fieldErrors) {
            setDraftFieldErrors(res.fieldErrors);
            const firstKey = Object.keys(res.fieldErrors)[0];
            requestAnimationFrame(() => {
              if (firstKey === 'title') titleInputRef.current?.focus();
              else if (firstKey === 'matterId') document.getElementById('deadline-matter-select')?.focus();
              else if (firstKey === 'proceedingId') document.getElementById('deadline-proceeding-select')?.focus();
              else if (firstKey === 'dueDate') dateInputRef.current?.focus();
              else if (firstKey === 'dueTime') document.getElementById('deadline-time-input')?.focus();
              else if (firstKey === 'source') sourceInputRef.current?.focus();
              else if (firstKey === 'sourceDocumentId') {
                document.getElementById('deadline-source-document-select')?.focus();
              } else if (firstKey === 'basisNotes') basisInputRef.current?.focus();
              else if (firstKey === 'confirmationAccepted') reviewCheckboxRef.current?.focus();
            });
          }
        }
        return;
      }

      pendingDraftOpRef.current = undefined;
      draftModalDraft.clear();
      if (op.kind === 'createDraft' || op.kind === 'createAndConfirm') editableCreateDraft.clear();
      editableReviewDraft.clear(res.data.id);
      setIsFrozenDraftRetry(false);
      setFrozenDraftKind(null);
      setDraftSessionExpired(false);
      setIsDraftModalOpen(false);
      setDraftDateValidityError(null);
      setEditingDeadline(null);
      setDraftBaseVersion(null);
      setStaleConflictReason(null);
      setStaleConflictServerSnapshot(null);
      setPreservedLocalDraft(null);
      setReconciliationReferenceDraft(null);
      setTitle('');
      setMatterId(lockedMatterId ?? '');
      setProceedingId('');
      setDueDate('');
      setDueTime('');
      setSource('');
      setBasisNotes('');
      setSourceDocumentId('');
      setLawyerReviewed(false);
      const isContextualCreateSuccess =
        (op.kind === 'createDraft' || op.kind === 'createAndConfirm') &&
        !lockedMatterId &&
        Boolean(safeCreateReturnHref);
      if (isContextualCreateSuccess && safeCreateReturnHref) {
        setCreateReturnTo(undefined);
        setRequestedMatterId(undefined);
        setMatterDraftConflictId(null);
        const target = parseReturnMatterTarget(safeCreateReturnHref);
        if (target) {
          setPendingReturnFocus({
            matterId: target.matterId,
            tab: target.tab,
            outcome: 'saved',
            entityKind: 'deadline',
            createdId: res.data.id,
            savedAssociation: classifySavedMatterAssociation({
              entityKind: 'deadline',
              destinationMatterId: target.matterId,
              savedMatterId: res.data?.matterId,
            }),
            savedStatus: res.data?.status,
            timestampMs: Date.now(),
          });
        }
        onDataChanged?.();
        router.replace(safeCreateReturnHref, { scroll: false });
        return;
      }
      setStatusNotice(
        activeOp.kind === 'confirm'
          ? 'تمت مراجعة الموعد القانوني واعتماده وتسجيله في سجل التدقيق.'
          : 'تم حفظ مسودة الموعد القانوني (تحتاج مراجعة واعتماداً قبل التأكيد).'
      );
      clearCreateQueryParam();
      await refreshDeadlines({ tab: activeTabRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setIsFrozenDraftRetry(true);
      setDraftFormError('تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب.');
    } finally {
      draftModalSubmittingRef.current = false;
      setIsSubmittingDraftModal(false);
    }
  };

  const handleLoadLatestForReconciliation = () => {
    const latest = staleConflictServerSnapshot ?? editingDeadline;
    if (!latest || latest.status !== 'DRAFT') return;
    const priorLocal = preservedLocalDraft;
    setEditingDeadline(latest);
    setDraftBaseVersion(latest.version);
    setTitle(latest.title);
    setMatterId(latest.matterId);
    setProceedingId(latest.proceedingId ?? '');
    setDueDate(latest.dueDate ?? '');
    setDueTime(latest.dueTime ?? '');
    setSource(latest.source ?? '');
    setBasisNotes(latest.basisNotes ?? '');
    setSourceDocumentId(latest.sourceDocumentId ?? '');
    setLawyerReviewed(false);
    setStaleConflictReason(null);
    setStaleConflictServerSnapshot(null);
    setDraftConflictError(null);
    setDraftFormError(null);
    setDraftFieldErrors({});
    setPreservedLocalDraft(null);
    setReconciliationReferenceDraft(priorLocal);
    requestAnimationFrame(() => titleInputRef.current?.focus());
  };

  const handleSaveDraft = async () => {
    if (draftModalSubmittingRef.current || pendingDraftLinks || isSubmittingDraftModal) return;
    setDraftFormError(null);
    setDraftFieldErrors({});

    if (editingDeadline || staleConflictReason !== null) {
      if (
        staleConflictReason !== null ||
        !editingDeadline ||
        editingDeadline.status !== 'DRAFT' ||
        draftBaseVersion === null ||
        !Number.isInteger(draftBaseVersion) ||
        draftBaseVersion !== editingDeadline.version
      ) {
        setLawyerReviewed(false);
        setDraftConflictError(
          (prev) =>
            prev ??
            buildReviewConflictMessage(
              staleConflictReason ?? 'version_mismatch',
              staleConflictServerSnapshot ?? editingDeadline
            )
        );
        requestAnimationFrame(() => conflictPrimaryActionRef.current?.focus());
        return;
      }
    }

    setDraftConflictError(null);
    setDraftSessionExpired(false);

    if (pendingDraftOpRef.current) {
      await executePendingDraftOp(pendingDraftOpRef.current);
      return;
    }

    const trimmedTitle = title.trim();
    const targetMatterId = lockedMatterId || matterId;
    const trimmedDate = dueDate.trim();
    const trimmedTime = dueTime.trim();

    if (!trimmedTitle) {
      setDraftFieldErrors({ title: 'عنوان الموعد القانوني مطلوب.' });
      setDraftFormError('عنوان الموعد القانوني مطلوب.');
      titleInputRef.current?.focus();
      return;
    }
    if (!targetMatterId) {
      setDraftFieldErrors({ matterId: 'يجب اختيار ملف القضية للموعد القانوني.' });
      setDraftFormError('يجب اختيار ملف القضية للموعد القانوني.');
      document.getElementById('deadline-matter-select')?.focus();
      return;
    }
    if (draftDateValidityError) {
      setDraftFieldErrors({ dueDate: draftDateValidityError });
      setDraftFormError(draftDateValidityError);
      setDraftDateErrorTrigger((c) => c + 1);
      dateInputRef.current?.focus();
      return;
    }
    if (trimmedTime && !trimmedDate) {
      setDraftFieldErrors({ dueTime: 'لا يمكن تحديد وقت بدون تحديد التاريخ.' });
      setDraftFormError('لا يمكن تحديد وقت بدون تحديد التاريخ.');
      dateInputRef.current?.focus();
      return;
    }

    const op: PendingDeadlineDraftOp = editingDeadline
      ? {
          kind: 'updateDraft',
          payload: {
            deadlineId: editingDeadline.id,
            expectedVersion: draftBaseVersion!,
            proceedingId: proceedingId ? proceedingId : null,
            title: trimmedTitle,
            dueDate: trimmedDate || null,
            dueTime: trimmedTime || null,
            source: source.trim() || null,
            basisNotes: basisNotes.trim() || null,
            ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
            idempotencyKey: generateClientRequestId('dl-draft'),
          },
        }
      : {
          kind: 'createDraft',
          payload: {
            matterId: targetMatterId,
            proceedingId: proceedingId ? proceedingId : null,
            title: trimmedTitle,
            dueDate: trimmedDate || null,
            dueTime: trimmedTime || null,
            source: source.trim() || null,
            basisNotes: basisNotes.trim() || null,
            ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
            idempotencyKey: generateClientRequestId('dl-create'),
          },
        };

    pendingDraftOpRef.current = op;
    setFrozenDraftKind(op.kind);
    draftModalDraft.keep(op);
    await executePendingDraftOp(op);
  };

  const handleConfirmDeadline = async () => {
    if (draftModalSubmittingRef.current || pendingDraftLinks || isSubmittingDraftModal) return;
    setDraftFormError(null);
    setDraftFieldErrors({});

    if (editingDeadline || staleConflictReason !== null) {
      if (
        staleConflictReason !== null ||
        !editingDeadline ||
        editingDeadline.status !== 'DRAFT' ||
        draftBaseVersion === null ||
        !Number.isInteger(draftBaseVersion) ||
        draftBaseVersion !== editingDeadline.version
      ) {
        setLawyerReviewed(false);
        setDraftConflictError(
          (prev) =>
            prev ??
            buildReviewConflictMessage(
              staleConflictReason ?? 'version_mismatch',
              staleConflictServerSnapshot ?? editingDeadline
            )
        );
        requestAnimationFrame(() => conflictPrimaryActionRef.current?.focus());
        return;
      }
    }

    setDraftConflictError(null);
    setDraftSessionExpired(false);

    if (pendingDraftOpRef.current) {
      await executePendingDraftOp(pendingDraftOpRef.current);
      return;
    }

    const trimmedTitle = title.trim();
    const targetMatterId = lockedMatterId || matterId;
    const trimmedDate = dueDate.trim();
    const trimmedTime = dueTime.trim();
    const trimmedSource = source.trim();
    const trimmedBasis = basisNotes.trim();

    if (!trimmedTitle) {
      setDraftFieldErrors({ title: 'عنوان الموعد القانوني مطلوب.' });
      setDraftFormError('عنوان الموعد القانوني مطلوب.');
      titleInputRef.current?.focus();
      return;
    }
    if (!targetMatterId) {
      setDraftFieldErrors({ matterId: 'يجب اختيار ملف القضية للموعد القانوني.' });
      setDraftFormError('يجب اختيار ملف القضية للموعد القانوني.');
      document.getElementById('deadline-matter-select')?.focus();
      return;
    }
    if (draftDateValidityError) {
      setDraftFieldErrors({ dueDate: draftDateValidityError });
      setDraftFormError(draftDateValidityError);
      setDraftDateErrorTrigger((c) => c + 1);
      dateInputRef.current?.focus();
      return;
    }
    if (!trimmedDate) {
      setDraftFieldErrors({ dueDate: 'التاريخ النهائي للموعد القانوني مطلوب للاعتماد.' });
      setDraftFormError('التاريخ النهائي للموعد القانوني مطلوب للاعتماد.');
      dateInputRef.current?.focus();
      return;
    }
    if (!trimmedSource) {
      setDraftFieldErrors({ source: 'مصدر الموعد القانوني مطلوب للاعتماد.' });
      setDraftFormError('مصدر الموعد القانوني مطلوب للاعتماد.');
      sourceInputRef.current?.focus();
      return;
    }
    if (!trimmedBasis) {
      setDraftFieldErrors({ basisNotes: 'سند الاحتساب وملاحظات المراجعة مطلوبة للاعتماد.' });
      setDraftFormError('سند الاحتساب وملاحظات المراجعة مطلوبة للاعتماد.');
      basisInputRef.current?.focus();
      return;
    }
    if (!lawyerReviewed) {
      setDraftFieldErrors({ confirmationAccepted: 'يلزم تأكيد الإقرار «راجعت الموعد واعتمدته» قبل الاعتماد.' });
      setDraftFormError('يلزم تأكيد الإقرار «راجعت الموعد واعتمدته» قبل الاعتماد.');
      reviewCheckboxRef.current?.focus();
      return;
    }

    let op: PendingDeadlineDraftOp;
    if (!editingDeadline) {
      op = {
        kind: 'createAndConfirm',
        createPayload: {
          matterId: targetMatterId,
          proceedingId: proceedingId ? proceedingId : null,
          title: trimmedTitle,
          dueDate: trimmedDate,
          dueTime: trimmedTime || null,
          source: trimmedSource,
          basisNotes: trimmedBasis,
          ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
          idempotencyKey: generateClientRequestId('dl-create-pre'),
        },
        confirmIdempotencyKey: generateClientRequestId('dl-confirm'),
      };
    } else if (
      trimmedTitle !== editingDeadline.title ||
      (proceedingId || null) !== (editingDeadline.proceedingId ?? null)
    ) {
      op = {
        kind: 'updateAndConfirm',
        updatePayload: {
          deadlineId: editingDeadline.id,
          expectedVersion: draftBaseVersion!,
          title: trimmedTitle,
          proceedingId: proceedingId ? proceedingId : null,
          ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
          idempotencyKey: generateClientRequestId('dl-upd-pre'),
        },
        confirmPayload: {
          deadlineId: editingDeadline.id,
          dueDate: trimmedDate,
          dueTime: trimmedTime || null,
          source: trimmedSource,
          basisNotes: trimmedBasis,
          ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
          lawyerReviewed: true,
          confirmationAccepted: true,
          idempotencyKey: generateClientRequestId('dl-confirm'),
        },
      };
    } else {
      op = {
        kind: 'confirm',
        payload: {
          deadlineId: editingDeadline.id,
          expectedVersion: draftBaseVersion!,
          dueDate: trimmedDate,
          dueTime: trimmedTime || null,
          source: trimmedSource,
          basisNotes: trimmedBasis,
          ...(canReadDocuments ? { sourceDocumentId: sourceDocumentId || null } : {}),
          lawyerReviewed: true,
          confirmationAccepted: true,
          idempotencyKey: generateClientRequestId('dl-confirm'),
        },
      };
    }

    pendingDraftOpRef.current = op;
    setFrozenDraftKind(op.kind);
    draftModalDraft.keep(op);
    await executePendingDraftOp(op);
  };

  const openChangeDateModal = (deadline: DeadlineDTO) => {
    if (hasBlockingFrozenOp({ kind: 'date', deadlineId: deadline.id })) {
      setStatusNotice(null);
      setActionError(FROZEN_OTHER_OP_NOTICE);
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    if (pendingDateOpRef.current && pendingDateOpRef.current.deadlineId === deadline.id) {
      setChangeDateTarget(deadline);
      setNewDueDate(pendingDateOpRef.current.dueDate ?? '');
      setNewDueTime(pendingDateOpRef.current.dueTime ?? '');
      setDateChangeReason(pendingDateOpRef.current.reason ?? '');
      setDateChangeError(
        dateChangeSessionExpired
          ? 'انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب تعديل التاريخ معلقاً بنفس بياناته.'
          : 'تعذّر تأكيد تعديل التاريخ. أعد المحاولة بنفس الطلب.'
      );
      setDateChangeErrorField(null);
      setDateChangeConflict(null);
      setIsFrozenDateRetry(true);
      return;
    }
    setChangeDateTarget(deadline);
    setNewDueDate(deadline.dueDate ?? '');
    setNewDueTime(deadline.dueTime ?? '');
    setDateChangeReason('');
    setDateChangeError(null);
    setDateChangeErrorField(null);
    setDateChangeConflict(null);
    setDateChangeSessionExpired(false);
    setIsFrozenDateRetry(false);
    pendingDateOpRef.current = undefined;
    changeDateDraft.clear();
  };

  const handleSubmitDateChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changeDateTarget || dateChangeSubmittingRef.current || isSubmittingDateChange) return;

    setDateChangeError(null);
    setDateChangeErrorField(null);
    setDateChangeConflict(null);
    setDateChangeSessionExpired(false);

    if (!pendingDateOpRef.current) {
      const trimmedDate = newDueDate.trim();
      const trimmedTime = newDueTime.trim();
      const trimmedReason = dateChangeReason.trim();

      if (trimmedTime && !trimmedDate) {
        setDateChangeErrorField('dueDate');
        setDateChangeError('لا يمكن تحديد وقت بدون تحديد التاريخ.');
        changeDateInputRef.current?.focus();
        return;
      }
      if (changeDateTarget.status === 'CONFIRMED' && !trimmedReason) {
        setDateChangeErrorField('reason');
        setDateChangeError('يجب كتابة سبب تعديل تاريخ الموعد القانوني المؤكد لإعادته للمراجعة.');
        changeReasonInputRef.current?.focus();
        return;
      }

      const op: PendingChangeDateOp = {
        deadlineId: changeDateTarget.id,
        expectedVersion: changeDateTarget.version,
        dueDate: trimmedDate || null,
        dueTime: trimmedTime || null,
        reason: trimmedReason || null,
        idempotencyKey: generateClientRequestId('dl-date'),
      };
      pendingDateOpRef.current = op;
      changeDateDraft.keep(op);
    }

    dateChangeSubmittingRef.current = true;
    setIsSubmittingDateChange(true);
    try {
      const res = await changeDeadlineDateAction(pendingDateOpRef.current);
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setDateChangeSessionExpired(true);
          setIsFrozenDateRetry(true);
          setDateChangeError('انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب تعديل التاريخ معلقاً بنفس بياناته.');
          return;
        }
        const uncertain = isUncertainMutationOutcome(res.code);
        setIsFrozenDateRetry(uncertain);
        if (!uncertain) {
          pendingDateOpRef.current = undefined;
          changeDateDraft.clear();
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setDateChangeConflict('تم تعديل البيانات من شاشة أخرى. يرجى تحديث البيانات ومراجعة النسخة الأحدث.');
        } else {
          setDateChangeError(res.error || 'تعذر تعديل تاريخ الموعد.');
          const firstKey = res.fieldErrors ? Object.keys(res.fieldErrors)[0] : undefined;
          if (firstKey === 'dueDate' || firstKey === 'dueTime' || firstKey === 'reason') {
            setDateChangeErrorField(firstKey);
          }
          requestAnimationFrame(() => {
            if (firstKey === 'dueDate') changeDateInputRef.current?.focus();
            else if (firstKey === 'dueTime') document.getElementById('change-dl-time')?.focus();
            else if (firstKey === 'reason') changeReasonInputRef.current?.focus();
          });
        }
        return;
      }

      pendingDateOpRef.current = undefined;
      changeDateDraft.clear();
      setIsFrozenDateRetry(false);
      setChangeDateTarget(null);
      setStatusNotice('تم تعديل التاريخ وإعادة الموعد إلى حالة «مسودة تحتاج مراجعة» مع إلغاء التذكيرات السابقة.');
      await refreshDeadlines({ tab: activeTabRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setIsFrozenDateRetry(true);
      setDateChangeError('تعذّر تأكيد التعديل. أعد المحاولة بنفس الطلب.');
    } finally {
      dateChangeSubmittingRef.current = false;
      setIsSubmittingDateChange(false);
    }
  };

  const openCompleteModal = (deadline: DeadlineDTO) => {
    if (hasBlockingFrozenOp({ kind: 'complete', deadlineId: deadline.id })) {
      setStatusNotice(null);
      setActionError(FROZEN_OTHER_OP_NOTICE);
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    if (pendingCompleteOpRef.current && pendingCompleteOpRef.current.deadlineId === deadline.id) {
      setCompleteTarget(deadline);
      setCompletionDate(pendingCompleteOpRef.current.completionDate);
      setCompletionNotes(pendingCompleteOpRef.current.completionDescription);
      setCompleteError(
        completeSessionExpired
          ? 'انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب الإتمام معلقاً بنفس بياناته.'
          : 'تعذّر تأكيد تسجيل الإتمام. أعد المحاولة بنفس الطلب.'
      );
      setCompleteErrorField(null);
      setCompleteConflict(null);
      setIsFrozenCompleteRetry(true);
      return;
    }
    setCompleteTarget(deadline);
    setCompletionDate(getCairoTodayDateString());
    setCompletionNotes('');
    setCompleteError(null);
    setCompleteErrorField(null);
    setCompleteConflict(null);
    setCompleteSessionExpired(false);
    setIsFrozenCompleteRetry(false);
    pendingCompleteOpRef.current = undefined;
    completeDraft.clear();
  };

  const handleSubmitComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!completeTarget || completeSubmittingRef.current || isSubmittingComplete) return;

    setCompleteError(null);
    setCompleteErrorField(null);
    setCompleteConflict(null);
    setCompleteSessionExpired(false);

    if (!pendingCompleteOpRef.current) {
      const trimmedDate = completionDate.trim();
      const trimmedNotes = completionNotes.trim();
      if (!trimmedDate) {
        setCompleteErrorField('completionDate');
        setCompleteError('تاريخ تنفيذ الإجراء القانوني مطلوب.');
        completionDateInputRef.current?.focus();
        return;
      }
      if (!trimmedNotes) {
        setCompleteErrorField('completionNotes');
        setCompleteError('وصف الإجراء التنفيذي الذي تم لإتمام الموعد القانوني إلزامي.');
        completionNotesInputRef.current?.focus();
        return;
      }

      const op: PendingCompleteOp = {
        deadlineId: completeTarget.id,
        expectedVersion: completeTarget.version,
        completionDescription: trimmedNotes,
        completionDate: trimmedDate,
        idempotencyKey: generateClientRequestId('dl-done'),
      };
      pendingCompleteOpRef.current = op;
      completeDraft.keep(op);
    }

    completeSubmittingRef.current = true;
    setIsSubmittingComplete(true);
    try {
      const res = await completeDeadlineAction(pendingCompleteOpRef.current);
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setCompleteSessionExpired(true);
          setIsFrozenCompleteRetry(true);
          setCompleteError('انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب الإتمام معلقاً بنفس بياناته.');
          return;
        }
        const uncertain = isUncertainMutationOutcome(res.code);
        setIsFrozenCompleteRetry(uncertain);
        if (!uncertain) {
          pendingCompleteOpRef.current = undefined;
          completeDraft.clear();
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setCompleteConflict('تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة والمحاولة بعد المراجعة.');
        } else {
          setCompleteError(res.error || 'تعذر تسجيل إتمام الموعد القانوني.');
          const firstKey = res.fieldErrors ? Object.keys(res.fieldErrors)[0] : undefined;
          if (firstKey === 'completionDate') {
            setCompleteErrorField('completionDate');
          } else if (firstKey === 'completionDescription' || firstKey === 'completionNotes') {
            setCompleteErrorField('completionNotes');
          }
          requestAnimationFrame(() => {
            if (firstKey === 'completionDate') completionDateInputRef.current?.focus();
            else if (firstKey === 'completionDescription' || firstKey === 'completionNotes') {
              completionNotesInputRef.current?.focus();
            }
          });
        }
        return;
      }

      pendingCompleteOpRef.current = undefined;
      completeDraft.clear();
      setIsFrozenCompleteRetry(false);
      setCompleteTarget(null);
      setStatusNotice('تم توثيق إتمام الموعد القانوني وإغلاق تذكيراته المجدولة.');
      await refreshDeadlines({ tab: activeTabRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setIsFrozenCompleteRetry(true);
      setCompleteError('تعذّر تأكيد الإتمام. أعد المحاولة بنفس الطلب.');
    } finally {
      completeSubmittingRef.current = false;
      setIsSubmittingComplete(false);
    }
  };

  const openCancelModal = (deadline: DeadlineDTO) => {
    if (hasBlockingFrozenOp({ kind: 'cancel', deadlineId: deadline.id })) {
      setStatusNotice(null);
      setActionError(FROZEN_OTHER_OP_NOTICE);
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    if (frozenCancelRequest && frozenCancelRequest.deadlineId === deadline.id) {
      setCancelTarget(deadline);
      setCancelReason(frozenCancelRequest.reason);
      setCancelError(
        cancelSessionExpired
          ? 'انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب الإلغاء معلقاً بنفس بياناته.'
          : 'تعذّر تأكيد إلغاء الموعد. أعد المحاولة بنفس الطلب.'
      );
      setCancelConflict(null);
      return;
    }
    setCancelTarget(deadline);
    setCancelReason('');
    setCancelError(null);
    setCancelConflict(null);
    setCancelSessionExpired(false);
    setFrozenCancelRequest(null);
  };

  const handleConfirmCancelDeadline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget || cancelSubmittingRef.current || isSubmittingCancel) return;

    setCancelError(null);
    setCancelConflict(null);
    setCancelSessionExpired(false);

    let requestToSend: FrozenCancelDeadlineRequest;
    if (frozenCancelRequest && frozenCancelRequest.deadlineId === cancelTarget.id) {
      requestToSend = frozenCancelRequest;
    } else {
      const trimmedReason = cancelReason.trim();
      if (!trimmedReason) {
        setCancelError('سبب إلغاء الموعد القانوني مطلوب.');
        cancelReasonInputRef.current?.focus();
        return;
      }
      requestToSend = {
        deadlineId: cancelTarget.id,
        expectedVersion: cancelTarget.version,
        reason: trimmedReason,
        idempotencyKey: generateClientRequestId('dl-cancel'),
      };
    }

    cancelSubmittingRef.current = true;
    setIsSubmittingCancel(true);
    try {
      const res = await cancelDeadlineAction(requestToSend);
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setCancelSessionExpired(true);
          setFrozenCancelRequest(requestToSend);
          setCancelError('انتهت صلاحية الجلسة أو يلزم التحقق. أُبقي طلب الإلغاء معلقاً بنفس بياناته.');
          return;
        }
        const uncertain = isUncertainMutationOutcome(res.code);
        setFrozenCancelRequest(uncertain ? requestToSend : null);
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setCancelConflict('تم تعديل البيانات من شاشة أخرى. يرجى تحديث البيانات أولاً.');
        } else {
          setCancelError(res.error || 'تعذر إلغاء الموعد القانوني.');
          const firstKey = res.fieldErrors ? Object.keys(res.fieldErrors)[0] : undefined;
          if (firstKey === 'reason') {
            requestAnimationFrame(() => {
              cancelReasonInputRef.current?.focus();
            });
          }
        }
        return;
      }

      setFrozenCancelRequest(null);
      setCancelSessionExpired(false);
      setCancelTarget(null);
      setCancelReason('');
      setStatusNotice('تم إلغاء الموعد القانوني وإلغاء تذكيراته المجدولة.');
      await refreshDeadlines({ tab: activeTabRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setFrozenCancelRequest(requestToSend);
      setCancelError('تعذّر تأكيد الإلغاء بسبب انقطاع الاتصال. أعد المحاولة بنفس الطلب.');
    } finally {
      cancelSubmittingRef.current = false;
      setIsSubmittingCancel(false);
    }
  };

  const draftList = deadlines.filter((d) => d.status === 'DRAFT');
  const confirmedList = deadlines.filter((d) => d.status === 'CONFIRMED');
  const closedList = deadlines.filter((d) => d.status === 'COMPLETED' || d.status === 'CANCELLED');

  const renderDeadlineCard = (d: DeadlineDTO) => (
    <article
      key={d.id}
      data-testid={`deadline-card-${d.id}`}
      tabIndex={-1}
      aria-label={`موعد قانوني: ${d.title}`}
      className={`bg-white rounded-[9px] border p-4 sm:p-5 shadow-xs space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] focus-visible:ring-offset-2 focus:ring-2 focus:ring-[#B67A21] focus:ring-offset-2 ${
        d.isOverdue
          ? 'border-[#A4262C]/60'
          : d.status === 'DRAFT'
          ? 'border-amber-300'
          : 'border-[#E1E5DF]'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">{d.title}</h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm text-[#586B65]">
            <Link href={`/matters/${d.matterId}`} className="text-[#15594B] font-semibold hover:underline">
              ملف <bdi dir="ltr">{d.matterFileCode}</bdi> — {d.matterTitle}
            </Link>
            {d.proceedingLabel && <span>• {d.proceedingLabel}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <span
            data-testid={`deadline-status-badge-${d.id}`}
            className={`text-sm font-bold px-2.5 py-0.5 rounded border ${DEADLINE_STATUS_CLASSES[d.status]}`}
          >
            {DEADLINE_STATUS_LABELS[d.status]}
          </span>
          {d.isOverdue && (
            <span
              data-testid={`deadline-overdue-badge-${d.id}`}
              className="text-sm font-bold px-2.5 py-0.5 rounded border bg-red-50 text-[#A4262C] border-red-300"
            >
              متأخر
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
        <div>
          <span className="font-semibold text-[#586B65]">التاريخ والوقت: </span>
          {d.dueDate ? (
            <span className="font-bold text-[#182E2A]">
              {formatCairoDateArabic(d.dueDate)} (<bdi dir="ltr">{d.dueDate}</bdi>) — {d.dueTime ? renderArabicTimeLabel(d.timeLabel) : d.timeLabel}
            </span>
          ) : (
            <span className="font-semibold text-[#805C24]">لم يُحدد التاريخ بعد</span>
          )}
        </div>

        <div>
          <span className="font-semibold text-[#586B65]">المصدر: </span>
          <span className="text-[#182E2A]">{d.source || 'غير محدد بعد'}</span>
        </div>
      </div>

      {canReadDocuments && d.sourceDocumentId && (
        <div className="flex flex-wrap items-center gap-2 text-sm bg-[#F9FBFC] px-3 py-2 rounded-[9px] border border-[#E8F2ED]">
          <span className="font-semibold text-[#586B65]">المستند المصدري:</span>
          <Link
            href={`/documents/${d.sourceDocumentId}`}
            data-testid={`deadline-source-document-link-${d.id}`}
            className="inline-flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-[9px] bg-white border border-[#E1E5DF] text-[#15594B] hover:bg-[#E8F2ED] font-semibold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <bdi className="[overflow-wrap:anywhere]">
              {d.sourceDocument?.title ?? 'عرض المستند المصدري'}
            </bdi>
            {d.sourceDocument && (
              <span className="text-xs text-[#586B65]">
                ({DOCUMENT_TYPE_LABELS_AR[d.sourceDocument.documentType]})
              </span>
            )}
            {d.sourceDocument?.scanStatusLabel &&
              shouldShowEverydayScanAlert(d.sourceDocument.scanStatus) && (
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-[9px] text-xs font-semibold border ${getLinkableDocumentScanBadgeClass(d.sourceDocument)}`}
                >
                  {d.sourceDocument.scanStatusLabel}
                </span>
              )}
          </Link>
        </div>
      )}

      {d.basisNotes && (
        <div className="text-sm bg-[#F9FBFC] p-3 rounded-[9px] border border-[#E8F2ED]">
          <span className="font-semibold text-[#586B65]">سند الاحتساب / ملاحظات المراجعة: </span>
          <span className="text-[#182E2A] whitespace-pre-wrap">{d.basisNotes}</span>
        </div>
      )}

      {d.status === 'DRAFT' && (
        <p className="text-sm text-[#805C24] bg-amber-50/70 px-3 py-2 rounded-[9px] border border-amber-200">
          مسودة تحتاج مراجعة واعتماد المحامي — لا توجد تذكيرات مؤكدة قبل الاعتماد.
        </p>
      )}

      {d.confirmedByName && d.confirmedAt && (
        <div
          data-testid={`deadline-reviewer-meta-${d.id}`}
          className="text-sm text-[#206452] bg-emerald-50/60 px-3 py-2 rounded-[9px] border border-emerald-200 flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            <span aria-hidden="true">✓</span> راجعه واعتمده: <strong>{d.confirmedByName}</strong> بتاريخ{' '}
            {formatCairoInstantArabic(d.confirmedAt)}
          </span>
          {d.pendingReminderCount > 0 && (
            <span className="text-sm font-semibold text-[#15594B]">
              تذكيرات مجدولة في الانتظار: {d.pendingReminderCount}
            </span>
          )}
        </div>
      )}

      {d.dateChangeReason && (
        <div className="text-sm text-[#805C24] bg-amber-50 px-3 py-2 rounded-[9px] border border-amber-200">
          <span className="font-bold">سبب تعديل التاريخ السابق: </span>
          <span>{d.dateChangeReason}</span>
        </div>
      )}

      {d.status === 'COMPLETED' && (
        <div className="text-sm text-[#206452] bg-emerald-50 px-3 py-2 rounded-[9px] border border-emerald-200 space-y-1">
          <div>
            <strong>تاريخ التنفيذ:</strong> {d.completedDate ? formatCairoDateArabic(d.completedDate) : '—'}
          </div>
          {d.completionDescription && (
            <div>
              <strong>ما تم تنفيذه:</strong> {d.completionDescription}
            </div>
          )}
        </div>
      )}

      {d.status === 'CANCELLED' && d.cancellationReason && (
        <div className="text-sm text-stone-800 bg-stone-100 px-3 py-2 rounded-[9px] border border-stone-300">
          <strong>سبب الإلغاء:</strong> {d.cancellationReason}
        </div>
      )}

      {!isReadOnly && (d.status === 'DRAFT' || d.status === 'CONFIRMED') && (
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#E8F2ED]">
          {d.status === 'DRAFT' && (
            <button
              type="button"
              data-testid={`open-deadline-button-${d.id}`}
              onClick={() => openExistingDraftModal(d)}
              className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
            >
              <span aria-hidden="true">✓</span> مراجعة واعتماد الموعد
            </button>
          )}

          {d.status === 'CONFIRMED' && (
            <button
              type="button"
              data-testid={`complete-deadline-button-${d.id}`}
              onClick={() => openCompleteModal(d)}
              className="px-4 py-2 bg-[#206452] hover:bg-[#114D38] text-white text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#206452] focus:ring-offset-2"
            >
              <span aria-hidden="true">✓</span> تسجيل تمام الإجراء
            </button>
          )}

          {d.status==="DRAFT" && <RecoveryControl kind="Deadline" title={d.title} id={d.id} version={d.version} afterSave={()=>void refreshDeadlines({tab:activeTabRef.current,page:pageRef.current,clampPage:true})}/>}
          <button
            type="button"
            data-testid={`change-deadline-date-button-${d.id}`}
            onClick={() => openChangeDateModal(d)}
            className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
          >
            تعديل التاريخ
          </button>

          <button
            type="button"
            data-testid={`cancel-deadline-button-${d.id}`}
            onClick={() => openCancelModal(d)}
            className="px-4 py-2 bg-white hover:bg-red-50 text-[#A4262C] text-sm font-semibold rounded-[9px] border border-red-200 min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#A4262C]"
          >
            إلغاء الموعد
          </button>
        </div>
      )}
    </article>
  );

  const local = preservedLocalDraft ?? reconciliationReferenceDraft;
  const localProceeding = selectedMatterProceedings.find((p) => p.id === local?.proceedingId);
  const localDocument = canReadDocuments && local?.sourceDocumentId
    ? rawMatterDocs.find((doc) => doc.id === local?.sourceDocumentId)
    : undefined;

  const hasStaleReviewConflict = Boolean(
    staleConflictReason ||
      (editingDeadline &&
        (draftBaseVersion === null ||
          draftBaseVersion !== editingDeadline.version ||
          editingDeadline.status !== 'DRAFT'))
  );
  const conflictServerRecord = staleConflictServerSnapshot ?? editingDeadline;
  const canLoadLatestDraft = conflictServerRecord?.status === 'DRAFT';
  const isDraftFieldsDisabled =
    isSubmittingDraftModal || isFrozenDraftRetry || hasStaleReviewConflict;

  const recoveryField = (
    key: 'title' | 'date' | 'source' | 'time' | 'proceeding' | 'document',
    label: string,
    value: string,
    restore?: () => void
  ) => (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="min-w-0 [overflow-wrap:anywhere]">
        <strong>{label} </strong><bdi>{value || 'غير محدد'}</bdi>
      </p>
      {restore && (
        <button
          type="button"
          data-testid={`deadline-copy-local-${key}-button`}
          disabled={isDraftFieldsDisabled}
          onClick={() => {
            restore();
            setLawyerReviewed(false);
            const fieldId = key === 'document' ? 'deadline-source-document-select'
              : key === 'proceeding' ? 'deadline-proceeding-select'
              : `deadline-${key}-input`;
            requestAnimationFrame(() => document.getElementById(fieldId)?.focus());
          }}
          className="min-h-[44px] rounded-[9px] border border-[#206452]/30 bg-white px-3 py-2 font-bold text-[#15594B] focus-visible:ring-2 focus-visible:ring-[#15594B]"
        >
          استعادة {label}
        </button>
      )}
    </div>
  );

  return (
    <div className="space-y-6" data-testid="deadlines-view">
      {/* Stitch S08b Header Card */}
      <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[#805C24] bg-[#FBF3DF] px-2.5 py-0.5 rounded-[9px] border border-[#EACA88]">
              بروتوكول التحقق البشري الإلزامي
            </span>
          </div>
          {lockedMatterId ? (
            <h3 className="text-lg font-bold text-[#182E2A]">
              المواعيد القانونية الحرجة
            </h3>
          ) : (
            <h1 className="text-2xl font-bold text-[#182E2A]">
              المواعيد القانونية الحرجة
            </h1>
          )}
          <p className="text-sm text-[#586B65]">
            المواعيد القانونية تُحسب وتُعتمد يدوياً بواسطة المحامي ولا يُنشئها النظام أو يغلقها تلقائياً.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="deadlines-refresh-button"
            onClick={() => void refreshDeadlines()}
            disabled={isLoading}
            className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            تحديث
          </button>
          {!isReadOnly && (
            <button
              ref={newDeadlineButtonRef}
              type="button"
              data-testid="new-deadline-button"
              onClick={() => openNewDeadlineModal({ restoreEditable: false })}
              className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] shadow-xs min-h-[44px] flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
            >
              <span>موعد قانوني جديد</span>
            </button>
          )}
        </div>
      </div>

      {/* Stitch S08b Strict Procedural Rule Banner */}
      <div className="bg-white border-s-4 border-s-[#15594B] border border-[#E1E5DF] rounded-[9px] p-4 flex flex-col md:flex-row md:items-center justify-between gap-3 shadow-xs">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            {lockedMatterId ? (
              <h4 className="text-sm font-bold text-[#15594B]">الضابط الإجرائي المُلزم للمكتب</h4>
            ) : (
              <h2 className="text-sm font-bold text-[#15594B]">الضابط الإجرائي المُلزم للمكتب</h2>
            )}
            <span className="bg-red-50 text-[#A4262C] border border-red-200 px-2 py-0.5 rounded text-xs font-semibold">
              مبدأ حتمي
            </span>
          </div>
          <p className="text-xs text-[#182E2A] leading-relaxed">
            «لا يوجد احتساب تلقائي للمواعيد القانونية؛ يتطلب كل ميعاد إجرائي تدقيقاً بشرياً واعتماداً رسمياً من المحامي بناءً على إعلان رسمي أو حكم قضائي».
          </p>
        </div>
      </div>

      {/* Stitch S08b Metric Summary Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#805C24] block">مسودات مقترحة تحتاج مراجعة</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#805C24]">{counts.draft}</strong>
              <span className="text-xs text-[#586B65]">معلقة الاعتماد</span>
            </div>
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-[#FBF3DF] border border-[#EACA88] flex items-center justify-center text-[#805C24] font-bold text-sm">
            {counts.draft}
          </span>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#15594B] block">مواعيد معتمدة رسمياً</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#15594B]">{counts.confirmed}</strong>
              <span className="text-xs text-[#586B65]">مواعيد حاسمة قيد السريان</span>
            </div>
            {counts.overdue > 0 && (
              <span className="inline-block mt-1 text-xs font-bold text-[#A4262C] bg-red-50 border border-red-200 px-2 py-0.5 rounded">
                منها {counts.overdue} متأخرة
              </span>
            )}
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-[#E8F2ED] border border-[#206452/20] flex items-center justify-center text-[#15594B] font-bold text-sm">
            {counts.confirmed}
          </span>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#206452] block">مواعيد موثقة ومنتهية</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#206452]">{counts.closed}</strong>
              <span className="text-xs text-[#586B65]">مقيدة بمحاضر التنفيذ</span>
            </div>
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[#206452] font-bold text-sm">
            {counts.closed}
          </span>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="تصفية المواعيد القانونية">
        {(
          [
            { key: 'ALL', label: `الكل (${counts.all})` },
            { key: 'DRAFT', label: `تحتاج مراجعة (${counts.draft})` },
            { key: 'CONFIRMED', label: `مؤكدة (${counts.confirmed})` },
            { key: 'OVERDUE', label: `متأخرة (${counts.overdue})` },
            { key: 'CLOSED', label: `منتهية/ملغاة (${counts.closed})` },
          ] as const
        ).map((tabItem) => (
          <button
            key={tabItem.key}
            type="button"
            data-testid={`deadlines-filter-${tabItem.key.toLowerCase()}`}
            aria-pressed={activeTab === tabItem.key}
            onClick={() => handleTabChange(tabItem.key)}
            className={`px-3.5 py-2 rounded-[9px] text-sm font-semibold border transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
              activeTab === tabItem.key
                ? 'bg-[#15594B] text-white border-[#15594B]'
                : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-[#F7F8F5]'
            }`}
          >
            {tabItem.label}
          </button>
        ))}
      </div>

      {statusNotice && (
        <div
          role="status"
          data-testid="deadline-status-notice"
          className="p-3 bg-emerald-50 border border-emerald-200 text-[#206452] rounded-[9px] text-sm font-medium flex items-center justify-between gap-2"
        >
          <span><span aria-hidden="true">✓</span> {statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            aria-label="إغلاق التنبيه"
            className="px-2 py-1 font-bold min-h-[44px] min-w-[44px] flex items-center justify-center rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#206452]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          data-testid="deadline-action-error"
          className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-sm font-medium flex items-center justify-between gap-2 print:hidden"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="إغلاق رسالة الخطأ"
            className="px-2 py-1 font-bold min-h-[44px] min-w-[44px] flex items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {(isFrozenDraftRetry || isFrozenDateRetry || isFrozenCompleteRetry || Boolean(frozenCancelRequest)) &&
        !isDraftModalOpen &&
        !changeDateTarget &&
        !completeTarget &&
        !cancelTarget && (
          <div
            role="status"
            data-testid="deadline-frozen-fallback-banner"
            className="p-3 bg-amber-50 border border-amber-300 text-[#805C24] rounded-[9px] text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden"
          >
            <span>
              يوجد طلب معلق لموعد قانوني لم يتأكد حفظه بعد. يمكنك فتح نافذة الموعد لإعادة المحاولة أو بدء طلب جديد.
            </span>
            <button
              type="button"
              data-testid="deadline-frozen-fallback-reset-button"
              onClick={clearAllFrozenDeadlineOps}
              className="px-4 py-2 bg-white hover:bg-amber-100 text-[#805C24] font-bold rounded-[9px] border border-amber-300 min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#805C24]"
            >
              بدء طلب جديد
            </button>
          </div>
        )}

      {canReadDocuments &&
        ssrDocsLoadError &&
        (lockedMatterId ? !(lockedMatterId in fetchedDocsByMatter) : Object.keys(fetchedDocsByMatter).length === 0) && (
          <div
            role="alert"
            data-testid="deadline-ssr-docs-warning"
            className="p-3 bg-amber-50 border border-amber-300 text-[#805C24] rounded-[9px] text-sm font-medium print:hidden"
          >
            {ssrDocsLoadError} سيتم إعادة محاولة تحميل مستندات الملف تلقائياً عند فتح نموذج الموعد.
          </div>
        )}

      {isLoading ? (
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-8">
          <LoadingIndicator label="جارٍ تحميل المواعيد القانونية..." />
        </div>
      ) : loadError ? (
        <ErrorContainer
          title="تعذر تحميل المواعيد القانونية"
          message={loadError}
          headingLevel={lockedMatterId ? 'h3' : 'h2'}
          onRetry={() => void refreshDeadlines()}
          isRetrying={isLoading}
        />
      ) : deadlines.length === 0 ? (
        <EmptyStateContainer
          title={
            counts.all > 0 && activeTab !== 'ALL'
              ? 'لا توجد مواعيد مطابقة للتصفية الحالية'
              : 'لا توجد مواعيد قانونية مسجلة'
          }
          description={
            counts.all > 0 && activeTab !== 'ALL'
              ? 'يمكنك العودة لعرض كل المواعيد القانونية المسجلة.'
              : 'أضف موعداً قانونياً كمسودة للمراجعة أو اعتمد موعداً بعد التحقق من مصدره القانوني.'
          }
          action={
            counts.all > 0 && activeTab !== 'ALL' ? (
              <button
                type="button"
                onClick={() => handleTabChange('ALL')}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                عرض كل المواعيد
              </button>
            ) : !isReadOnly ? (
              <button
                type="button"
                onClick={() => openNewDeadlineModal({ restoreEditable: false })}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                إضافة موعد قانوني
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-8">
          {(activeTab === 'ALL' || activeTab === 'DRAFT') && (
            <section data-testid="deadlines-draft-section" className="space-y-3" aria-labelledby="draft-deadlines-heading">
              <h2 id="draft-deadlines-heading" className="text-lg font-bold text-[#805C24] flex items-center gap-2">
                <span>مواعيد تحتاج مراجعة واعتماد ({counts.draft})</span>
              </h2>
              {draftList.length === 0 ? (
                <p className="text-sm text-[#586B65] bg-white p-4 rounded-[9px] border border-[#E1E5DF]">
                  لا توجد مسودات مواعيد بانتظار المراجعة{totalPages > 1 ? ' في هذه الصفحة' : ''}.
                </p>
              ) : (
                <div className="space-y-3">{draftList.map(renderDeadlineCard)}</div>
              )}
            </section>
          )}

          {(activeTab === 'ALL' || activeTab === 'CONFIRMED' || activeTab === 'OVERDUE') && (
            <section data-testid="deadlines-confirmed-section" className="space-y-3" aria-labelledby="confirmed-deadlines-heading">
              <h2 id="confirmed-deadlines-heading" className="text-lg font-bold text-[#15594B] flex items-center gap-2">
                <span aria-hidden="true">✓</span>
                <span>
                  {activeTab === 'OVERDUE'
                    ? `مواعيد قانونية متأخرة (${counts.overdue})`
                    : `مواعيد قانونية مؤكدة (${counts.confirmed})`}
                </span>
              </h2>
              {confirmedList.length === 0 ? (
                <p className="text-sm text-[#586B65] bg-white p-4 rounded-[9px] border border-[#E1E5DF]">
                  لا توجد مواعيد قانونية مؤكدة مفتوحة{totalPages > 1 ? ' في هذه الصفحة' : ' حالياً'}.
                </p>
              ) : (
                <div className="space-y-3">{confirmedList.map(renderDeadlineCard)}</div>
              )}
            </section>
          )}

          {(activeTab === 'ALL' || activeTab === 'CLOSED') && (
            <section data-testid="deadlines-completed-section" className="space-y-3" aria-labelledby="closed-deadlines-heading">
              <h2 id="closed-deadlines-heading" className="text-lg font-bold text-[#182E2A] flex items-center gap-2">
                <span>مواعيد منتهية أو ملغاة ({counts.closed})</span>
              </h2>
              {closedList.length === 0 ? (
                <p className="text-sm text-[#586B65] bg-white p-4 rounded-[9px] border border-[#E1E5DF]">
                  لا توجد مواعيد منتهية أو ملغاة مسجلة{totalPages > 1 ? ' في هذه الصفحة' : ''}.
                </p>
              ) : (
                <div className="space-y-3">{closedList.map(renderDeadlineCard)}</div>
              )}
            </section>
          )}

          {totalPages > 1 && (
            <nav
              aria-label="ترقيم صفحات المواعيد القانونية"
              data-testid="deadlines-pagination"
              className="flex flex-wrap items-center justify-between gap-3 bg-white border border-[#E1E5DF] rounded-[9px] p-3"
            >
              <button
                type="button"
                data-testid="deadlines-prev-page"
                disabled={page <= 1 || isLoading}
                onClick={() => handlePageChange(page - 1)}
                className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                الصفحة السابقة
              </button>
              <span className="text-sm text-[#586B65] font-medium">
                صفحة {page} من {totalPages} — إجمالي {total}
              </span>
              <button
                type="button"
                data-testid="deadlines-next-page"
                disabled={page >= totalPages || isLoading}
                onClick={() => handlePageChange(page + 1)}
                className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                الصفحة التالية
              </button>
            </nav>
          )}
        </div>
      )}

      {/* Draft / Review & Confirm Modal */}
      {!lockedMatterId && (
        <Suspense fallback={null}>
          <DeadlinesCreateParamSync
            lockedMatterId={lockedMatterId}
            isReadOnly={isReadOnly}
            onCreateParamChange={handleCreateParamChange}
          />
        </Suspense>
      )}
      <AccessibleDialog
        isOpen={isDraftModalOpen}
        onClose={closeDraftModal}
        isSubmitting={isSubmittingDraftModal}
        hasPending={isFrozenDraftRetry}
        ariaLabelledBy="deadline-modal-title"
        initialFocusRef={hasStaleReviewConflict ? conflictPrimaryActionRef : titleInputRef}
        returnFocusRef={newDeadlineButtonRef}
        contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-xl p-[12px] sm:p-6 space-y-4 text-right [overflow-wrap:anywhere]"
      >
              <div className="flex items-center justify-between pb-3 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="deadline-modal-title" className="text-lg font-bold text-[#182E2A]">
                  {editingDeadline ? 'مراجعة واعتماد الموعد القانوني' : 'تسجيل موعد قانوني جديد'}
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  نموذج تسجيل ومراجعة واعتماد الموعد القانوني
                </AccessibleDialogDescription>
                <button
                  type="button"
                  onClick={closeDraftModal}
                  disabled={isSubmittingDraftModal}
                  aria-label="إغلاق النافذة"
                  className="p-2 text-[#586B65] hover:text-[#182E2A] rounded-[9px] min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>

              {draftSessionExpired && (
                <div role="alert" className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2">
                  <p className="font-bold">انتهت صلاحية الجلسة أو يلزم استكمال التحقق</p>
                  <a
                    href="/login"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-4 py-2 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    فتح تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                  </a>
                </div>
              )}

              {!editingDeadline && matterDraftConflictId && (
                <div
                  role="alert"
                  data-testid="deadline-matter-draft-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2"
                >
                  <p className="font-bold">
                    توجد مسودة موعد سابقة مرتبطة بملف آخر. تم الاحتفاظ بالمسودة دون استبدالها تلقائياً.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      data-testid="deadline-keep-previous-draft-btn"
                      onClick={() => {
                        setMatterDraftConflictId(null);
                        setCreateReturnTo(undefined);
                        requestAnimationFrame(() => {
                          document.getElementById('deadline-matter-select')?.focus();
                        });
                      }}
                      className="px-3 py-1.5 bg-white border border-amber-400 text-[#805C24] text-xs font-bold rounded-[9px] min-h-[44px]"
                    >
                      الاحتفاظ بالمسودة السابقة
                    </button>
                    <button
                      type="button"
                      data-testid="deadline-switch-requested-matter-btn"
                      disabled={isFrozenDraftRetry || isSubmittingDraftModal}
                      onClick={() => {
                        if (isFrozenDraftRetry || isSubmittingDraftModal) return;
                        editableCreateDraft.clear();
                        pendingDraftOpRef.current = undefined;
                        draftModalDraft.clear();
                        setIsFrozenDraftRetry(false);
                        setFrozenDraftKind(null);
                        setDraftSessionExpired(false);
                        setDraftFormError(null);
                        setTitle('');
                        setMatterId(matterDraftConflictId);
                        setProceedingId('');
                        setDueDate('');
                        setDueTime('');
                        setSource('');
                        setBasisNotes('');
                        setSourceDocumentId('');
                        setLawyerReviewed(false);
                        setMatterDraftConflictId(null);
                        requestAnimationFrame(() => {
                          document.getElementById('deadline-title-input')?.focus();
                        });
                      }}
                      className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      التبديل للملف المطلوب
                    </button>
                  </div>
                  {(isFrozenDraftRetry || isSubmittingDraftModal) && (
                    <p className="text-xs font-medium text-[#805C24]">
                      التبديل للملف المطلوب معطّل حالياً حتى تُحسم محاولة الحفظ المعلقة أو الجارية.
                    </p>
                  )}
                </div>
              )}

              {!editingDeadline &&
                !lockedMatterId &&
                requestedMatterId &&
                !requestedMatterIsAvailable &&
                !isResolvingRequestedMatter && (
                  <div
                    role="alert"
                    data-testid="deadline-matter-unavailable-banner"
                    className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2"
                  >
                    <p className="font-bold">
                      ملف القضية المطلوب غير متاح أو مؤرشف ولا يمكن تسجيل موعد قانوني مرتبط به حالياً.
                    </p>
                    {safeCreateReturnHref && (
                      <Link
                        href={safeCreateReturnHref}
                        className="inline-flex items-center px-3 py-1.5 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px]"
                      >
                        العودة للمصدر
                      </Link>
                    )}
                  </div>
                )}

              {(hasStaleReviewConflict || draftConflictError) && (
                <div
                  role="alert"
                  data-testid="deadline-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-3"
                >
                  <p className="font-bold">
                    {draftConflictError ??
                      buildReviewConflictMessage(
                        staleConflictReason ?? 'version_mismatch',
                        conflictServerRecord
                      )}
                  </p>

                  {hasStaleReviewConflict && (
                    <>
                      <div
                        data-testid="deadline-conflict-comparison"
                        className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs"
                      >
                        <div className="p-2.5 bg-white border border-amber-200 rounded-[9px] space-y-1 text-[#182E2A]">
                          <p className="font-bold text-[#15594B]">
                            أحدث بيانات محفوظة
                          </p>
                          {conflictServerRecord ? (
                            <>
                              <p>
                                النسخة: <bdi dir="ltr">{conflictServerRecord.version}</bdi> — الحالة:{' '}
                                {DEADLINE_STATUS_LABELS[conflictServerRecord.status]}
                              </p>
                              <p className="[overflow-wrap:anywhere]">
                                <strong>العنوان:</strong> {conflictServerRecord.title}
                              </p>
                              <p>
                                <strong>التاريخ:</strong>{' '}
                                {conflictServerRecord.dueDate ? (
                                  <bdi dir="ltr">{conflictServerRecord.dueDate}</bdi>
                                ) : (
                                  'غير محدد'
                                )}
                                {conflictServerRecord.dueTime ? (
                                  <>
                                    {' '}
                                    (<bdi dir="ltr">{conflictServerRecord.dueTime}</bdi>)
                                  </>
                                ) : null}
                              </p>
                              {conflictServerRecord.source && (
                                <p className="[overflow-wrap:anywhere]">
                                  <strong>المصدر:</strong> {conflictServerRecord.source}
                                </p>
                              )}
                              {conflictServerRecord.basisNotes && (
                                <p className="[overflow-wrap:anywhere]">
                                  <strong>سند الاحتساب:</strong> {conflictServerRecord.basisNotes}
                                </p>
                              )}
                            </>
                          ) : (
                            <p className="text-[#586B65]">السجل غير متاح حالياً.</p>
                          )}
                        </div>

                        <div className="p-2.5 bg-white border border-amber-200 rounded-[9px] space-y-1 text-[#182E2A]">
                          <p className="font-bold text-[#805C24]">
                            تعديلاتك المحلية المحفوظة مؤقتاً
                          </p>
                          <p className="[overflow-wrap:anywhere]">
                            <strong>العنوان:</strong> {(preservedLocalDraft?.title ?? title) || '—'}
                          </p>
                          <p>
                            <strong>التاريخ:</strong>{' '}
                            {(preservedLocalDraft?.dueDate ?? dueDate) ? (
                              <bdi dir="ltr">{preservedLocalDraft?.dueDate ?? dueDate}</bdi>
                            ) : (
                              'غير محدد'
                            )}
                          </p>
                          <p className="[overflow-wrap:anywhere]">
                            <strong>الوقت </strong><bdi dir="ltr">{local?.dueTime || 'غير محدد'}</bdi>
                          </p>
                          <p className="[overflow-wrap:anywhere]">
                            <strong>المصدر </strong>{local?.source || 'غير محدد'}
                          </p>
                          {localProceeding && <p className="[overflow-wrap:anywhere]"><strong>القيد </strong>{localProceeding.label}</p>}
                          {localDocument && <p className="[overflow-wrap:anywhere]"><strong>المستند </strong>{localDocument.title}</p>}
                          <p className="[overflow-wrap:anywhere]">
                            <strong>سند الاحتساب:</strong>{' '}
                            {(preservedLocalDraft?.basisNotes ?? basisNotes) || '—'}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {canLoadLatestDraft && (
                          <button
                            ref={conflictPrimaryActionRef}
                            type="button"
                            data-testid="deadline-conflict-load-latest-button"
                            onClick={handleLoadLatestForReconciliation}
                            className="px-3 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                          >
                            تحميل أحدث نسخة للمتابعة
                          </button>
                        )}
                        <button
                          ref={!canLoadLatestDraft ? conflictPrimaryActionRef : undefined}
                          type="button"
                          data-testid="deadline-conflict-refresh-close-button"
                          onClick={() => {
                            closeDraftModal();
                            void refreshDeadlines();
                          }}
                          className="px-3 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] font-bold rounded-[9px] border border-amber-300 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          تحديث البيانات وإغلاق
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {!hasStaleReviewConflict && reconciliationReferenceDraft && (
                <div
                  data-testid="deadline-preserved-local-draft"
                  className="p-[12px] bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] text-xs text-[#182E2A] space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 font-bold text-[#15594B]">
                      مرجع تعديلاتك المحلية السابقة (غير مدموج تلقائياً)
                    </p>
                    <button
                      type="button"
                      onClick={() => setReconciliationReferenceDraft(null)}
                      className="px-2 py-1 text-xs font-semibold text-[#586B65] hover:text-[#182E2A] rounded-[9px] min-h-[36px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      إخفاء
                    </button>
                  </div>
                  {reconciliationReferenceDraft.title !== title &&
                    recoveryField('title', 'العنوان السابق', reconciliationReferenceDraft.title,
                      () => setTitle(reconciliationReferenceDraft.title))}
                  {reconciliationReferenceDraft.dueDate !== dueDate &&
                    recoveryField('date', 'التاريخ السابق', reconciliationReferenceDraft.dueDate,
                      () => setDueDate(reconciliationReferenceDraft.dueDate))}
                  {reconciliationReferenceDraft.dueTime !== dueTime &&
                    recoveryField('time', 'الوقت السابق', reconciliationReferenceDraft.dueTime,
                      () => setDueTime(reconciliationReferenceDraft.dueTime))}
                  {reconciliationReferenceDraft.source !== source &&
                    recoveryField('source', 'المصدر السابق', reconciliationReferenceDraft.source,
                      () => setSource(reconciliationReferenceDraft.source))}
                  {reconciliationReferenceDraft.proceedingId !== proceedingId &&
                    (!reconciliationReferenceDraft.proceedingId || localProceeding) &&
                    recoveryField('proceeding', 'القيد السابق', localProceeding?.label ?? '',
                      () => changeProceeding(reconciliationReferenceDraft.proceedingId))}
                  {canReadDocuments && reconciliationReferenceDraft.sourceDocumentId !== sourceDocumentId &&
                    (!reconciliationReferenceDraft.sourceDocumentId || localDocument) &&
                    recoveryField('document', 'المستند السابق', localDocument?.title ?? '',
                      localDocument && !isProceedingCompatible(localDocument)
                        ? undefined
                        : () => setSourceDocumentId(reconciliationReferenceDraft.sourceDocumentId))}
                  <p className="[overflow-wrap:anywhere]">
                    <strong>ملاحظاتك السابقة:</strong>{' '}
                    {reconciliationReferenceDraft.basisNotes || '—'}
                  </p>
                  {(reconciliationReferenceDraft.basisNotes || basisNotes) && (
                    <button
                      type="button"
                      data-testid="deadline-copy-local-notes-button"
                      disabled={isDraftFieldsDisabled}
                      onClick={() => {
                        setLawyerReviewed(false);
                        setBasisNotes(reconciliationReferenceDraft.basisNotes);
                        requestAnimationFrame(() => basisInputRef.current?.focus());
                      }}
                      className="px-3 py-1.5 bg-white hover:bg-[#E8F2ED] text-[#15594B] font-bold rounded-[9px] border border-[#206452]/30 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      {reconciliationReferenceDraft.basisNotes ? 'نسخ ملاحظاتي إلى سند الاحتساب' : 'استعادة الملاحظات الفارغة'}
                    </button>
                  )}
                </div>
              )}

              {draftFormError && (
                <div
                  role="alert"
                  data-testid="deadline-form-error"
                  className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C] font-semibold"
                >
                  {draftFormError}
                </div>
              )}

              <form onSubmit={(e) => e.preventDefault()} noValidate className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="deadline-title-input" className="block text-sm font-bold text-[#182E2A]">
                    وصف الإجراء / الموعد القانوني <span className="text-[#A4262C]">*</span>
                  </label>
                  <input
                    ref={titleInputRef}
                    id="deadline-title-input"
                    data-testid="deadline-title-input"
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    disabled={isDraftFieldsDisabled}
                    aria-invalid={Boolean(draftFieldErrors.title)}
                    aria-describedby={draftFieldErrors.title ? 'deadline-title-error' : undefined}
                    placeholder="مثال: آخر ميعاد لإيداع صحيفة الاستئناف"
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  />
                  {draftFieldErrors.title && (
                    <p id="deadline-title-error" className="text-xs text-[#A4262C] font-medium mt-1">
                      {draftFieldErrors.title}
                    </p>
                  )}
                </div>

                {pendingDraftLinks && (
                  <div role="status" className="space-y-1 text-sm font-medium">
                    {(matterFailed || docFailed) ? (
                      <p>
                        {matterFailed ? 'تعذر التحقق من ملف القضية.' : 'تعذر التحقق من المستند المرتبط.'}{' '}
                        <button type="button" className="underline min-h-[44px]" onClick={() => {
                          setMatterLookupFailure(null);
                          setDocLookupFailure(null);
                        }}>إعادة المحاولة</button>
                      </p>
                    ) : (pendingDraftResolveId || directDocResolveKey) && 'جارٍ التحقق من روابط الموعد…'}
                    {missingProceeding && (
                      <p>
                        القيد المرتبط غير متاح.{' '}
                        <button type="button" disabled={isDraftFieldsDisabled} className="underline min-h-[44px]"
                          onClick={() => changeProceeding('')}>إلغاء ربط القيد</button>
                      </p>
                    )}
                    {(incompatibleDocument || docFailed) && (
                      <p>
                        {incompatibleDocument && 'المستند غير متاح لهذا الموعد. '}
                        <button type="button" disabled={isDraftFieldsDisabled} className="underline min-h-[44px]"
                          onClick={() => setSourceDocumentId('')}>إلغاء ربط المستند</button>
                      </p>
                    )}
                  </div>
                )}

                {!lockedMatterId && (
                  <div className="space-y-1">
                    <label htmlFor="deadline-matter-select" className="block text-sm font-bold text-[#182E2A]">
                      ملف القضية <span className="text-[#A4262C]">*</span>
                    </label>
                    <SearchableRecordPicker<
                      SelectableMatterOptionDTO & { primaryClientName?: string | null; status?: string }
                    >
                      id="deadline-matter-select"
                      testId="deadline-matter-select"
                      endpoint="/api/pickers/matters?context=productivity"
                      label="ملف القضية"
                      value={matterId}
                      options={knownMatters}
                      initialTotal={initialMattersTotal}
                      required
                      allowEmpty
                      emptyLabel="— اختر ملف القضية —"
                      disabled={Boolean(editingDeadline) || isDraftFieldsDisabled}
                      ariaInvalid={Boolean(draftFieldErrors.matterId)}
                      ariaDescribedBy={draftFieldErrors.matterId ? 'deadline-matter-error' : undefined}
                      selectClassName="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                      searchPlaceholder="ابحث برقم الملف أو العنوان أو اسم الموكل..."
                      renderOptionLabel={(m) => `${m.fileCode} — ${m.title}`}
                      mapItem={(m) => ({
                        id: m.id,
                        code: m.fileCode,
                        label: m.title,
                        secondaryLabel: m.primaryClientName ?? undefined,
                        archived: m.status === 'ARCHIVED',
                      })}
                      onChangeValue={(nextId) => {
                        setMatterId(nextId);
                        setProceedingId('');
                        setSourceDocumentId('');
                      }}
                      onSelect={(item) => {
                        if (item) {
                          setExtraMattersById((prev) => ({ ...prev, [item.id]: item }));
                          setMatterId(item.id);
                        } else {
                          setMatterId('');
                        }
                        setProceedingId('');
                        setSourceDocumentId('');
                      }}
                      onAuthError={() => setDraftSessionExpired(true)}
                    />
                    {draftFieldErrors.matterId && (
                      <p id="deadline-matter-error" role="alert" className="text-xs text-[#A4262C] font-medium mt-1">
                        {draftFieldErrors.matterId}
                      </p>
                    )}
                  </div>
                )}

                {selectedMatterProceedings.length > 0 && (
                  <div className="space-y-1">
                    <label htmlFor="deadline-proceeding-select" className="block text-sm font-bold text-[#182E2A]">
                      القيد القضائي المرتبط (اختياري)
                    </label>
                    <select
                      id="deadline-proceeding-select"
                      data-testid="deadline-proceeding-select"
                      value={proceedingId}
                      onChange={(e) => {
                        changeProceeding(e.target.value);
                      }}
                      disabled={isDraftFieldsDisabled}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                    >
                      <option value="">غير مرتبط بقيد محدد</option>
                      {selectedMatterProceedings.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label htmlFor="deadline-date-input" className="block text-sm font-bold text-[#182E2A]">
                      التاريخ النهائي للموعد (مطلوب للاعتماد)
                    </label>
                    <ArabicDateField
                      ref={dateInputRef}
                      id="deadline-date-input"
                      dataTestId="deadline-date-input"
                      value={dueDate}
                      onChange={setDueDate}
                      onValidityChange={(isValid, err) => {
                        setDraftDateValidityError(isValid ? null : (err ?? 'تاريخ الموعد غير صالح.'));
                        if (isValid) {
                          setDraftFieldErrors((prev) => {
                            if (!prev.dueDate) return prev;
                            const next = { ...prev };
                            delete next.dueDate;
                            return next;
                          });
                        }
                      }}
                      showErrorTrigger={draftDateErrorTrigger}
                      disabled={isDraftFieldsDisabled}
                      ariaInvalid={Boolean(draftFieldErrors.dueDate)}
                      ariaDescribedBy={
                        draftFieldErrors.dueDate && draftFieldErrors.dueDate !== draftDateValidityError
                          ? 'deadline-date-error'
                          : undefined
                      }
                      inputClassName="border-[#7B909B]"
                    />
                    {draftFieldErrors.dueDate && draftFieldErrors.dueDate !== draftDateValidityError && (
                      <p id="deadline-date-error" role="alert" className="text-[0.875rem] text-[#A4262C] font-medium mt-1">
                        {draftFieldErrors.dueDate}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="deadline-time-input" className="block text-sm font-bold text-[#182E2A]">
                      الوقت (اختياري)
                    </label>
                    <input
                      id="deadline-time-input"
                      data-testid="deadline-time-input"
                      type="time"
                      dir="ltr"
                      value={dueTime}
                      onChange={(e) => setDueTime(e.target.value)}
                      disabled={isDraftFieldsDisabled}
                      aria-invalid={Boolean(draftFieldErrors.dueTime)}
                      aria-describedby={draftFieldErrors.dueTime ? 'deadline-time-error' : undefined}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                    />
                    {draftFieldErrors.dueTime && (
                      <p id="deadline-time-error" className="text-xs text-[#A4262C] font-medium mt-1">
                        {draftFieldErrors.dueTime}
                      </p>
                    )}
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="deadline-source-input" className="block text-sm font-bold text-[#182E2A]">
                    مصدر الموعد القانوني (مطلوب للاعتماد)
                  </label>
                  <input
                    ref={sourceInputRef}
                    id="deadline-source-input"
                    data-testid="deadline-source-input"
                    type="text"
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                    disabled={isDraftFieldsDisabled}
                    aria-invalid={Boolean(draftFieldErrors.source)}
                    aria-describedby={draftFieldErrors.source ? 'deadline-source-error' : undefined}
                    placeholder="مثال: إعلان الحكم الصادر بجلسة ... / مادة 227 مرافعات"
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  />
                  {draftFieldErrors.source && (
                    <p id="deadline-source-error" className="text-xs text-[#A4262C] font-medium mt-1">
                      {draftFieldErrors.source}
                    </p>
                  )}
                </div>

                {canReadDocuments && (
                  <div className="space-y-1">
                    <label htmlFor="deadline-source-document-select" className="block text-sm font-bold text-[#182E2A]">
                      المستند المصدري المرتبط (اختياري)
                    </label>
                    <SearchableRecordPicker<LinkableDocumentSummary & { archived?: boolean }>
                      id="deadline-source-document-select"
                      testId="deadline-source-document-select"
                      endpoint={
                        activeDocsMatterId
                          ? `/api/pickers/documents?matterId=${encodeURIComponent(activeDocsMatterId)}${proceedingId ? `&proceedingId=${encodeURIComponent(proceedingId)}` : ''}`
                          : '/api/pickers/documents'
                      }
                      label="المستند المصدري المرتبط"
                      value={sourceDocumentId}
                      options={availableSourceDocs}
                      initialTotal={activeDocsMatterId && !proceedingId ? docsTotalByMatter[activeDocsMatterId] : undefined}
                      pageSize={50}
                      allowEmpty
                      emptyLabel="بدون مستند مصدري مرتبط (اختياري)"
                      disabled={isDraftFieldsDisabled}
                      searchDisabled={!activeDocsMatterId}
                      ariaInvalid={Boolean(draftFieldErrors.sourceDocumentId)}
                      ariaDescribedBy={
                        draftFieldErrors.sourceDocumentId
                          ? 'deadline-source-document-error'
                          : docsLoadError
                          ? 'deadline-source-docs-error'
                          : undefined
                      }
                      selectClassName="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--diwan-focus-light)]"
                      searchPlaceholder="ابحث بعنوان المستند..."
                      renderOptionLabel={(doc) => {
                        const isArchivedPreserved =
                          doc.archived === true ||
                          (isExistingSourceDocMissingFromRaw && doc.id === existingSourceDoc?.id);
                        return `${doc.title} — ${DOCUMENT_TYPE_LABELS_AR[doc.documentType]}${isArchivedPreserved ? ' (مؤرشف)' : ''}`;
                      }}
                      mapItem={(doc) => ({
                        id: doc.id,
                        label: doc.title,
                        secondaryLabel: DOCUMENT_TYPE_LABELS_AR[doc.documentType],
                        archived:
                          doc.archived === true ||
                          (isExistingSourceDocMissingFromRaw && doc.id === existingSourceDoc?.id),
                      })}
                      onChangeValue={(nextId) => setSourceDocumentId(nextId)}
                      onSelect={(item) => {
                        if (item && activeDocsMatterId) {
                          setKnownDocsByMatter((prev) => ({
                            ...prev,
                            [activeDocsMatterId]: {
                              ...(prev[activeDocsMatterId] ?? {}),
                              [item.id]: item,
                            },
                          }));
                          setSourceDocumentId(item.id);
                        } else {
                          setSourceDocumentId('');
                        }
                      }}
                      onAuthError={() => setDraftSessionExpired(true)}
                    />
                    {draftFieldErrors.sourceDocumentId && (
                      <p
                        id="deadline-source-document-error"
                        className="text-xs text-[#A4262C] font-medium mt-1"
                      >
                        {draftFieldErrors.sourceDocumentId}
                      </p>
                    )}
                    {isLoadingMatterDocs && (
                      <p role="status" aria-live="polite" className="text-xs text-[#586B65]">
                        جارٍ تحميل مستندات الملف الجاهزة...
                      </p>
                    )}
                    {docsLoadError && (
                      <div
                        id="deadline-source-docs-error"
                        role="alert"
                        data-testid="deadline-source-docs-error"
                        className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-red-200 bg-red-50 px-3 py-2 text-xs text-[#A4262C]"
                      >
                        <span>{docsLoadError}</span>
                        <button
                          type="button"
                          data-testid="deadline-source-docs-retry"
                          onClick={() => {
                            if (!activeDocsMatterId) return;
                            setDocsLoadErrorByMatter((prev) => {
                              const next = { ...prev };
                              delete next[activeDocsMatterId];
                              return next;
                            });
                            setDocsFetchNonce((n) => n + 1);
                          }}
                          className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-semibold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          إعادة المحاولة
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-1">
                  <label htmlFor="deadline-basis-input" className="block text-sm font-bold text-[#182E2A]">
                    سند الاحتساب وملاحظات المراجعة (مطلوب للاعتماد)
                  </label>
                  <textarea
                    ref={basisInputRef}
                    id="deadline-basis-input"
                    data-testid="deadline-basis-input"
                    rows={3}
                    value={basisNotes}
                    onChange={(e) => setBasisNotes(e.target.value)}
                    disabled={isDraftFieldsDisabled}
                    aria-invalid={Boolean(draftFieldErrors.basisNotes)}
                    aria-describedby={draftFieldErrors.basisNotes ? 'deadline-basis-error' : undefined}
                    placeholder="مثال: 40 يوماً من تاريخ صدور الحكم الحضوري مضافاً إليها مسافة..."
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  />
                  {draftFieldErrors.basisNotes && (
                    <p id="deadline-basis-error" className="text-xs text-[#A4262C] font-medium mt-1">
                      {draftFieldErrors.basisNotes}
                    </p>
                  )}
                </div>

                <div className="p-3 bg-sky-50 border border-sky-200 rounded-[9px]">
                  <label className="flex items-center gap-3 cursor-pointer min-h-[44px]">
                    <input
                      ref={reviewCheckboxRef}
                      type="checkbox"
                      data-testid="deadline-review-checkbox"
                      checked={lawyerReviewed}
                      onChange={(e) => setLawyerReviewed(e.target.checked)}
                      disabled={isDraftFieldsDisabled}
                      aria-invalid={Boolean(draftFieldErrors.confirmationAccepted)}
                      aria-describedby={draftFieldErrors.confirmationAccepted ? 'deadline-review-error' : undefined}
                      className="w-5 h-5 text-[#15594B] rounded border-[#7B909B] focus:ring-[#15594B]"
                    />
                    <span className="text-sm font-bold text-[#182E2A]">
                      راجعت الموعد واعتمدته يدوياً بعد التحقق من أوراق الدعوى
                    </span>
                  </label>
                  {draftFieldErrors.confirmationAccepted && (
                    <p id="deadline-review-error" className="text-xs text-[#A4262C] font-medium mt-1">
                      {draftFieldErrors.confirmationAccepted}
                    </p>
                  )}
                </div>

                {(() => {
                  const isFrozenDraftSaveOp =
                    isFrozenDraftRetry &&
                    (frozenDraftKind === 'createDraft' || frozenDraftKind === 'updateDraft');
                  const isFrozenConfirmOp = isFrozenDraftRetry && !isFrozenDraftSaveOp;
                  return (
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-[#E8F2ED]">
                      {isFrozenDraftRetry && !isSubmittingDraftModal && (
                        <button
                          type="button"
                          onClick={() => {
                            pendingDraftOpRef.current = undefined;
                            draftModalDraft.clear();
                            setIsFrozenDraftRetry(false);
                            setFrozenDraftKind(null);
                            setDraftSessionExpired(false);
                            setDraftFormError(null);
                            setDraftFieldErrors({});
                          }}
                          data-testid="deadline-draft-start-new-button"
                          className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          بدء طلب جديد
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={closeDraftModal}
                        disabled={isSubmittingDraftModal}
                        className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        إلغاء
                      </button>
                      {!isFrozenConfirmOp && (
                        <button
                          type="button"
                          data-testid="save-deadline-draft-button"
                          data-modal-retry={isFrozenDraftSaveOp ? 'true' : undefined}
                          disabled={isSubmittingDraftModal || pendingDraftLinks || hasStaleReviewConflict}
                          onClick={handleSaveDraft}
                          className="px-4 py-2 bg-amber-100 hover:bg-amber-200 text-[#805C24] text-sm font-bold rounded-[9px] border border-amber-300 min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                        >
                          {isSubmittingDraftModal
                            ? 'جارٍ الحفظ...'
                            : isFrozenDraftSaveOp
                            ? 'إعادة المحاولة بنفس الطلب'
                            : 'حفظ كمسودة تحتاج مراجعة'}
                        </button>
                      )}
                      {!isFrozenDraftSaveOp && (
                        <button
                          type="button"
                          data-testid="confirm-deadline-button"
                          data-modal-retry={isFrozenConfirmOp ? 'true' : undefined}
                          disabled={isSubmittingDraftModal || pendingDraftLinks || hasStaleReviewConflict}
                          onClick={handleConfirmDeadline}
                          className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                        >
                          {isSubmittingDraftModal
                            ? 'جارٍ الاعتماد...'
                            : isFrozenConfirmOp
                            ? 'إعادة المحاولة بنفس الطلب'
                            : 'راجعت الموعد واعتمدته'}
                        </button>
                      )}
                    </div>
                  );
                })()}
              </form>
      </AccessibleDialog>

      {/* Change Date Modal */}
      {changeDateTarget && (
        <AccessibleDialog
          isOpen
          onClose={closeChangeDateModal}
          isSubmitting={isSubmittingDateChange}
          hasPending={isFrozenDateRetry}
          ariaLabelledBy="change-deadline-date-title"
          initialFocusRef={changeDateInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-md p-6 space-y-4 text-right"
        >
              <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="change-deadline-date-title" className="text-lg font-bold text-[#182E2A]">
                  تعديل تاريخ الموعد القانوني
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  تعديل تاريخ الموعد القانوني مع توثيق السبب
                </AccessibleDialogDescription>
                <button
                  type="button"
                  onClick={closeChangeDateModal}
                  disabled={isSubmittingDateChange}
                  aria-label="إغلاق النافذة"
                  className="p-2 text-[#586B65] hover:text-[#182E2A] rounded-[9px] min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>

              {changeDateTarget.status === 'CONFIRMED' && (
                <div className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24]">
                  تغيير تاريخ الموعد المؤكد سيعيده تلقائياً إلى <strong>«مسودة تحتاج مراجعة»</strong> ويلغي الاعتماد والتذكيرات السابقة لحين إعادة الاعتماد.
                </div>
              )}

              {dateChangeSessionExpired && (
                <div role="alert" className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2">
                  <p className="font-bold">انتهت صلاحية الجلسة أو يلزم التحقق</p>
                  <a
                    href="/login"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-4 py-2 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    فتح تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                  </a>
                </div>
              )}

              {dateChangeConflict && (
                <div
                  role="alert"
                  data-testid="deadline-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] flex flex-col gap-2"
                >
                  <span>{dateChangeConflict}</span>
                  <button
                    type="button"
                    onClick={() => {
                      closeChangeDateModal();
                      void refreshDeadlines();
                    }}
                    className="px-3 py-2 bg-[#15594B] text-white font-bold rounded-[9px] min-h-[44px] self-start focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    تحديث البيانات
                  </button>
                </div>
              )}

              {dateChangeError && (
                <div
                  id="deadline-date-change-error"
                  role="alert"
                  data-testid="deadline-form-error"
                  className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C] font-semibold"
                >
                  {dateChangeError}
                </div>
              )}

              <form onSubmit={handleSubmitDateChange} noValidate className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label htmlFor="change-dl-date" className="block text-sm font-bold text-[#182E2A]">
                      التاريخ الجديد
                    </label>
                    <ArabicDateField
                      ref={changeDateInputRef}
                      id="change-dl-date"
                      dataTestId="deadline-date-input"
                      value={newDueDate}
                      onChange={setNewDueDate}
                      disabled={isSubmittingDateChange || isFrozenDateRetry}
                      ariaInvalid={dateChangeErrorField === 'dueDate'}
                      ariaDescribedBy={dateChangeErrorField === 'dueDate' ? 'deadline-date-change-error' : undefined}
                      inputClassName="border-[#7B909B]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="change-dl-time" className="block text-sm font-bold text-[#182E2A]">
                      الوقت (اختياري)
                    </label>
                    <input
                      id="change-dl-time"
                      data-testid="deadline-time-input"
                      type="time"
                      dir="ltr"
                      value={newDueTime}
                      onChange={(e) => setNewDueTime(e.target.value)}
                      disabled={isSubmittingDateChange || isFrozenDateRetry}
                      aria-invalid={dateChangeErrorField === 'dueTime'}
                      aria-describedby={dateChangeErrorField === 'dueTime' ? 'deadline-date-change-error' : undefined}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="deadline-date-change-reason-input" className="block text-sm font-bold text-[#182E2A]">
                    سبب تعديل التاريخ {changeDateTarget.status === 'CONFIRMED' && <span className="text-[#A4262C]">*</span>}
                  </label>
                  <textarea
                    ref={changeReasonInputRef}
                    id="deadline-date-change-reason-input"
                    data-testid="deadline-date-change-reason-input"
                    rows={3}
                    value={dateChangeReason}
                    onChange={(e) => setDateChangeReason(e.target.value)}
                    disabled={isSubmittingDateChange || isFrozenDateRetry}
                    aria-invalid={dateChangeErrorField === 'reason'}
                    aria-describedby={dateChangeErrorField === 'reason' ? 'deadline-date-change-error' : undefined}
                    placeholder="اكتب سبب تعديل التاريخ..."
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  {isFrozenDateRetry && !isSubmittingDateChange && (
                    <button
                      type="button"
                      onClick={() => {
                        pendingDateOpRef.current = undefined;
                        changeDateDraft.clear();
                        setIsFrozenDateRetry(false);
                        setDateChangeSessionExpired(false);
                        setDateChangeError(null);
                        setDateChangeErrorField(null);
                      }}
                      data-testid="deadline-date-start-new-button"
                      className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      بدء طلب جديد
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeChangeDateModal}
                    disabled={isSubmittingDateChange}
                    className="px-4 py-2 bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    data-testid="save-deadline-date-change-button"
                    disabled={isSubmittingDateChange}
                    className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                  >
                    {isSubmittingDateChange
                      ? 'جارٍ الحفظ...'
                      : isFrozenDateRetry
                      ? 'إعادة المحاولة بنفس الطلب'
                      : 'حفظ تعديل التاريخ'}
                  </button>
                </div>
              </form>
        </AccessibleDialog>
      )}

      {/* Complete Deadline Modal */}
      {completeTarget && (
        <AccessibleDialog
          isOpen
          onClose={closeCompleteModal}
          isSubmitting={isSubmittingComplete}
          hasPending={isFrozenCompleteRetry}
          ariaLabelledBy="complete-deadline-title"
          initialFocusRef={completionNotesInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-md p-6 space-y-4 text-right"
        >
              <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="complete-deadline-title" className="text-lg font-bold text-[#182E2A]">
                  <span aria-hidden="true">✓</span> تسجيل تمام تنفيذ الموعد القانوني
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  توثيق إتمام تنفيذ الموعد القانوني
                </AccessibleDialogDescription>
                <button
                  type="button"
                  onClick={closeCompleteModal}
                  disabled={isSubmittingComplete}
                  aria-label="إغلاق النافذة"
                  className="p-2 text-[#586B65] hover:text-[#182E2A] rounded-[9px] min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>

              <p className="text-sm text-[#586B65]">
                الموعد: <strong className="text-[#182E2A]">{completeTarget.title}</strong>
              </p>

              {completeSessionExpired && (
                <div role="alert" className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2">
                  <p className="font-bold">انتهت صلاحية الجلسة أو يلزم التحقق</p>
                  <a
                    href="/login"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-4 py-2 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    فتح تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                  </a>
                </div>
              )}

              {completeConflict && (
                <div
                  role="alert"
                  data-testid="deadline-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] flex flex-col gap-2"
                >
                  <span>{completeConflict}</span>
                  <button
                    type="button"
                    onClick={() => {
                      closeCompleteModal();
                      void refreshDeadlines();
                    }}
                    className="px-3 py-2 bg-[#15594B] text-white font-bold rounded-[9px] min-h-[44px] self-start focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    تحديث البيانات
                  </button>
                </div>
              )}

              {completeError && (
                <div
                  id="deadline-completion-error"
                  role="alert"
                  data-testid="deadline-completion-error"
                  className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C] font-semibold"
                >
                  {completeError}
                </div>
              )}

              <form onSubmit={handleSubmitComplete} noValidate className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="deadline-completion-date-input" className="block text-sm font-bold text-[#182E2A]">
                    تاريخ التنفيذ الفعلي <span className="text-[#A4262C]">*</span>
                  </label>
                  <ArabicDateField
                    ref={completionDateInputRef}
                    id="deadline-completion-date-input"
                    dataTestId="deadline-completion-date-input"
                    value={completionDate}
                    onChange={setCompletionDate}
                    disabled={isSubmittingComplete || isFrozenCompleteRetry}
                    ariaInvalid={completeErrorField === 'completionDate'}
                    ariaDescribedBy={completeErrorField === 'completionDate' ? 'deadline-completion-error' : undefined}
                    inputClassName="border-[#7B909B]"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="deadline-completion-notes-input" className="block text-sm font-bold text-[#182E2A]">
                    وصف ما تم تنفيذه <span className="text-[#A4262C]">*</span>
                  </label>
                  <textarea
                    ref={completionNotesInputRef}
                    id="deadline-completion-notes-input"
                    data-testid="deadline-completion-notes-input"
                    rows={3}
                    value={completionNotes}
                    onChange={(e) => setCompletionNotes(e.target.value)}
                    disabled={isSubmittingComplete || isFrozenCompleteRetry}
                    aria-invalid={completeErrorField === 'completionNotes'}
                    aria-describedby={completeErrorField === 'completionNotes' ? 'deadline-completion-error' : undefined}
                    placeholder="مثال: تم إيداع صحيفة الاستئناف بقلم المحكمة برقم ..."
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  {isFrozenCompleteRetry && !isSubmittingComplete && (
                    <button
                      type="button"
                      onClick={() => {
                        pendingCompleteOpRef.current = undefined;
                        completeDraft.clear();
                        setIsFrozenCompleteRetry(false);
                        setCompleteSessionExpired(false);
                        setCompleteError(null);
                        setCompleteErrorField(null);
                      }}
                      data-testid="deadline-complete-start-new-button"
                      className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      بدء طلب جديد
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeCompleteModal}
                    disabled={isSubmittingComplete}
                    className="px-4 py-2 bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    data-testid="deadline-completion-submit-button"
                    disabled={isSubmittingComplete}
                    className="px-5 py-2 bg-[#206452] hover:bg-[#114D38] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#206452] focus-visible:ring-offset-2"
                  >
                    {isSubmittingComplete
                      ? 'جارٍ الحفظ...'
                      : isFrozenCompleteRetry
                      ? 'إعادة المحاولة بنفس الطلب'
                      : 'توثيق تمام الإجراء'}
                  </button>
                </div>
              </form>
        </AccessibleDialog>
      )}

      {/* Cancel Deadline Modal */}
      {cancelTarget && (
        <AccessibleDialog
          isOpen
          onClose={closeCancelModal}
          isSubmitting={isSubmittingCancel}
          hasPending={Boolean(frozenCancelRequest)}
          ariaLabelledBy="cancel-deadline-title"
          initialFocusRef={cancelReasonInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-md p-6 space-y-4 text-right"
        >
              <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="cancel-deadline-title" className="text-lg font-bold text-[#182E2A]">
                  إلغاء الموعد القانوني
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  إلغاء الموعد القانوني وتوثيق سبب الإلغاء
                </AccessibleDialogDescription>
                <button
                  type="button"
                  onClick={closeCancelModal}
                  disabled={isSubmittingCancel}
                  aria-label="إغلاق النافذة"
                  className="p-2 text-[#586B65] hover:text-[#182E2A] rounded-[9px] min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>

              <p className="text-sm text-[#586B65]">
                إلغاء الموعد: <strong className="text-[#182E2A]">{cancelTarget.title}</strong>
              </p>

              {cancelSessionExpired && (
                <div role="alert" className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2">
                  <p className="font-bold">انتهت صلاحية الجلسة أو يلزم التحقق</p>
                  <a
                    href="/login"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-4 py-2 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    فتح تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                  </a>
                </div>
              )}

              {cancelConflict && (
                <div
                  role="alert"
                  data-testid="deadline-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] flex flex-col gap-2"
                >
                  <span>{cancelConflict}</span>
                  <button
                    type="button"
                    onClick={() => {
                      closeCancelModal();
                      void refreshDeadlines();
                    }}
                    className="px-3 py-2 bg-[#15594B] text-white font-bold rounded-[9px] min-h-[44px] self-start focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    تحديث البيانات
                  </button>
                </div>
              )}

              {cancelError && (
                <div id="deadline-cancel-error" role="alert" data-testid="deadline-form-error" className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C]">
                  {cancelError}
                </div>
              )}

              <form onSubmit={handleConfirmCancelDeadline} noValidate className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="deadline-cancel-reason-input" className="block text-sm font-bold text-[#182E2A]">
                    سبب الإلغاء <span className="text-[#A4262C]">*</span>
                  </label>
                  <textarea
                    ref={cancelReasonInputRef}
                    id="deadline-cancel-reason-input"
                    data-testid="deadline-cancel-reason-input"
                    rows={3}
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    disabled={isSubmittingCancel || Boolean(frozenCancelRequest)}
                    aria-invalid={Boolean(cancelError)}
                    aria-describedby={cancelError ? 'deadline-cancel-error' : undefined}
                    placeholder="اكتب سبب إلغاء الموعد القانوني..."
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  {frozenCancelRequest && !isSubmittingCancel && (
                    <button
                      type="button"
                      onClick={() => {
                        setFrozenCancelRequest(null);
                        setCancelSessionExpired(false);
                        setCancelError(null);
                        setCancelConflict(null);
                      }}
                      data-testid="deadline-cancel-start-new-button"
                      className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      بدء طلب جديد
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeCancelModal}
                    disabled={isSubmittingCancel}
                    className="px-4 py-2 bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    رجوع
                  </button>
                  <button
                    type="submit"
                    data-testid="confirm-cancel-deadline-button"
                    disabled={isSubmittingCancel}
                    className="px-5 py-2 bg-[#A4262C] hover:bg-[#881D22] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] focus-visible:ring-offset-2"
                  >
                    {isSubmittingCancel
                      ? 'جارٍ الإلغاء...'
                      : frozenCancelRequest
                      ? 'إعادة المحاولة بنفس الطلب'
                      : 'تأكيد إلغاء الموعد'}
                  </button>
                </div>
              </form>
        </AccessibleDialog>
      )}
    </div>
  );
}
