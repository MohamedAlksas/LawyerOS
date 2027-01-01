'use client';

import { RecoveryControl } from '@/components/recovery/control';
import { LocalizedApiError, toLocalizedErrorMessage } from '@/lib/localized-error';

import React, { Suspense, useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  createTaskAction,
  updateTaskAction,
  completeTaskAction,
  reopenTaskAction,
  cancelTaskAction,
} from '@/modules/productivity/productivity-actions';
import type {
  ActionResult,
  CreateTaskInput,
  SelectableMatterOptionDTO,
  TaskFilterMode,
  TaskItemDTO,
  TaskListPageDTO,
  TaskPriority,
  TaskTabCountsDTO,
  UpdateTaskInput,
} from '@/modules/productivity/productivity-types';
import { formatCairoDateArabic } from '@/lib/cairo-date';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';
import {
  SearchableRecordPicker,
  fetchPickerRecordById,
} from '@/components/ui/searchable-record-picker';
import type { ProductivityMatterPickerItemDTO } from '@/modules/pickers/picker-types';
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
import { DiwanCheckmark } from '@/components/diwan-motion';
import {
  TASK_PRIORITY_CLASSES,
  TASK_PRIORITY_LABELS,
  TASK_STATUS_CLASSES,
  TASK_STATUS_LABELS,
  isUncertainMutationOutcome,
  renderArabicTimeLabel,
} from './productivity-ui-types';

interface TasksViewProps {
  actorId: string;
  initialTasks: TaskItemDTO[];
  initialTasksMeta?: Omit<TaskListPageDTO, 'items'>;
  initialFilterMode?: TaskFilterMode;
  initialCreateOpen?: boolean;
  initialMatterId?: string;
  initialReturnTo?: string;
  selectableMatters: SelectableMatterOptionDTO[];
  initialMattersTotal?: number;
  initialRequestedMatter?: ProductivityMatterPickerItemDTO | null;
  initialRequestedMatterResolved?: boolean;
  initialError?: string;
  lockedMatterId?: string;
  lockedMatterProceedings?: Array<{ id: string; label: string; courtId: string; courtName: string }>;
  isReadOnly?: boolean;
  onDataChanged?: () => void;
}

function computeFallbackTaskCounts(list: TaskItemDTO[]): TaskTabCountsDTO {
  return {
    all: list.length,
    active: list.filter((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS').length,
    overdue: list.filter((t) => t.isOverdue).length,
    undated: list.filter((t) => (t.status === 'OPEN' || t.status === 'IN_PROGRESS') && !t.dueDate).length,
    done: list.filter((t) => t.status === 'DONE').length,
  };
}

function parseTasksQueryFromSearch(search: string): { filterMode: TaskFilterMode; page: number } {
  const sp = new URLSearchParams(search);
  const rawFilter = sp.get('filter')?.toUpperCase();
  const filterMode: TaskFilterMode =
    rawFilter === 'ACTIVE' || rawFilter === 'OVERDUE' || rawFilter === 'UNDATED' || rawFilter === 'DONE'
      ? rawFilter
      : 'ALL';
  const rawPage = Number.parseInt(sp.get('page') ?? '1', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  return { filterMode, page };
}

function TasksCreateParamSync({
  lockedMatterId,
  onCreateParamChange,
}: {
  lockedMatterId?: string;
  onCreateParamChange: (params: {
    wantsCreate: boolean;
    requestedMatterId?: string;
    requestedReturnTo?: string;
  }) => void;
}) {
  const searchParams = useSearchParams();
  const wantsCreate = !lockedMatterId && searchParams.get('create') === '1';
  const rawMatterId = !lockedMatterId ? searchParams.get('matterId')?.trim() || '' : '';
  const requestedMatterId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawMatterId)
    ? rawMatterId
    : undefined;
  const rawReturnTo = !lockedMatterId ? searchParams.get('returnTo') : null;
  const requestedReturnTo = rawReturnTo
    ? sanitizeContextualReturnTo(rawReturnTo, '/tasks', requestedMatterId)
    : undefined;

  useEffect(() => {
    onCreateParamChange({ wantsCreate, requestedMatterId, requestedReturnTo });
  }, [wantsCreate, requestedMatterId, requestedReturnTo, onCreateParamChange]);

  return null;
}

export function TasksView({
  actorId,
  initialTasks,
  initialTasksMeta,
  initialFilterMode = 'ALL',
  initialCreateOpen = false,
  initialMatterId,
  initialReturnTo,
  selectableMatters,
  initialMattersTotal,
  initialRequestedMatter,
  initialRequestedMatterResolved,
  initialError,
  lockedMatterId,
  lockedMatterProceedings,
  isReadOnly = false,
  onDataChanged,
}: TasksViewProps) {
  const router = useRouter();
  const pathname = usePathname();
  const canLeavePage = useCanLeavePage();
  const { setPendingReturnFocus } = useQuickAddContext();
  const scopePath = lockedMatterId ? `/matters/${lockedMatterId}` : '/tasks';
  const createDraft = useFormDraft<CreateTaskInput>(`${actorId}:create-task:${lockedMatterId ?? 'all'}`, scopePath);

  const [tasks, setTasks] = useState<TaskItemDTO[]>(initialTasks);
  const [filterMode, setFilterMode] = useState<TaskFilterMode>(initialFilterMode);
  const [page, setPage] = useState<number>(initialTasksMeta?.page ?? 1);
  const filterModeRef = useRef<TaskFilterMode>(filterMode);
  const pageRef = useRef<number>(page);
  useEffect(() => {
    filterModeRef.current = filterMode;
    pageRef.current = page;
  }, [filterMode, page]);
  const [total, setTotal] = useState<number>(initialTasksMeta?.total ?? initialTasks.length);
  const [totalPages, setTotalPages] = useState<number>(initialTasksMeta?.totalPages ?? 1);
  const [counts, setCounts] = useState<TaskTabCountsDTO>(
    () => initialTasksMeta?.counts ?? computeFallbackTaskCounts(initialTasks)
  );
  const prevInitialTasksRef = useRef(initialTasks);
  useEffect(() => {
    if (initialTasks !== prevInitialTasksRef.current) {
      prevInitialTasksRef.current = initialTasks;
      setTasks(initialTasks);
      setTotal(initialTasksMeta?.total ?? initialTasks.length);
      setTotalPages(initialTasksMeta?.totalPages ?? 1);
      setCounts(initialTasksMeta?.counts ?? computeFallbackTaskCounts(initialTasks));
    }
  }, [initialTasks, initialTasksMeta]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);

  // Create / Edit Modal State
  const [isCreateOpen, setIsCreateOpen] = useState(
    () => Boolean(createDraft.restored) || (!lockedMatterId && Boolean(initialCreateOpen)),
  );
  const [isCreateRequestedByUrl, setIsCreateRequestedByUrl] = useState(
    () => !lockedMatterId && Boolean(initialCreateOpen),
  );
  const [requestedMatterId, setRequestedMatterId] = useState<string | undefined>(
    !lockedMatterId && initialCreateOpen ? initialMatterId : undefined
  );
  const [createReturnTo, setCreateReturnTo] = useState<string | undefined>(
    !lockedMatterId && initialCreateOpen ? initialReturnTo : undefined
  );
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

  const [dismissedUnavailableMatterBlock, setDismissedUnavailableMatterBlock] = useState(false);
  const [matterDraftConflictId, setMatterDraftConflictId] = useState<string | null>(() => {
    if (
      !lockedMatterId &&
      initialCreateOpen &&
      initialMatterId &&
      createDraft.restored &&
      createDraft.restored.matterId !== initialMatterId &&
      (selectableMatters.some((m) => m.id === initialMatterId) ||
        initialRequestedMatter?.id === initialMatterId)
    ) {
      return initialMatterId;
    }
    return null;
  });

  const effectiveCreateOpen = isCreateOpen || (!lockedMatterId && isCreateRequestedByUrl);

  const clearCreateQueryParam = () => {
    if (lockedMatterId) return;
    setIsCreateRequestedByUrl(false);
    setRequestedMatterId(undefined);
    setMatterDraftConflictId(null);
    setDismissedUnavailableMatterBlock(false);
    if (typeof window === 'undefined') return;
    const nextParams = new URLSearchParams(window.location.search);
    if (nextParams.get('create') !== '1' && !nextParams.has('matterId') && !nextParams.has('returnTo')) {
      return;
    }
    nextParams.delete('create');
    nextParams.delete('matterId');
    nextParams.delete('returnTo');
    const nextQuery = nextParams.toString();
    router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, { scroll: false });
  };
  const [editingTask, setEditingTask] = useState<TaskItemDTO | null>(null);
  const requestedMatterIsAvailable = Boolean(
    requestedMatterId && knownMatters.some((m) => m.id === requestedMatterId)
  );
  const isResolvingRequestedMatter = Boolean(
    !lockedMatterId &&
      !editingTask &&
      requestedMatterId &&
      !requestedMatterIsAvailable &&
      !resolvedMissingMatterIds[requestedMatterId]
  );
  const showUnavailableMatterWarning = Boolean(
    !lockedMatterId &&
      !editingTask &&
      requestedMatterId &&
      !requestedMatterIsAvailable &&
      !isResolvingRequestedMatter &&
      !dismissedUnavailableMatterBlock
  );
  const safeCreateReturnHref =
    !editingTask && !lockedMatterId
      ? (sanitizeContextualReturnTo(createReturnTo, '/tasks', requestedMatterId) ?? null)
      : null;
  const contextualBaselineMatterId =
    lockedMatterId ??
    (!editingTask && requestedMatterId && requestedMatterIsAvailable ? requestedMatterId : '');
  const [title, setTitle] = useState(createDraft.restored?.title ?? '');
  const [details, setDetails] = useState(createDraft.restored?.details ?? '');
  const [dueDate, setDueDate] = useState(createDraft.restored?.dueDate ?? '');
  const [dueTime, setDueTime] = useState(createDraft.restored?.dueTime ?? '');
  const [priority, setPriority] = useState<TaskPriority>(createDraft.restored?.priority ?? 'NORMAL');
  const [editStatus, setEditStatus] = useState<'OPEN' | 'IN_PROGRESS'>('OPEN');
  const [matterId, setMatterId] = useState(() => {
    if (lockedMatterId) return lockedMatterId;
    if (createDraft.restored?.matterId) return createDraft.restored.matterId;
    if (
      initialCreateOpen &&
      initialMatterId &&
      !createDraft.restored &&
      (selectableMatters.some((m) => m.id === initialMatterId) ||
        initialRequestedMatter?.id === initialMatterId)
    ) {
      return initialMatterId;
    }
    return '';
  });
  const [proceedingId, setProceedingId] = useState(createDraft.restored?.proceedingId ?? '');
  const [isSubmittingCreate, setIsSubmittingCreate] = useState(false);
  const [isFrozenCreateRetry, setIsFrozenCreateRetry] = useState(Boolean(createDraft.restored));
  const [frozenUpdateTaskId, setFrozenUpdateTaskId] = useState<string | null>(null);
  const [createSessionExpired, setCreateSessionExpired] = useState(false);
  const [updateSessionExpired, setUpdateSessionExpired] = useState(false);
  const [createError, setCreateError] = useState<string | null>(
    createDraft.restored ? 'تعذّر تأكيد حفظ المهمة. أعد المحاولة بنفس الطلب.' : null
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const pendingCreateRef = useRef<CreateTaskInput | undefined>(createDraft.restored);
  const handleCreateParamChange = useCallback(
    (next: { wantsCreate: boolean; requestedMatterId?: string; requestedReturnTo?: string }) => {
      setIsCreateRequestedByUrl(next.wantsCreate);
      if (!next.wantsCreate || lockedMatterId) {
        return;
      }
      setCreateReturnTo(next.requestedReturnTo);
      if (next.requestedMatterId) {
        setRequestedMatterId(next.requestedMatterId);
        setDismissedUnavailableMatterBlock(false);
        const isAvailable = knownMatters.some((m) => m.id === next.requestedMatterId);
        if (isAvailable) {
          if (pendingCreateRef.current && pendingCreateRef.current.matterId !== next.requestedMatterId) {
            setMatterDraftConflictId(next.requestedMatterId);
          } else if (!pendingCreateRef.current) {
            setMatterDraftConflictId(null);
            setMatterId((prev) => (prev ? prev : next.requestedMatterId!));
          }
        }
      }
    },
    [lockedMatterId, knownMatters]
  );

  useEffect(() => {
    if (
      lockedMatterId ||
      editingTask ||
      !requestedMatterId ||
      requestedMatterIsAvailable ||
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
        if (result.authExpired) {
          setCreateSessionExpired(true);
        }
        setResolvedMissingMatterIds((prev) => ({ ...prev, [requestedMatterId]: true }));
        return;
      }
      if (!result.item) {
        setResolvedMissingMatterIds((prev) => ({ ...prev, [requestedMatterId]: true }));
        return;
      }
      const resolved = result.item;
      setExtraMattersById((prev) => ({ ...prev, [resolved.id]: resolved }));
      if (pendingCreateRef.current && pendingCreateRef.current.matterId !== resolved.id) {
        setMatterDraftConflictId(resolved.id);
      } else if (!pendingCreateRef.current) {
        setMatterDraftConflictId(null);
        setMatterId((prev) => (prev ? prev : resolved.id));
      }
    });
    return () => controller.abort();
  }, [lockedMatterId, editingTask, requestedMatterId, requestedMatterIsAvailable, resolvedMissingMatterIds]);
  const pendingUpdateRef = useRef<UpdateTaskInput | undefined>(undefined);
  const submitCreateOrUpdateRef = useRef(false);
  const mutatingTaskRef = useRef(false);
  const submitCancelRef = useRef(false);
  const isEditingFrozen = Boolean(editingTask && frozenUpdateTaskId === editingTask.id);
  const isCurrentModalFrozen = editingTask ? isEditingFrozen : isFrozenCreateRetry;
  const currentSessionExpired = editingTask ? (isEditingFrozen && updateSessionExpired) : createSessionExpired;
  const currentFormError = editingTask ? updateError : createError;

  // Per-task mutation pending/retry state (in-memory only)
  const [mutatingTaskId, setMutatingTaskId] = useState<string | null>(null);
  const [justCompletedTaskIds, setJustCompletedTaskIds] = useState<Set<string>>(() => new Set());
  const [uncertainCompleteTaskIds, setUncertainCompleteTaskIds] = useState<string[]>([]);
  const pendingTaskKeysRef = useRef<Map<string, string>>(new Map());
  const [cancelTarget, setCancelTarget] = useState<TaskItemDTO | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelSessionExpired, setCancelSessionExpired] = useState(false);
  const [frozenCancelRequest, setFrozenCancelRequest] = useState<{
    taskId: string;
    expectedVersion: number;
    reason: string | null;
    idempotencyKey: string;
  } | null>(null);
  const [isSubmittingCancel, setIsSubmittingCancel] = useState(false);
  const isCancelFrozen = Boolean(cancelTarget && frozenCancelRequest?.taskId === cancelTarget.id);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const dueDateInputRef = useRef<HTMLInputElement>(null);
  const cancelReasonInputRef = useRef<HTMLTextAreaElement>(null);

  const isTaskModalDirty = editingTask
    ? title !== editingTask.title ||
      details !== (editingTask.details ?? '') ||
      dueDate !== (editingTask.dueDate ?? '') ||
      dueTime !== (editingTask.dueTime ?? '') ||
      priority !== editingTask.priority ||
      editStatus !== (editingTask.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN')
    : Boolean(
        title ||
          details ||
          dueDate ||
          dueTime ||
          priority !== 'NORMAL' ||
          matterId !== contextualBaselineMatterId ||
          proceedingId
      );

  const createDirty =
    isFrozenCreateRetry ||
    Boolean(frozenUpdateTaskId) ||
    Boolean(frozenCancelRequest) ||
    (effectiveCreateOpen && isTaskModalDirty) ||
    (Boolean(cancelTarget) && Boolean(cancelReason));
  const hasPendingOperations =
    isSubmittingCreate ||
    isSubmittingCancel ||
    Boolean(mutatingTaskId) ||
    uncertainCompleteTaskIds.length > 0;
  useLeaveGuard(createDirty, hasPendingOperations);

  const closeCreateModal = () => {
    if (isSubmittingCreate) return;
    if (!editingTask && !lockedMatterId && safeCreateReturnHref) {
      if (isFrozenCreateRetry) return;
      if (isTaskModalDirty && !canLeavePage()) return;
      pendingCreateRef.current = undefined;
      createDraft.clear();
      setIsCreateOpen(false);
      setIsCreateRequestedByUrl(false);
      setCreateReturnTo(undefined);
      setRequestedMatterId(undefined);
      setMatterDraftConflictId(null);
      setDismissedUnavailableMatterBlock(false);
      setIsFrozenCreateRetry(false);
      setCreateSessionExpired(false);
      setCreateError(null);
      setFieldErrors({});
      const target = parseReturnMatterTarget(safeCreateReturnHref);
      if (target) {
        setPendingReturnFocus({
          matterId: target.matterId,
          tab: target.tab,
          outcome: 'cancelled',
          entityKind: 'task',
          timestampMs: Date.now(),
        });
      }
      router.replace(safeCreateReturnHref, { scroll: false });
      return;
    }
    setIsCreateOpen(false);
    clearCreateQueryParam();
    setEditingTask(null);
    if (!pendingCreateRef.current) {
      setIsFrozenCreateRetry(false);
      setCreateSessionExpired(false);
      setCreateError(null);
    }
    if (!pendingUpdateRef.current) {
      setFrozenUpdateTaskId(null);
      setUpdateSessionExpired(false);
      setUpdateError(null);
    }
    setFieldErrors({});
  };

  const handleStartNewModalRequest = () => {
    if (isSubmittingCreate) return;
    if (editingTask) {
      pendingUpdateRef.current = undefined;
      setFrozenUpdateTaskId(null);
      setUpdateSessionExpired(false);
      setUpdateError(null);
    } else {
      pendingCreateRef.current = undefined;
      createDraft.clear();
      setIsFrozenCreateRetry(false);
      setCreateSessionExpired(false);
      setCreateError(null);
    }
    setFieldErrors({});
  };

  const closeCancelModal = () => {
    if (isSubmittingCancel) return;
    setCancelTarget(null);
    if (!frozenCancelRequest) {
      setCancelReason('');
      setCancelError(null);
      setCancelSessionExpired(false);
    }
  };

  const handleStartNewCancelRequest = () => {
    if (isSubmittingCancel) return;
    if (cancelTarget) {
      pendingTaskKeysRef.current.delete(`cancel:${cancelTarget.id}:${cancelTarget.version}`);
    }
    setFrozenCancelRequest(null);
    setCancelSessionExpired(false);
    setCancelError(null);
  };

  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, []);

  const syncTasksUrl = useCallback(
    (nextFilter: TaskFilterMode, nextPage: number, mode: 'push' | 'replace') => {
      if (lockedMatterId || typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      if (nextFilter === 'ALL') {
        url.searchParams.delete('filter');
      } else {
        url.searchParams.set('filter', nextFilter);
      }
      if (nextPage <= 1) {
        url.searchParams.delete('page');
      } else {
        url.searchParams.set('page', String(nextPage));
      }
      const nextRelativeUrl = `${url.pathname}${url.search}${url.hash}`;
      const currentRelativeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextRelativeUrl === currentRelativeUrl) return;
      if (mode === 'push') {
        window.history.pushState(null, '', nextRelativeUrl);
      } else {
        window.history.replaceState(null, '', nextRelativeUrl);
      }
    },
    [lockedMatterId]
  );

  const refreshTasks = useCallback(
    async (opts?: {
      filterMode?: TaskFilterMode;
      page?: number;
      clampPage?: boolean;
      syncUrl?: boolean;
    }) => {
      const targetFilter = opts?.filterMode ?? filterModeRef.current;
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
          filterMode: targetFilter,
          page: String(targetPage),
          limit: '50',
        });
        if (lockedMatterId) {
          sp.set('matterId', lockedMatterId);
        }
        const res = await fetch(`/api/tasks?${sp.toString()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => null)) as ActionResult<TaskListPageDTO> | null;
        if (
          isAuthFailureResponse(res, body && !body.success ? body.code : undefined) &&
          typeof window !== 'undefined'
        ) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (seq !== refreshSeqRef.current) return;
        if (!res.ok || !body || !body.success) {
          throw new LocalizedApiError(
            body && !body.success ? body.error : 'تعذر تحميل قائمة المهام.'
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
            filterMode: targetFilter,
            page: String(clampedPage),
            limit: '50',
          });
          if (lockedMatterId) {
            clampedSp.set('matterId', lockedMatterId);
          }
          const clampedRes = await fetch(`/api/tasks?${clampedSp.toString()}`, {
            cache: 'no-store',
            signal: controller.signal,
          });
          const clampedBody = (await clampedRes
            .json()
            .catch(() => null)) as ActionResult<TaskListPageDTO> | null;
          if (seq !== refreshSeqRef.current) return;
          if (clampedRes.ok && clampedBody?.success) {
            pageData = clampedBody.data;
          }
        }

        filterModeRef.current = targetFilter;
        pageRef.current = pageData.page;
        setTasks(pageData.items);
        setCounts(pageData.counts);
        setTotal(pageData.total);
        setPage(pageData.page);
        setTotalPages(pageData.totalPages);
        setFilterMode(targetFilter);
        if (opts?.syncUrl !== false && pageData.page !== targetPage) {
          syncTasksUrl(targetFilter, pageData.page, 'replace');
        }
        setConflictNotice(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== refreshSeqRef.current) return;
        setLoadError(toLocalizedErrorMessage(err, 'تعذر تحميل قائمة المهام.'));
      } finally {
        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
        }
        if (seq === refreshSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [lockedMatterId, syncTasksUrl]
  );

  useEffect(() => {
    if (lockedMatterId || typeof window === 'undefined') return;
    const handlePopState = () => {
      const next = parseTasksQueryFromSearch(window.location.search);
      filterModeRef.current = next.filterMode;
      pageRef.current = next.page;
      setFilterMode(next.filterMode);
      setPage(next.page);
      void refreshTasks({ filterMode: next.filterMode, page: next.page, syncUrl: false });
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [lockedMatterId, refreshTasks]);

  const handleFilterChange = (nextFilter: TaskFilterMode) => {
    filterModeRef.current = nextFilter;
    pageRef.current = 1;
    setFilterMode(nextFilter);
    setPage(1);
    syncTasksUrl(nextFilter, 1, 'push');
    void refreshTasks({ filterMode: nextFilter, page: 1 });
  };

  const handlePageChange = (nextPage: number) => {
    const bounded = Math.max(1, Math.min(totalPages, nextPage));
    pageRef.current = bounded;
    setPage(bounded);
    syncTasksUrl(filterModeRef.current, bounded, 'push');
    void refreshTasks({ filterMode: filterModeRef.current, page: bounded });
  };

  const openNewTaskModal = () => {
    if (frozenUpdateTaskId) {
      setActionError('يوجد تعديل معلق لمهمة أخرى لم يتأكد حفظه بعد. استكمل إعادة المحاولة أو اختر «بدء طلب جديد» أولاً.');
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    setEditingTask(null);
    if (!pendingCreateRef.current) {
      setTitle('');
      setDetails('');
      setDueDate('');
      setDueTime('');
      setPriority('NORMAL');
      setEditStatus('OPEN');
      setMatterId(lockedMatterId ?? '');
      setProceedingId('');
      setCreateError(null);
      setFieldErrors({});
      setCreateSessionExpired(false);
      setIsFrozenCreateRetry(false);
    } else {
      setTitle(pendingCreateRef.current.title);
      setDetails(pendingCreateRef.current.details ?? '');
      setDueDate(pendingCreateRef.current.dueDate ?? '');
      setDueTime(pendingCreateRef.current.dueTime ?? '');
      setPriority(pendingCreateRef.current.priority ?? 'NORMAL');
      setMatterId(lockedMatterId ?? pendingCreateRef.current.matterId ?? '');
      setProceedingId(pendingCreateRef.current.proceedingId ?? '');
      setIsFrozenCreateRetry(true);
    }
    setIsCreateOpen(true);
  };

  const openEditTaskModal = (task: TaskItemDTO) => {
    if (frozenUpdateTaskId && frozenUpdateTaskId !== task.id) {
      setActionError('يوجد تعديل معلق لمهمة أخرى لم يتأكد حفظه بعد. استكمل إعادة المحاولة أو اختر «بدء طلب جديد» أولاً.');
      return;
    }
    setActionError(null);
    setStatusNotice(null);
    setConflictNotice(null);
    setEditingTask(task);
    const pendingUpdate = pendingUpdateRef.current;
    if (pendingUpdate && pendingUpdate.taskId === task.id) {
      setTitle(pendingUpdate.title ?? task.title);
      setDetails(pendingUpdate.details ?? '');
      setDueDate(pendingUpdate.dueDate ?? '');
      setDueTime(pendingUpdate.dueTime ?? '');
      setPriority(pendingUpdate.priority ?? task.priority);
      setEditStatus(pendingUpdate.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN');
      setUpdateError(
        updateSessionExpired
          ? 'انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقيت تعديلات المهمة في هذه الصفحة فقط ولم يتأكد حفظها بعد؛ سجّل الدخول ثم أعد المحاولة.'
          : 'تعذّر تأكيد التعديل. أعد المحاولة بنفس الطلب دون تكرار.'
      );
      setFieldErrors({});
      setFrozenUpdateTaskId(task.id);
      setIsCreateOpen(true);
      return;
    }
    setTitle(task.title);
    setDetails(task.details ?? '');
    setDueDate(task.dueDate ?? '');
    setDueTime(task.dueTime ?? '');
    setPriority(task.priority);
    setEditStatus(task.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'OPEN');
    setUpdateError(null);
    setFieldErrors({});
    setIsCreateOpen(true);
  };

  const selectedMatterProceedings = lockedMatterId
    ? (lockedMatterProceedings ?? [])
    : (knownMatters.find((m) => m.id === matterId)?.proceedings ?? []);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitCreateOrUpdateRef.current || isSubmittingCreate) return;

    setFieldErrors({});

    if (editingTask) {
      setUpdateError(null);
      setUpdateSessionExpired(false);
      if (!pendingUpdateRef.current || pendingUpdateRef.current.taskId !== editingTask.id) {
        const trimmedTitle = title.trim();
        const trimmedDate = dueDate.trim();
        const trimmedTime = dueTime.trim();
        const nextErrors: Record<string, string> = {};

        if (!trimmedTitle) {
          nextErrors.title = 'عنوان المهمة مطلوب.';
        }
        if (trimmedTime && !trimmedDate) {
          nextErrors.dueTime = 'لا يمكن تحديد وقت بدون تحديد التاريخ.';
        }

        if (Object.keys(nextErrors).length > 0) {
          setFieldErrors(nextErrors);
          setUpdateError(nextErrors.title ?? nextErrors.dueTime ?? 'بيانات المهمة غير صالحة.');
          if (nextErrors.title) {
            titleInputRef.current?.focus();
          } else if (nextErrors.dueTime) {
            dueDateInputRef.current?.focus();
          }
          return;
        }

        pendingUpdateRef.current = {
          taskId: editingTask.id,
          expectedVersion: editingTask.version,
          title: trimmedTitle,
          details: details.trim() || null,
          dueDate: trimmedDate || null,
          dueTime: trimmedTime || null,
          priority,
          status: editStatus,
          idempotencyKey: generateClientRequestId('task-upd'),
        };
      }

      submitCreateOrUpdateRef.current = true;
      setIsSubmittingCreate(true);
      try {
        const res = await updateTaskAction(pendingUpdateRef.current);
        if (!res.success) {
          if (isAuthRecoveryCode(res.code)) {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new Event('lawoffice:recheck-session'));
            }
            setUpdateSessionExpired(true);
            setFrozenUpdateTaskId(editingTask.id);
            setUpdateError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقيت تعديلات المهمة في هذه الصفحة فقط ولم يتأكد حفظها بعد؛ سجّل الدخول ثم أعد المحاولة.');
            return;
          }
          const uncertain = isUncertainMutationOutcome(res.code);
          setFrozenUpdateTaskId(uncertain ? editingTask.id : null);
          if (!uncertain) {
            pendingUpdateRef.current = undefined;
          }
          if (res.code === 'CONCURRENCY_CONFLICT') {
            setConflictNotice('تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة ومراجعة أحدث نسخة قبل الحفظ.');
            setIsCreateOpen(false);
            setEditingTask(null);
          } else {
            setUpdateError(res.error || 'تعذر تحديث المهمة.');
            if (res.fieldErrors) {
              setFieldErrors(res.fieldErrors);
              const errs = res.fieldErrors;
              requestAnimationFrame(() => {
                if (errs.title) {
                  titleInputRef.current?.focus();
                } else if (errs.dueDate) {
                  dueDateInputRef.current?.focus();
                } else if (errs.dueTime) {
                  document.getElementById('task-due-time-input')?.focus();
                }
              });
            }
          }
          return;
        }

        pendingUpdateRef.current = undefined;
        setFrozenUpdateTaskId(null);
        setUpdateSessionExpired(false);
        setUpdateError(null);
        setIsCreateOpen(false);
        setEditingTask(null);
        setStatusNotice('تم تحديث بيانات المهمة بنجاح.');
        await refreshTasks({ filterMode: filterModeRef.current, page: pageRef.current, clampPage: true });
        onDataChanged?.();
        if (lockedMatterId) {
          router.refresh();
        }
      } catch {
        setFrozenUpdateTaskId(editingTask.id);
        setUpdateError('تعذّر تأكيد التعديل. أعد المحاولة بنفس الطلب دون تكرار.');
      } finally {
        submitCreateOrUpdateRef.current = false;
        setIsSubmittingCreate(false);
      }
      return;
    }

    setCreateError(null);
    setCreateSessionExpired(false);

    if (!pendingCreateRef.current) {
      const trimmedTitle = title.trim();
      const trimmedDate = dueDate.trim();
      const trimmedTime = dueTime.trim();
      const nextErrors: Record<string, string> = {};

      if (!trimmedTitle) {
        nextErrors.title = 'عنوان المهمة مطلوب.';
      }
      if (trimmedTime && !trimmedDate) {
        nextErrors.dueTime = 'لا يمكن تحديد وقت بدون تحديد التاريخ.';
      }
      if (showUnavailableMatterWarning && !matterId) {
        nextErrors.matterId = 'ملف القضية المطلوب غير متاح أو مؤرشف. اختر ملفاً متاحاً أو اضغط "متابعة كمهمة عامة".';
      }

      if (Object.keys(nextErrors).length > 0) {
        setFieldErrors(nextErrors);
        setCreateError(nextErrors.title ?? nextErrors.dueTime ?? nextErrors.matterId ?? 'بيانات المهمة غير صالحة.');
        if (nextErrors.title) {
          titleInputRef.current?.focus();
        } else if (nextErrors.dueTime) {
          dueDateInputRef.current?.focus();
        }
        return;
      }

      const payload: CreateTaskInput = {
        title: trimmedTitle,
        details: details.trim() || null,
        matterId: lockedMatterId || matterId ? lockedMatterId || matterId : null,
        proceedingId: proceedingId ? proceedingId : null,
        dueDate: trimmedDate || null,
        dueTime: trimmedTime || null,
        priority,
        idempotencyKey: generateClientRequestId('task'),
      };
      pendingCreateRef.current = payload;
      createDraft.keep(payload);
    }

    if (!createDraft.isCurrent()) return;
    submitCreateOrUpdateRef.current = true;
    setIsSubmittingCreate(true);
    try {
      const res = await createTaskAction(pendingCreateRef.current);
      if (res.success || (!isAuthRecoveryCode(res.code) && !isUncertainMutationOutcome(res.code))) {
        pendingCreateRef.current = undefined;
        createDraft.clear();
      }
      if (!createDraft.isCurrent()) return;
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setCreateSessionExpired(true);
          setIsFrozenCreateRetry(true);
          setCreateError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقيت بيانات المهمة في هذه الصفحة فقط ولم يتأكد حفظها بعد؛ سجّل الدخول ثم أعد المحاولة.');
          return;
        }
        const uncertain = isUncertainMutationOutcome(res.code);
        setIsFrozenCreateRetry(uncertain);
        if (!uncertain) {
          pendingCreateRef.current = undefined;
          createDraft.clear();
        }
        setCreateError(res.error || 'تعذر حفظ المهمة.');
        if (res.fieldErrors) {
          setFieldErrors(res.fieldErrors);
          const errs = res.fieldErrors;
          requestAnimationFrame(() => {
            if (errs.title) {
              titleInputRef.current?.focus();
            } else if (errs.dueDate) {
              dueDateInputRef.current?.focus();
            } else if (errs.dueTime) {
              document.getElementById('task-due-time-input')?.focus();
            }
          });
        }
        return;
      }

      pendingCreateRef.current = undefined;
      createDraft.clear();
      setIsFrozenCreateRetry(false);
      setCreateSessionExpired(false);
      setIsCreateOpen(false);
      if (!lockedMatterId && safeCreateReturnHref) {
        setIsCreateRequestedByUrl(false);
        setCreateReturnTo(undefined);
        setRequestedMatterId(undefined);
        setMatterDraftConflictId(null);
        setDismissedUnavailableMatterBlock(false);
        const target = parseReturnMatterTarget(safeCreateReturnHref);
        if (target) {
          setPendingReturnFocus({
            matterId: target.matterId,
            tab: target.tab,
            outcome: 'saved',
            entityKind: 'task',
            createdId: res.data.id,
            savedAssociation: classifySavedMatterAssociation({
              entityKind: 'task',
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
      clearCreateQueryParam();
      setStatusNotice('تم حفظ المهمة بنجاح.');
      await refreshTasks({ filterMode: filterModeRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      if (!createDraft.isCurrent()) return;
      setIsFrozenCreateRetry(true);
      setCreateError('تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب دون تكرار.');
    } finally {
      submitCreateOrUpdateRef.current = false;
      setIsSubmittingCreate(false);
    }
  };

  const handleCompleteTask = async (task: TaskItemDTO) => {
    if (mutatingTaskRef.current || mutatingTaskId || isReadOnly) return;
    setActionError(null);
    setStatusNotice(null);
    setConflictNotice(null);

    const opKeyId = `complete:${task.id}:${task.version}`;
    const idempotencyKey = pendingTaskKeysRef.current.get(opKeyId) ?? generateClientRequestId('task-done');
    pendingTaskKeysRef.current.set(opKeyId, idempotencyKey);

    mutatingTaskRef.current = true;
    setMutatingTaskId(task.id);
    try {
      const res = await completeTaskAction({
        taskId: task.id,
        expectedVersion: task.version,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        if (isUncertainMutationOutcome(res.code)) {
          setUncertainCompleteTaskIds((prev) => (prev.includes(task.id) ? prev : [...prev, task.id]));
        } else {
          pendingTaskKeysRef.current.delete(opKeyId);
          setUncertainCompleteTaskIds((prev) => prev.filter((id) => id !== task.id));
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setConflictNotice('تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة ومراجعة أحدث نسخة قبل التنفيذ.');
        } else {
          setActionError(res.error || 'تعذر إتمام المهمة.');
        }
        return;
      }

      pendingTaskKeysRef.current.delete(opKeyId);
      setUncertainCompleteTaskIds((prev) => prev.filter((id) => id !== task.id));
      setJustCompletedTaskIds((prev) => {
        const next = new Set(prev);
        next.add(task.id);
        return next;
      });
      setStatusNotice('تم تسجيل إتمام المهمة (دون تغيير حالة أي موعد قانوني مرتبط).');
      await refreshTasks({ filterMode: filterModeRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setUncertainCompleteTaskIds((prev) => (prev.includes(task.id) ? prev : [...prev, task.id]));
      setActionError('تعذر الاتصال لتأكيد إتمام المهمة. يمكنك إعادة المحاولة بأمان.');
    } finally {
      mutatingTaskRef.current = false;
      setMutatingTaskId(null);
    }
  };

  const handleReopenTask = async (task: TaskItemDTO) => {
    if (mutatingTaskRef.current || mutatingTaskId || isReadOnly) return;
    mutatingTaskRef.current = true;
    setActionError(null);
    setStatusNotice(null);
    setConflictNotice(null);
    setMutatingTaskId(task.id);

    const opKeyId = `reopen:${task.id}:${task.version}`;
    const idempotencyKey = pendingTaskKeysRef.current.get(opKeyId) ?? generateClientRequestId('task-reopen');
    pendingTaskKeysRef.current.set(opKeyId, idempotencyKey);

    try {
      const res = await reopenTaskAction({
        taskId: task.id,
        expectedVersion: task.version,
        idempotencyKey,
      });
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. سجّل الدخول ثم أعد المحاولة.');
          return;
        }
        if (!isUncertainMutationOutcome(res.code)) {
          pendingTaskKeysRef.current.delete(opKeyId);
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setConflictNotice('تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة ومراجعة أحدث نسخة قبل التنفيذ.');
        } else {
          setActionError(res.error || 'تعذر إعادة فتح المهمة.');
        }
        return;
      }

      pendingTaskKeysRef.current.delete(opKeyId);
      setJustCompletedTaskIds((prev) => {
        if (!prev.has(task.id)) return prev;
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
      setStatusNotice('تمت إعادة فتح المهمة بنجاح.');
      await refreshTasks({ filterMode: filterModeRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setActionError('تعذر الاتصال لإعادة فتح المهمة. يمكنك إعادة المحاولة.');
    } finally {
      mutatingTaskRef.current = false;
      setMutatingTaskId(null);
    }
  };

  const handleConfirmCancelTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget || submitCancelRef.current || isSubmittingCancel || isReadOnly) return;

    setCancelError(null);
    setCancelSessionExpired(false);
    const opKeyId = `cancel:${cancelTarget.id}:${cancelTarget.version}`;
    const activeFrozen =
      frozenCancelRequest && frozenCancelRequest.taskId === cancelTarget.id
        ? frozenCancelRequest
        : null;
    const requestPayload = activeFrozen ?? {
      taskId: cancelTarget.id,
      expectedVersion: cancelTarget.version,
      reason: cancelReason.trim() || null,
      idempotencyKey: pendingTaskKeysRef.current.get(opKeyId) ?? generateClientRequestId('task-cancel'),
    };
    pendingTaskKeysRef.current.set(opKeyId, requestPayload.idempotencyKey);

    submitCancelRef.current = true;
    setIsSubmittingCancel(true);
    try {
      const res = await cancelTaskAction(requestPayload);
      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
          }
          setFrozenCancelRequest(requestPayload);
          setCancelSessionExpired(true);
          setCancelError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً بنفس بياناته؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
          return;
        }
        if (isUncertainMutationOutcome(res.code)) {
          setFrozenCancelRequest(requestPayload);
        } else {
          pendingTaskKeysRef.current.delete(opKeyId);
          setFrozenCancelRequest(null);
        }
        if (res.code === 'CONCURRENCY_CONFLICT') {
          setConflictNotice('تم تعديل البيانات من شاشة أخرى. يرجى تحديث القائمة قبل الإلغاء.');
          setCancelTarget(null);
        } else {
          setCancelError(res.error || 'تعذر إلغاء المهمة.');
        }
        return;
      }

      pendingTaskKeysRef.current.delete(opKeyId);
      setFrozenCancelRequest(null);
      setCancelSessionExpired(false);
      setCancelTarget(null);
      setCancelReason('');
      setStatusNotice('تم إلغاء المهمة بنجاح.');
      await refreshTasks({ filterMode: filterModeRef.current, page: pageRef.current, clampPage: true });
      onDataChanged?.();
      if (lockedMatterId) {
        router.refresh();
      }
    } catch {
      setFrozenCancelRequest(requestPayload);
      setCancelError('تعذر تأكيد إلغاء المهمة بسبب انقطاع الاتصال. يمكنك إعادة المحاولة بنفس الطلب.');
    } finally {
      submitCancelRef.current = false;
      setIsSubmittingCancel(false);
    }
  };

  const filteredTasks = tasks;

  const openCount = counts.active;
  const overdueCount = counts.overdue;
  const undatedCount = counts.undated;

  return (
    <div className="space-y-6" data-testid="tasks-view">
      <Suspense fallback={null}>
        <TasksCreateParamSync
          lockedMatterId={lockedMatterId}
          onCreateParamChange={handleCreateParamChange}
        />
      </Suspense>
      {/* Stitch S08a Header Card */}
      <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[#15594B] bg-[#E8F2ED] px-2.5 py-0.5 rounded-[9px] border border-[#206452/20]">
              سجل المتابعة الإدارية والإجرائية
            </span>
          </div>
          {lockedMatterId ? (
            <h2 className="text-lg font-bold text-[#182E2A]">
              المهام الإجرائية ومهام المتابعة
            </h2>
          ) : (
            <h1 className="text-2xl font-bold text-[#182E2A]">
              المهام الإجرائية ومهام المتابعة
            </h1>
          )}
          <p className="text-sm text-[#586B65]">
            إتمام مهمة متابعة أو قراءة إشعار لا يُغلق أو يعتمد أي موعد قانوني — المواعيد القانونية تُدار بشكل مستقل.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="tasks-refresh-button"
            onClick={() => void refreshTasks()}
            disabled={isLoading}
            className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            تحديث
          </button>
          {!isReadOnly && (
            <button
              type="button"
              data-testid="new-task-button"
              onClick={openNewTaskModal}
              className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] transition-colors shadow-xs min-h-[44px] flex items-center gap-1.5 focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
            >
              <span>{isFrozenCreateRetry ? 'إعادة محاولة حفظ المهمة' : 'مهمة جديدة'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Stitch S08a Metric Summary Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#586B65] block">المهام الإجرائية المفتوحة</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#15594B]">{openCount}</strong>
              <span className="text-xs text-[#586B65]">مهمة قيد المتابعة</span>
            </div>
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-[#E8F2ED] border border-[#206452/20] flex items-center justify-center text-[#15594B] font-bold text-sm">
            {openCount}
          </span>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#A4262C] block">المهام المتأخرة عن موعدها</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#A4262C]">{overdueCount}</strong>
              <span className="text-xs text-[#586B65]">تتطلب إجراءً عاجلاً</span>
            </div>
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-red-50 border border-red-200 flex items-center justify-center text-[#A4262C] font-bold text-sm">
            {overdueCount}
          </span>
        </div>

        <div className="bg-white border border-[#E1E5DF] rounded-[9px] p-4 flex items-center justify-between shadow-xs">
          <div>
            <span className="text-xs font-semibold text-[#586B65] block">مهام بدون تاريخ استحقاق</span>
            <div className="flex items-baseline gap-2 mt-1">
              <strong className="text-2xl font-bold text-[#182E2A]">{undatedCount}</strong>
              <span className="text-xs text-[#586B65]">مفصولة عن أيام التقويم</span>
            </div>
          </div>
          <span aria-hidden="true" className="w-10 h-10 rounded-[9px] bg-[#F7F8F5] border border-[#E1E5DF] flex items-center justify-center text-[#182E2A] font-bold text-sm">
            {undatedCount}
          </span>
        </div>
      </div>

      {/* Notices */}
      {statusNotice && (
        <div
          role="status"
          data-testid="task-status-notice"
          className="p-3 bg-emerald-50 border border-emerald-200 text-[#206452] rounded-[9px] text-sm font-medium flex items-center justify-between gap-2 diwan-appear"
        >
          <span className="inline-flex items-center gap-2">
            <DiwanCheckmark animate className="w-4 h-4 text-[#206452]" dataTestId="task-status-check" />
            <span>{statusNotice}</span>
          </span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            aria-label="إغلاق التنبيه"
            className="px-2 py-1 font-bold hover:underline min-h-[44px] min-w-[44px] flex items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#206452]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {conflictNotice && (
        <div
          role="alert"
          data-testid="task-conflict-banner"
          className="p-4 bg-amber-50 border border-amber-300 text-[#805C24] rounded-[9px] text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden"
        >
          <span>{conflictNotice}</span>
          <button
            type="button"
            onClick={() => void refreshTasks()}
            className="px-4 py-2 bg-[#15594B] text-white font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            تحديث البيانات
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          data-testid="task-action-error"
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

      {((isFrozenCreateRetry && !effectiveCreateOpen) ||
        (Boolean(frozenUpdateTaskId) && !effectiveCreateOpen) ||
        (Boolean(frozenCancelRequest) && !cancelTarget) ||
        uncertainCompleteTaskIds.length > 0) && (
        <div
          role="status"
          data-testid="task-frozen-fallback-banner"
          className="p-3 bg-amber-50 border border-amber-300 text-[#805C24] rounded-[9px] text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden"
        >
          <span>
            يوجد طلب معلق لمهمة لم يتأكد حفظه بعد. يمكنك فتح المهمة لإعادة المحاولة أو بدء طلب جديد.
          </span>
          <button
            type="button"
            data-testid="task-frozen-fallback-reset-button"
            onClick={() => {
              pendingCreateRef.current = undefined;
              createDraft.clear();
              setIsFrozenCreateRetry(false);
              setCreateSessionExpired(false);
              setCreateError(null);
              pendingUpdateRef.current = undefined;
              setFrozenUpdateTaskId(null);
              setUpdateSessionExpired(false);
              setUpdateError(null);
              if (frozenCancelRequest) {
                pendingTaskKeysRef.current.delete(
                  `cancel:${frozenCancelRequest.taskId}:${frozenCancelRequest.expectedVersion}`
                );
              }
              setFrozenCancelRequest(null);
              setCancelSessionExpired(false);
              setCancelError(null);
              for (const key of Array.from(pendingTaskKeysRef.current.keys())) {
                if (key.startsWith('complete:')) {
                  pendingTaskKeysRef.current.delete(key);
                }
              }
              setUncertainCompleteTaskIds([]);
              setActionError(null);
            }}
            className="px-4 py-2 bg-white hover:bg-amber-100 text-[#805C24] font-bold rounded-[9px] border border-amber-300 min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#805C24]"
          >
            بدء طلب جديد
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="تصفية المهام">
        {(
          [
            { key: 'ALL', label: `الكل (${counts.all})` },
            { key: 'ACTIVE', label: `مفتوحة (${counts.active})` },
            { key: 'OVERDUE', label: `متأخرة (${counts.overdue})` },
            { key: 'UNDATED', label: `بدون تاريخ (${counts.undated})` },
            { key: 'DONE', label: `منتهية (${counts.done})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.key}
            type="button"
            data-testid={`tasks-filter-${tab.key.toLowerCase()}`}
            aria-pressed={filterMode === tab.key}
            onClick={() => handleFilterChange(tab.key)}
            className={`px-3.5 py-2 rounded-[9px] text-sm font-semibold border transition-colors min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
              filterMode === tab.key
                ? 'bg-[#15594B] text-white border-[#15594B]'
                : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-[#F7F8F5]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Main Content */}
      {isLoading ? (
        <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-8">
          <LoadingIndicator label="جارٍ تحميل المهام..." />
        </div>
      ) : loadError ? (
        <ErrorContainer
          title="تعذر تحميل المهام"
          message={loadError}
          onRetry={() => void refreshTasks()}
          isRetrying={isLoading}
          headingLevel={lockedMatterId ? 'h3' : 'h2'}
        />
      ) : filteredTasks.length === 0 ? (
        <EmptyStateContainer
          title={counts.all === 0 ? 'لا توجد مهام مسجلة حالياً' : 'لا توجد مهام مطابقة للتصفية الحالية'}
          description={
            counts.all === 0
              ? 'يمكنك إضافة مهمة متابعة عامة أو ربطها بملف قضية وتحديد تاريخ استحقاق أو تركها بدون تاريخ.'
              : 'غيّر الفلاتر لعرض باقي المهام المسجلة.'
          }
          action={
            counts.all > 0 && filterMode !== 'ALL' ? (
              <button
                type="button"
                onClick={() => handleFilterChange('ALL')}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                غيّر الفلاتر لعرض الكل
              </button>
            ) : !isReadOnly ? (
              <button
                type="button"
                onClick={openNewTaskModal}
                className="px-4 py-2 bg-[#15594B] text-white text-sm font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                إضافة أول مهمة
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-3" data-testid="tasks-list">
          {filteredTasks.map((task) => {
            const isOpenTask = task.status === 'OPEN' || task.status === 'IN_PROGRESS';
            const isBusy = mutatingTaskId === task.id;
            const TaskTitleTag = lockedMatterId ? 'h3' : 'h2';
            return (
              <article
                key={task.id}
                data-testid={`task-card-${task.id}`}
                tabIndex={-1}
                aria-label={`مهمة: ${task.title}`}
                className={`bg-white rounded-[9px] border p-4 sm:p-5 shadow-xs space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] focus-visible:ring-offset-2 focus:ring-2 focus:ring-[#B67A21] focus:ring-offset-2 ${
                  task.isOverdue
                    ? 'border-[#A4262C]/50'
                    : isOpenTask
                    ? 'border-[#E1E5DF]'
                    : 'border-[#E1E5DF] bg-[#FAFBFB]'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <TaskTitleTag className="text-base font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                        {task.title}
                      </TaskTitleTag>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm text-[#586B65]">
                      {task.matterId && task.matterTitle ? (
                        <Link
                          href={`/matters/${task.matterId}`}
                          className="text-[#15594B] font-semibold hover:underline"
                        >
                          ملف <bdi dir="ltr">{task.matterFileCode}</bdi> — {task.matterTitle}
                        </Link>
                      ) : (
                        <span className="bg-slate-100 text-slate-700 px-2 py-0.5 rounded border border-slate-200 font-medium">
                          مهمة عامة (بدون ملف)
                        </span>
                      )}
                      {task.proceedingLabel && <span>• {task.proceedingLabel}</span>}
                      {task.deadlineTitle && (
                        <span>
                          • مرتبطة بموعد:{' '}
                          <Link href="/deadlines" className="text-[#15594B] underline">
                            {task.deadlineTitle}
                          </Link>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <span
                      className={`text-sm font-semibold px-2.5 py-0.5 rounded border ${TASK_PRIORITY_CLASSES[task.priority]}`}
                    >
                      الأولوية: {TASK_PRIORITY_LABELS[task.priority]}
                    </span>
                    <span
                      data-testid={`task-status-badge-${task.id}`}
                      className={`inline-flex items-center gap-1 text-sm font-bold px-2.5 py-0.5 rounded border ${TASK_STATUS_CLASSES[task.status]}`}
                    >
                      {task.status === 'DONE' && justCompletedTaskIds.has(task.id) && (
                        <DiwanCheckmark
                          animate
                          className="w-3.5 h-3.5"
                          dataTestId={`task-complete-check-${task.id}`}
                        />
                      )}
                      <span>{TASK_STATUS_LABELS[task.status]}</span>
                    </span>
                    {task.isOverdue && (
                      <span className="text-sm font-bold px-2.5 py-0.5 rounded border bg-red-50 text-[#A4262C] border-red-300">
                        متأخرة
                      </span>
                    )}
                  </div>
                </div>

                {task.details && (
                  <p className="text-sm text-[#182E2A] whitespace-pre-wrap leading-relaxed">
                    {task.details}
                  </p>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 text-sm">
                  <div className="flex flex-wrap items-center gap-2 text-[#586B65]">
                    {task.dueDate ? (
                      <>
                        <span className="font-semibold text-[#182E2A]">الاستحقاق:</span>
                        <span>{formatCairoDateArabic(task.dueDate)}</span>
                        <span>(<bdi dir="ltr">{task.dueDate}</bdi>)</span>
                        <span className="bg-[#F7F8F5] px-2 py-0.5 rounded border border-[#E1E5DF]">
                          {task.dueTime ? renderArabicTimeLabel(task.timeLabel) : task.timeLabel}
                        </span>
                      </>
                    ) : (
                      <span className="px-2.5 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-200 font-medium">
                        بدون تاريخ استحقاق محدد
                      </span>
                    )}
                  </div>

                  {task.status === 'DONE' && !isReadOnly && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid={`reopen-task-button-${task.id}`}
                        disabled={Boolean(mutatingTaskId)}
                        onClick={() => handleReopenTask(task)}
                        className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#15594B] text-sm font-bold rounded-[9px] border border-[#15594B] transition-colors min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
                      >
                        {isBusy ? 'جارٍ التنفيذ...' : 'إعادة فتح المهمة'}
                      </button>
                    </div>
                  )}

                  {isOpenTask && !isReadOnly && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid={`complete-task-button-${task.id}`}
                        disabled={
                          Boolean(mutatingTaskId) ||
                          frozenUpdateTaskId === task.id ||
                          frozenCancelRequest?.taskId === task.id
                        }
                        onClick={() => handleCompleteTask(task)}
                        className="px-4 py-2 bg-[#206452] hover:bg-[#114D38] text-white text-sm font-bold rounded-[9px] transition-colors min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#206452] focus:ring-offset-2"
                      >
                        {isBusy ? 'جارٍ التنفيذ...' : <><span aria-hidden="true">✓</span> تمت</>}
                      </button>
                      <button
                        type="button"
                        data-testid={`edit-task-button-${task.id}`}
                        disabled={
                          Boolean(mutatingTaskId) ||
                          Boolean(frozenUpdateTaskId && frozenUpdateTaskId !== task.id) ||
                          frozenCancelRequest?.taskId === task.id
                        }
                        onClick={() => openEditTaskModal(task)}
                        className="px-3.5 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2"
                      >
                        تعديل
                      </button>
                      {task.status==="OPEN" && !mutatingTaskId && !frozenCancelRequest && !frozenUpdateTaskId && <RecoveryControl kind="Task" title={task.title} id={task.id} version={task.version} afterSave={()=>void refreshTasks({filterMode:filterModeRef.current,page:pageRef.current,clampPage:true})}/>}
                      <button
                        type="button"
                        data-testid={`cancel-task-button-${task.id}`}
                        disabled={
                          Boolean(mutatingTaskId) ||
                          Boolean(frozenCancelRequest && frozenCancelRequest.taskId !== task.id) ||
                          frozenUpdateTaskId === task.id
                        }
                        onClick={() => {
                          const isFrozenMatch = frozenCancelRequest?.taskId === task.id;
                          setCancelTarget(task);
                          if (isFrozenMatch && frozenCancelRequest) {
                            setCancelReason(frozenCancelRequest.reason ?? '');
                          } else {
                            setCancelReason('');
                            setCancelError(null);
                            setCancelSessionExpired(false);
                          }
                        }}
                        className="px-3.5 py-2 bg-white hover:bg-red-50 text-[#A4262C] text-sm font-semibold rounded-[9px] border border-red-200 transition-colors min-h-[44px] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#A4262C] focus:ring-offset-2"
                      >
                        إلغاء المهمة
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}

          {totalPages > 1 && (
            <nav
              aria-label="ترقيم صفحات المهام"
              data-testid="tasks-pagination"
              className="flex flex-wrap items-center justify-between gap-3 bg-white border border-[#E1E5DF] rounded-[9px] p-3"
            >
              <button
                type="button"
                data-testid="tasks-prev-page"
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
                data-testid="tasks-next-page"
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

      {/* Create Task Modal */}
      <AccessibleDialog
        isOpen={effectiveCreateOpen}
        onClose={closeCreateModal}
        isSubmitting={isSubmittingCreate}
        hasPending={isCurrentModalFrozen}
        ariaLabelledBy="create-task-modal-title"
        initialFocusRef={titleInputRef}
        contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-lg p-6 space-y-5 text-right"
      >
              <div className="flex items-center justify-between pb-3 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="create-task-modal-title" className="text-lg font-bold text-[#182E2A]">
                  {editingTask ? 'تعديل بيانات المهمة' : 'إضافة مهمة متابعة جديدة'}
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  نموذج إضافة أو تعديل مهمة متابعة
                </AccessibleDialogDescription>
                <button
                  type="button"
                  onClick={closeCreateModal}
                  disabled={isSubmittingCreate}
                  aria-label="إغلاق النافذة"
                  className="p-2 text-[#586B65] hover:text-[#182E2A] hover:bg-[#F7F8F5] rounded-[9px] min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>

              {currentSessionExpired && (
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

              {!editingTask && matterDraftConflictId && (
                <div
                  role="alert"
                  data-testid="task-matter-draft-conflict-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2"
                >
                  <p className="font-bold">
                    توجد مسودة مهمة سابقة مرتبطة بملف آخر. تم الاحتفاظ بالمسودة دون استبدالها تلقائياً.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      data-testid="task-keep-previous-draft-btn"
                      onClick={() => {
                        setMatterDraftConflictId(null);
                        setCreateReturnTo(undefined);
                      }}
                      className="px-3 py-1.5 bg-white border border-amber-400 text-[#805C24] text-xs font-bold rounded-[9px] min-h-[44px]"
                    >
                      الاحتفاظ بالمسودة السابقة
                    </button>
                    <button
                      type="button"
                      data-testid="task-switch-requested-matter-btn"
                      disabled={isFrozenCreateRetry || isSubmittingCreate}
                      onClick={() => {
                        if (isFrozenCreateRetry || isSubmittingCreate) return;
                        pendingCreateRef.current = undefined;
                        createDraft.clear();
                        setIsFrozenCreateRetry(false);
                        setCreateSessionExpired(false);
                        setCreateError(null);
                        setTitle('');
                        setDetails('');
                        setDueDate('');
                        setDueTime('');
                        setPriority('NORMAL');
                        setMatterId(matterDraftConflictId);
                        setProceedingId('');
                        setMatterDraftConflictId(null);
                        requestAnimationFrame(() => {
                          document.getElementById('task-title-input')?.focus();
                        });
                      }}
                      className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      التبديل للملف المطلوب
                    </button>
                  </div>
                  {(isFrozenCreateRetry || isSubmittingCreate) && (
                    <p className="text-xs font-medium text-[#805C24]">
                      التبديل للملف المطلوب معطّل حالياً حتى تُحسم محاولة الحفظ المعلقة أو الجارية.
                    </p>
                  )}
                </div>
              )}

              {showUnavailableMatterWarning && (
                <div
                  role="alert"
                  data-testid="task-matter-unavailable-banner"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-sm text-[#805C24] space-y-2"
                >
                  <p className="font-bold">
                    ملف القضية المطلوب غير متاح أو مؤرشف ولا يمكن الربط به حالياً. لن يتم حفظ المهمة كمهمة عامة دون اختيارك الصريح.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      data-testid="task-allow-general-btn"
                      onClick={() => {
                        setDismissedUnavailableMatterBlock(true);
                        setCreateReturnTo(undefined);
                        setFieldErrors((prev) => {
                          const next = { ...prev };
                          delete next.matterId;
                          return next;
                        });
                        requestAnimationFrame(() => {
                          document.getElementById('task-matter-select')?.focus();
                        });
                      }}
                      className="px-3 py-1.5 bg-white border border-amber-400 text-[#805C24] text-xs font-bold rounded-[9px] min-h-[44px]"
                    >
                      متابعة كمهمة عامة
                    </button>
                    {safeCreateReturnHref && (
                      <Link
                        href={safeCreateReturnHref}
                        className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex items-center"
                      >
                        العودة للمصدر
                      </Link>
                    )}
                  </div>
                </div>
              )}

              {currentFormError && (
                <div
                  role="alert"
                  data-testid="task-form-error"
                  className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C] font-semibold"
                >
                  {currentFormError}
                </div>
              )}

              <form onSubmit={handleCreateSubmit} noValidate className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="task-title-input" className="block text-sm font-bold text-[#182E2A]">
                    عنوان المهمة <span className="text-[#A4262C]">*</span>
                  </label>
                  <input
                    ref={titleInputRef}
                    id="task-title-input"
                    data-testid="task-title-input"
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    disabled={isSubmittingCreate || isCurrentModalFrozen}
                    aria-invalid={Boolean(fieldErrors.title)}
                    aria-describedby={fieldErrors.title ? 'task-title-error' : undefined}
                    placeholder="مثال: مراجعة حافظة المستندات أو استخراج صورة رسمية"
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  />
                  {fieldErrors.title && (
                    <p id="task-title-error" role="alert" className="text-xs text-[#A4262C] font-semibold">
                      {fieldErrors.title}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor="task-details-input" className="block text-sm font-bold text-[#182E2A]">
                    تفاصيل إضافية (اختياري)
                  </label>
                  <textarea
                    id="task-details-input"
                    data-testid="task-details-input"
                    rows={3}
                    value={details}
                    onChange={(e) => setDetails(e.target.value)}
                    disabled={isSubmittingCreate || isCurrentModalFrozen}
                    placeholder="تفاصيل العمل المطلوب..."
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label htmlFor="task-due-date-input" className="block text-sm font-bold text-[#182E2A]">
                      تاريخ الاستحقاق (اختياري)
                    </label>
                    <ArabicDateField
                      ref={dueDateInputRef}
                      id="task-due-date-input"
                      dataTestId="task-due-date-input"
                      value={dueDate}
                      onChange={setDueDate}
                      disabled={isSubmittingCreate || isCurrentModalFrozen}
                      ariaInvalid={Boolean(fieldErrors.dueDate)}
                      ariaDescribedBy={fieldErrors.dueDate ? 'task-due-date-error' : undefined}
                      inputClassName="border-[#7B909B]"
                    />
                    {fieldErrors.dueDate && (
                      <p id="task-due-date-error" role="alert" className="text-xs text-[#A4262C] font-semibold">
                        {fieldErrors.dueDate}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="task-due-time-input" className="block text-sm font-bold text-[#182E2A]">
                      الوقت (اختياري — يتطلب تحديد اليوم)
                    </label>
                    <input
                      id="task-due-time-input"
                      data-testid="task-due-time-input"
                      type="time"
                      dir="ltr"
                      value={dueTime}
                      onChange={(e) => setDueTime(e.target.value)}
                      disabled={isSubmittingCreate || isCurrentModalFrozen}
                      aria-invalid={Boolean(fieldErrors.dueTime)}
                      aria-describedby={fieldErrors.dueTime ? 'task-due-time-error' : undefined}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                    />
                    {fieldErrors.dueTime && (
                      <p id="task-due-time-error" role="alert" className="text-xs text-[#A4262C] font-semibold">
                        {fieldErrors.dueTime}
                      </p>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label htmlFor="task-priority-select" className="block text-sm font-bold text-[#182E2A]">
                      الأولوية
                    </label>
                    <select
                      id="task-priority-select"
                      data-testid="task-priority-select"
                      value={priority}
                      onChange={(e) => setPriority(e.target.value as TaskPriority)}
                      disabled={isSubmittingCreate || isCurrentModalFrozen}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                    >
                      <option value="LOW">{TASK_PRIORITY_LABELS.LOW}</option>
                      <option value="NORMAL">{TASK_PRIORITY_LABELS.NORMAL}</option>
                      <option value="HIGH">{TASK_PRIORITY_LABELS.HIGH}</option>
                      <option value="URGENT">{TASK_PRIORITY_LABELS.URGENT}</option>
                    </select>
                  </div>

                  {editingTask ? (
                    <div className="space-y-1">
                      <label htmlFor="task-status-select" className="block text-sm font-bold text-[#182E2A]">
                        الحالة
                      </label>
                      <select
                        id="task-status-select"
                        data-testid="task-status-select"
                        value={editStatus}
                        onChange={(e) => setEditStatus(e.target.value as 'OPEN' | 'IN_PROGRESS')}
                        disabled={isSubmittingCreate || isCurrentModalFrozen}
                        className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                      >
                        <option value="OPEN">{TASK_STATUS_LABELS.OPEN}</option>
                        <option value="IN_PROGRESS">{TASK_STATUS_LABELS.IN_PROGRESS}</option>
                      </select>
                    </div>
                  ) : (
                    !lockedMatterId && (
                      <div className="space-y-1">
                        <label htmlFor="task-matter-select" className="block text-sm font-bold text-[#182E2A]">
                          ملف القضية (اختياري)
                        </label>
                        <SearchableRecordPicker<
                          SelectableMatterOptionDTO & { primaryClientName?: string | null; status?: string }
                        >
                          id="task-matter-select"
                          testId="task-matter-select"
                          endpoint="/api/pickers/matters?context=productivity"
                          label="ملف القضية"
                          value={matterId}
                          options={knownMatters}
                          initialTotal={initialMattersTotal}
                          allowEmpty
                          emptyLabel="مهمة عامة (بدون ربط بملف)"
                          disabled={isSubmittingCreate || isFrozenCreateRetry}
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
                          }}
                          onSelect={(item) => {
                            if (item) {
                              setExtraMattersById((prev) => ({ ...prev, [item.id]: item }));
                              setMatterId(item.id);
                            } else {
                              setMatterId('');
                            }
                            setProceedingId('');
                          }}
                          onAuthError={() => setCreateSessionExpired(true)}
                        />
                        {!lockedMatterId &&
                          requestedMatterId &&
                          requestedMatterIsAvailable &&
                          !matterId && (
                            <p
                              role="status"
                              data-testid="task-matter-unlinked-warning"
                              className="text-xs text-[#805C24] bg-amber-50 border border-amber-200 rounded-[8px] px-2.5 py-1.5 mt-1"
                            >
                              تم إلغاء الربط بالملف المطلوب — ستُحفظ المهمة كمهمة عامة للمكتب ما لم تختر ملفاً.
                            </p>
                          )}
                      </div>
                    )
                  )}
                </div>

                {!editingTask && (lockedMatterId || matterId) && selectedMatterProceedings.length > 0 && (
                  <div className="space-y-1">
                    <label htmlFor="task-proceeding-select" className="block text-sm font-bold text-[#182E2A]">
                      القيد القضائي داخل الملف (اختياري)
                    </label>
                    <select
                      id="task-proceeding-select"
                      data-testid="task-proceeding-select"
                      value={proceedingId}
                      onChange={(e) => setProceedingId(e.target.value)}
                      disabled={isSubmittingCreate || isFrozenCreateRetry}
                      className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                    >
                      <option value="">غير محدد بقيد معين</option>
                      {selectedMatterProceedings.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="flex flex-wrap justify-end gap-2 pt-3 border-t border-[#E8F2ED]">
                  {isCurrentModalFrozen && !isSubmittingCreate && (
                    <button
                      type="button"
                      onClick={handleStartNewModalRequest}
                      data-testid="task-start-new-button"
                      className="px-4 py-2 bg-white hover:bg-[#F7F8F5] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      بدء طلب جديد
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeCreateModal}
                    disabled={isSubmittingCreate}
                    className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-sm font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    data-testid="task-submit-button"
                    disabled={isSubmittingCreate}
                    className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
                  >
                    {isSubmittingCreate
                      ? 'جارٍ الحفظ...'
                      : isCurrentModalFrozen
                      ? 'إعادة المحاولة بنفس الطلب'
                      : editingTask
                      ? 'حفظ التعديلات'
                      : 'حفظ المهمة'}
                  </button>
                </div>
              </form>
      </AccessibleDialog>

      {/* Cancel Task Modal */}
      {cancelTarget && (
        <AccessibleDialog
          isOpen
          onClose={closeCancelModal}
          isSubmitting={isSubmittingCancel}
          hasPending={isCancelFrozen}
          ariaLabelledBy="cancel-task-modal-title"
          initialFocusRef={cancelReasonInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] shadow-xl max-w-md p-6 space-y-4 text-right"
        >
              <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
                <AccessibleDialogTitle id="cancel-task-modal-title" className="text-lg font-bold text-[#182E2A]">
                  إلغاء المهمة
                </AccessibleDialogTitle>
                <AccessibleDialogDescription className="sr-only">
                  إلغاء المهمة وتوثيق السبب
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
                هل ترغب في إلغاء المهمة: <strong className="text-[#182E2A]">{cancelTarget.title}</strong>؟
              </p>

              {cancelError && (
                <div role="alert" className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-sm text-[#A4262C] space-y-2">
                  <div>{cancelError}</div>
                  {cancelSessionExpired && (
                    <a
                      href="/login"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center px-3 py-1.5 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
                    >
                      تسجيل الدخول في نافذة جديدة
                    </a>
                  )}
                </div>
              )}

              {isCancelFrozen && (
                <div
                  role="status"
                  className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-[#805C24] flex flex-wrap items-center justify-between gap-2"
                >
                  <span>الحقل مقفول مؤقتاً لحماية طلب الإلغاء المعلق من التكرار.</span>
                  <button
                    type="button"
                    disabled={isSubmittingCancel}
                    onClick={handleStartNewCancelRequest}
                    className="px-3 py-1.5 bg-white hover:bg-amber-100 border border-amber-400 text-[#805C24] font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#805C24]"
                  >
                    بدء طلب جديد
                  </button>
                </div>
              )}

              <form onSubmit={handleConfirmCancelTask} noValidate className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="cancel-task-reason" className="block text-sm font-bold text-[#182E2A]">
                    سبب الإلغاء (اختياري)
                  </label>
                  <textarea
                    ref={cancelReasonInputRef}
                    id="cancel-task-reason"
                    rows={2}
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    disabled={isSubmittingCancel || isCancelFrozen}
                    className="w-full px-3 py-2 text-base bg-white border border-[#7B909B] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:bg-gray-100"
                  />
                </div>

                <div className="flex justify-end gap-2 pt-2">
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
                    disabled={isSubmittingCancel}
                    className="px-4 py-2 bg-[#A4262C] hover:bg-[#881D22] text-white text-sm font-bold rounded-[9px] min-h-[44px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] focus-visible:ring-offset-1"
                  >
                    {isSubmittingCancel ? 'جارٍ الإلغاء...' : isCancelFrozen ? 'إعادة المحاولة بنفس الطلب' : 'تأكيد إلغاء المهمة'}
                  </button>
                </div>
              </form>
        </AccessibleDialog>
      )}
    </div>
  );
}
