'use client';

import { PROCEEDING_INSTANCE_LABELS, type ProceedingInstance } from '@/components/matters/matter-ui-types';
import React, { useState, useRef, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAppShellViewLocked } from '@/components/app-shell';
import { GuardedLink as Link, useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import { isUncertainHearingOutcome } from '@/components/hearings/hearing-recovery';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import type { ActionResult, CorrectHearingResultInput, HearingResultDTO, LinkableDocumentSummary, RecordHearingResultInput, RecordHearingResultResult } from '@/modules/scheduling/hearing-types';
import { DOCUMENT_TYPE_LABELS_AR, type DocumentDTO } from '@/modules/documents/document-types';
import {
  getLinkableDocumentScanBadgeClass,
  shouldShowEverydayScanAlert,
} from '@/components/documents/document-ui-helpers';
import {
  HearingStatus,
  NextDateDisposition,
  TaskPriority,
  type DuplicateHearingCandidate,
  HEARING_STATUS_LABELS,
  buildHearingOutcomeSummaryModel,
  findSameDayScheduledDuplicates,
  formatDuplicateDatePreWarning,
  formatHearingDateDisplay,
  formatHearingTimeDisplay,
  isHearingDateInFutureCairo,
} from '@/components/hearings/hearing-ui-types';
import { generateClientRequestId, isAuthFailureResponse, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { renderArabicTimeLabel } from '@/components/productivity/productivity-ui-types';
import { DiwanCheckmark, DiwanDetailsDisclosure } from '@/components/diwan-motion';
import {
  IconCalendar,
  IconCheck,
  IconGavel,
  IconRefresh,
  IconTask,
} from '@/components/stitch-icons';
import { ArabicDateField } from '@/components/ui/arabic-date-picker';

interface FollowUpTaskItem {
  id: string;
  title: string;
  dueDate: string;
  priority: TaskPriority;
}

interface HearingResultClientProps {
  actorId: string;
  history: { revision: number; decisionText: string; correctionReason: string | null }[];
  nextHearing?: { id: string; date: string; status: HearingStatus; duplicateDateWarning?: boolean };
  serverCairoToday?: string;
  otherScheduledHearings?: DuplicateHearingCandidate[];
  hearingId: string;
  initialVersion: number;
  hearingDate: string; // YYYY-MM-DD
  hearingTime: string | null;
  status: HearingStatus;
  purpose: string | null;
  courtName: string;
  circuit: string | null;
  matterId: string;
  matterFileCode: string;
  proceedingId: string;
  proceedingInstance: ProceedingInstance;
  proceedingNumber: string | null;
  proceedingYear: string | null;
  matterTitle: string;
  canReadDocuments?: boolean;
  availableDocuments?: LinkableDocumentSummary[];
  documentsLoadError?: string;
  documentsOverflow?: boolean;
  totalMatterDocuments?: number;
  returnTo?: string;
  latestResult: {
    id: string;
    decisionText: string;
    revision: number;
    correctionReason: string | null;
    recordedAt: string;
    decisionDocumentId?: string | null;
    decisionDocument?: LinkableDocumentSummary | null;
  } | null;
}

async function saveHearing<T>(url: string, payload: unknown): Promise<ActionResult<T>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => null)) as ActionResult<T> | null;
  if (isAuthFailureResponse(response, body && !body.success ? body.code : undefined)) {
    return {
      success: false,
      code: body && !body.success && body.code ? body.code : 'UNAUTHENTICATED',
      error: (body && !body.success && body.error) || 'انتهت صلاحية الجلسة أو يلزم استكمال التحقق.',
    };
  }
  if (!body) {
    return {
      success: false,
      code: 'INTERNAL_ERROR',
      error: 'تعذر قراءة استجابة الخادم.',
    };
  }
  return body;
}

export function HearingResultClient({
  actorId,
  history,
  nextHearing,
  serverCairoToday,
  otherScheduledHearings = [],
  hearingId,
  initialVersion,
  hearingDate,
  hearingTime,
  status: initialStatus,
  purpose,
  courtName,
  circuit,
  matterId,
  matterFileCode,
  proceedingId,
  proceedingInstance,
  proceedingNumber,
  proceedingYear,
  matterTitle,
  canReadDocuments = false,
  availableDocuments = [],
  documentsLoadError,
  documentsOverflow = false,
  totalMatterDocuments = 0,
  returnTo,
  latestResult: initialLatestResult,
}: HearingResultClientProps) {
  const router = useRouter();
  const viewLocked = useAppShellViewLocked();
  const { showToast } = useDiwanPreferences();
  const effectiveCairoToday = serverCairoToday ?? getCairoTodayDateString();
  const detailHref = `/hearings/${hearingId}`;
  const safeReturnTo = sanitizeReturnTo(returnTo, detailHref);
  const hasCustomReturn = safeReturnTo !== detailHref;
  const isCourtReturn =
    safeReturnTo.startsWith('/agenda') &&
    new URLSearchParams(safeReturnTo.split('?')[1] ?? '').get('court') === '1';
  const returnLabel = isCourtReturn
    ? 'العودة لوضع المحكمة'
    : safeReturnTo.startsWith('/matters/')
      ? 'العودة لملف القضية'
      : 'العودة';
  const path = `/hearings/${hearingId}/result`;
  const endpoint = `/api/scheduling/hearings/${hearingId}`;
  const resultDraft = useFormDraft<RecordHearingResultInput>(`${actorId}:hearing-result`, path);
  const correctionDraft = useFormDraft<CorrectHearingResultInput>(`${actorId}:hearing-correction`, path);
  const pendingResult = useRef(resultDraft.restored);
  const pendingCorrection = useRef(correctionDraft.restored);
  const [docsList, setDocsList] = useState<LinkableDocumentSummary[]>(availableDocuments);
  const [docsError, setDocsError] = useState<string | null>(documentsLoadError ?? null);
  const [docsOverflow, setDocsOverflow] = useState<boolean>(documentsOverflow);
  const [totalDocsCount, setTotalDocsCount] = useState<number>(totalMatterDocuments);
  const [linkedNext, setLinkedNext] = useState(nextHearing);
  const [savedNextDuplicateWarning, setSavedNextDuplicateWarning] = useState<boolean>(
    Boolean(nextHearing?.duplicateDateWarning)
  );
  const [currentStatus, setCurrentStatus] = useState<HearingStatus>(initialStatus);
  const [latestResult, setLatestResult] = useState(initialLatestResult);
  const [prevServerSync, setPrevServerSync] = useState({
    initialStatus,
    initialLatestResult,
    nextHearing,
    availableDocuments,
    documentsLoadError,
    documentsOverflow,
    totalMatterDocuments,
  });
  if (
    prevServerSync.initialStatus !== initialStatus ||
    prevServerSync.initialLatestResult !== initialLatestResult ||
    prevServerSync.nextHearing !== nextHearing ||
    prevServerSync.availableDocuments !== availableDocuments ||
    prevServerSync.documentsLoadError !== documentsLoadError ||
    prevServerSync.documentsOverflow !== documentsOverflow ||
    prevServerSync.totalMatterDocuments !== totalMatterDocuments
  ) {
    setPrevServerSync({
      initialStatus,
      initialLatestResult,
      nextHearing,
      availableDocuments,
      documentsLoadError,
      documentsOverflow,
      totalMatterDocuments,
    });
    setCurrentStatus(initialStatus);
    setLatestResult(initialLatestResult);
    if (nextHearing?.duplicateDateWarning !== undefined) {
      setSavedNextDuplicateWarning(nextHearing.duplicateDateWarning);
    }
    setLinkedNext(nextHearing);
    setDocsList(
      documentsLoadError
        ? (prev) => {
            const incomingIds = new Set(availableDocuments.map((d) => d.id));
            const preserved = prev.filter((d) => !incomingIds.has(d.id));
            return [...preserved, ...availableDocuments];
          }
        : availableDocuments
    );
    setDocsError(documentsLoadError ?? null);
    if (!documentsLoadError) {
      setDocsOverflow(documentsOverflow);
      setTotalDocsCount(totalMatterDocuments);
    }
  }
  const [isRetryingDocs, setIsRetryingDocs] = useState(false);
  const retryDocsAbortRef = useRef<AbortController | null>(null);
  const futureRestrictionRef = useRef<HTMLDivElement | null>(null);
  const validationErrorRef = useRef<HTMLDivElement | null>(null);
  const conflictErrorRef = useRef<HTMLDivElement | null>(null);
  const correctionErrorRef = useRef<HTMLParagraphElement | null>(null);
  const savedDuplicateWarningRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      retryDocsAbortRef.current?.abort();
    };
  }, []);

  // Form state
  const [decision, setDecision] = useState(resultDraft.restored?.decision ?? '');
  const [summary, setSummary] = useState(resultDraft.restored?.summary ?? '');
  const [attendance, setAttendance] = useState(resultDraft.restored?.attendance ?? '');
  const [decisionDocumentId, setDecisionDocumentId] = useState(resultDraft.restored?.decisionDocumentId ?? '');
  const [nextDateDisposition, setNextDateDisposition] = useState<NextDateDisposition>(resultDraft.restored?.nextDateDisposition ?? 'UNDETERMINED');
  const [nextHearingDate, setNextHearingDate] = useState(resultDraft.restored?.nextHearing?.hearingDate ?? '');
  const [nextHearingTime, setNextHearingTime] = useState(resultDraft.restored?.nextHearing?.hearingTime ?? '');
  const [tasks, setTasks] = useState<FollowUpTaskItem[]>(() =>
    (resultDraft.restored?.tasks ?? []).map((task, index) => ({
      id: String(index), title: task.title, dueDate: task.dueDate ?? '', priority: task.priority ?? 'NORMAL',
    })),
  );

  // Execution states
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isFrozenRetry, setIsFrozenRetry] = useState(Boolean(resultDraft.restored));
  const [sessionExpiredFor, setSessionExpiredFor] = useState<'result' | 'correction' | null>(null);
  const unknownOutcome =
    'تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب، وتحقق من سجل الجلسة قبل بدء طلب جديد.';
  const [uncertaintyError, setUncertaintyError] = useState<string | null>(resultDraft.restored ? unknownOutcome : null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [validationField, setValidationField] = useState<'decision' | 'nextHearingDate' | 'tasks' | null>(null);
  const [nextDateValidityError, setNextDateValidityError] = useState<string | null>(null);
  const [taskDateValidityErrors, setTaskDateValidityErrors] = useState<Record<string, string>>({});
  const [dateErrorTrigger, setDateErrorTrigger] = useState(0);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [savedDecision, setSavedDecision] = useState('');

  // Correction Mode states
  const [isCorrecting, setIsCorrecting] = useState(Boolean(correctionDraft.restored));
  const [correctionReason, setCorrectionReason] = useState(correctionDraft.restored?.reason ?? '');
  const [correctedDecision, setCorrectedDecision] = useState(correctionDraft.restored?.decision ?? '');
  const [correctedDecisionDocumentId, setCorrectedDecisionDocumentId] = useState(
    correctionDraft.restored?.decisionDocumentId !== undefined
      ? correctionDraft.restored.decisionDocumentId ?? ''
      : initialLatestResult?.decisionDocumentId ?? ''
  );
  const [correctionSubmitting, setCorrectionSubmitting] = useState(false);
  const [correctionFrozen, setCorrectionFrozen] = useState(Boolean(correctionDraft.restored));
  const [correctionError, setCorrectionError] = useState<string | null>(correctionDraft.restored ? unknownOutcome : null);
  const [correctionSuccess, setCorrectionSuccess] = useState(false);

  const isFutureScheduledHearing =
    currentStatus === 'SCHEDULED' && isHearingDateInFutureCairo(hearingDate, effectiveCairoToday);
  const resultFieldsDisabled = isSubmitting || isFrozenRetry;
  const correctionFieldsDisabled = correctionSubmitting || correctionFrozen;
  const resultDirty = currentStatus === 'SCHEDULED' && !isFutureScheduledHearing && !isFrozenRetry &&
    Boolean(decision || summary || attendance || decisionDocumentId || nextDateDisposition !== 'UNDETERMINED' || tasks.length);
  // Keep isFrozenRetry/correctionFrozen out of GuardedLink confirm (T08-TC-03 navigates via breadcrumb
  // while draft is preserved in FormDrafts), but still guard tab close/reload via beforeunload.
  useLeaveGuard(
    resultDirty || (isCorrecting && !correctionFrozen),
    isSubmitting || correctionSubmitting
  );

  useEffect(() => {
    if (viewLocked || savedSuccess || latestResult || isFrozenRetry || !isFutureScheduledHearing) return;
    const rafId = requestAnimationFrame(() => {
      futureRestrictionRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [viewLocked, savedSuccess, latestResult, isFrozenRetry, isFutureScheduledHearing]);

  useEffect(() => {
    if (!isFrozenRetry && !correctionFrozen) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isFrozenRetry, correctionFrozen]);

  const handleAddTask = () => {
    const newTask: FollowUpTaskItem = {
      id: generateClientRequestId('task'),
      title: '',
      dueDate: '',
      priority: 'NORMAL',
    };
    setTasks((prev) => [...prev, newTask]);
  };

  const handleRemoveTask = (taskId: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
    setTaskDateValidityErrors((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    if (validationField === 'tasks') {
      setValidationField(null);
      setValidationError(null);
    }
  };

  const handleUpdateTaskTitle = (taskId: string, title: string) => {
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, title } : t)));
    if (validationField === 'tasks') {
      setValidationField(null);
      setValidationError(null);
    }
  };

  const handleUpdateTaskDue = (taskId: string, dueDate: string) => {
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, dueDate } : t)));
    if (validationField === 'tasks') {
      setValidationField(null);
      setValidationError(null);
    }
  };

  const handleStartNewResult = () => {
    if (isSubmitting) return;
    pendingResult.current = undefined;
    resultDraft.clear();
    setIsFrozenRetry(false);
    setUncertaintyError(null);
    setSessionExpiredFor((prev) => (prev === 'result' ? null : prev));
  };

  const handleStartNewCorrection = () => {
    if (correctionSubmitting) return;
    pendingCorrection.current = undefined;
    correctionDraft.clear();
    setCorrectionFrozen(false);
    setCorrectionError(null);
    setConflictError(null);
    setSessionExpiredFor((prev) => (prev === 'correction' ? null : prev));
  };

  const submitResultRef = useRef(false);
  const submitCorrectionRef = useRef(false);

  const handleSaveResult = async () => {
    if (submitResultRef.current || isSubmitting) return;
    if (!pendingResult.current) {
      if (!decision.trim()) {
        setValidationField('decision');
        setValidationError('منطوق القرار أو نتيجة الجلسة مطلوب');
        document.getElementById('hearing-decision-input')?.focus();
        return;
      }
      if (nextDateDisposition === 'KNOWN' && nextDateValidityError) {
        setValidationField('nextHearingDate');
        setValidationError(nextDateValidityError);
        setDateErrorTrigger((c) => c + 1);
        document.getElementById('next-hearing-date-input')?.focus();
        return;
      }
      if (nextDateDisposition === 'KNOWN' && (!nextHearingDate || nextHearingDate < hearingDate)) {
        setValidationField('nextHearingDate');
        setValidationError('حدد تاريخ الجلسة القادمة بحيث لا يسبق تاريخ الجلسة الحالية');
        document.getElementById('next-hearing-date-input')?.focus();
        return;
      }
      const invalidTaskDue = tasks.find((task) => Boolean(taskDateValidityErrors[task.id]));
      if (invalidTaskDue) {
        setValidationField('tasks');
        setValidationError(taskDateValidityErrors[invalidTaskDue.id]);
        setDateErrorTrigger((c) => c + 1);
        document.getElementById(`task-due-${invalidTaskDue.id}`)?.focus();
        return;
      }
      const invalidTask = tasks.find((task) => !task.title.trim());
      if (invalidTask) {
        setValidationField('tasks');
        setValidationError('أدخل عنوانًا لكل مهمة متابعة أو احذف المهمة الفارغة');
        document.getElementById(`task-title-${invalidTask.id}`)?.focus();
        return;
      }
      pendingResult.current = {
        hearingId,
        expectedVersion: initialVersion,
        decision: decision.trim(),
        summary: summary.trim() || null,
        attendance: attendance.trim() || null,
        ...(canReadDocuments ? { decisionDocumentId: decisionDocumentId || null } : {}),
        nextDateDisposition,
        nextHearing: nextDateDisposition === 'KNOWN'
          ? { hearingDate: nextHearingDate, hearingTime: nextHearingTime || null }
          : null,
        tasks: tasks.map(({ title, dueDate, priority }) => ({ title: title.trim(), dueDate: dueDate || null, priority })),
        idempotencyKey: generateClientRequestId('res'),
      };
      resultDraft.keep(pendingResult.current);
    }
    setValidationField(null);
    setValidationError(null);
    setUncertaintyError(null);
    setConflictError(null);
    setSessionExpiredFor(null);
    submitResultRef.current = true;
    setIsSubmitting(true);
    try {
      const response = await saveHearing<RecordHearingResultResult>(`${endpoint}/result`, pendingResult.current);
      if (response.success || (!isAuthRecoveryCode(response.code) && !isUncertainHearingOutcome(response.code))) {
        pendingResult.current = undefined;
        resultDraft.clear();
      }
      if (!isMountedRef.current) return;
      if (!response.success) {
        if (isAuthRecoveryCode(response.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setIsFrozenRetry(true);
          setSessionExpiredFor('result');
          return;
        }
        if (isUncertainHearingOutcome(response.code)) throw new Error(unknownOutcome);
        pendingResult.current = undefined;
        resultDraft.clear();
        setIsFrozenRetry(false);
        if (response.code === 'CONCURRENCY_CONFLICT' || response.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH') {
          setConflictError(response.error);
          requestAnimationFrame(() => conflictErrorRef.current?.focus());
        } else {
          setValidationError(response.error);
          requestAnimationFrame(() => validationErrorRef.current?.focus());
        }
        return;
      }
      const { hearing, result, nextHearing: savedNext } = response.data;
      const savedNextHasDup = Boolean(savedNext?.duplicateDateWarning);
      pendingResult.current = undefined;
      resultDraft.clear();
      setIsFrozenRetry(false);
      setSessionExpiredFor(null);
      setSavedSuccess(true);
      setSavedDecision(result.decisionText);
      setCurrentStatus(hearing.status);
      setLatestResult({
        ...result,
        correctionReason: result.correctionReason ?? null,
        decisionDocumentId: result.decisionDocumentId ?? null,
        decisionDocument: result.decisionDocument ?? null,
      });
      if (savedNext) {
        setLinkedNext({
          id: savedNext.id,
          date: savedNext.hearingDate,
          status: savedNext.status,
          duplicateDateWarning: savedNextHasDup,
        });
      }
      setSavedNextDuplicateWarning(savedNextHasDup);
      if (savedNextHasDup) {
        requestAnimationFrame(() => {
          showToast('تم حفظ النتيجة — تنبيه: توجد جلسة مجدولة أخرى في نفس يوم الجلسة القادمة لهذا القيد.');
          requestAnimationFrame(() => {
            savedDuplicateWarningRef.current?.focus();
          });
        });
      }
      router.refresh();
    } catch {
      if (isMountedRef.current) {
        setIsFrozenRetry(true);
        setUncertaintyError(unknownOutcome);
      }
    } finally {
      submitResultRef.current = false;
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  };

  const handleSaveCorrection = async () => {
    if (submitCorrectionRef.current || correctionSubmitting) return;
    if (!pendingCorrection.current) {
      if (!latestResult || !correctionReason.trim() || !correctedDecision.trim()) {
        setCorrectionError('سبب التصحيح والمنطوق المصحح مطلوبان');
        if (!correctionReason.trim()) {
          document.getElementById('correction-reason')?.focus();
        } else {
          document.getElementById('corrected-decision')?.focus();
        }
        return;
      }
      pendingCorrection.current = {
        hearingId,
        expectedVersion: latestResult.revision,
        currentResultId: latestResult.id,
        decision: correctedDecision.trim(),
        reason: correctionReason.trim(),
        ...(canReadDocuments ? { decisionDocumentId: correctedDecisionDocumentId || null } : {}),
        idempotencyKey: generateClientRequestId('corr'),
      };
      correctionDraft.keep(pendingCorrection.current);
    }
    setCorrectionError(null);
    setConflictError(null);
    setSessionExpiredFor(null);
    submitCorrectionRef.current = true;
    setCorrectionSubmitting(true);
    try {
      const response = await saveHearing<HearingResultDTO>(`${endpoint}/correct`, pendingCorrection.current);
      if (response.success || (!isAuthRecoveryCode(response.code) && !isUncertainHearingOutcome(response.code))) {
        pendingCorrection.current = undefined;
        correctionDraft.clear();
      }
      if (!isMountedRef.current) return;
      if (!response.success) {
        if (isAuthRecoveryCode(response.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setCorrectionFrozen(true);
          setSessionExpiredFor('correction');
          return;
        }
        if (isUncertainHearingOutcome(response.code)) throw new Error(unknownOutcome);
        pendingCorrection.current = undefined;
        correctionDraft.clear();
        setCorrectionFrozen(false);
        if (response.code === 'CONCURRENCY_CONFLICT' || response.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH') {
          setCorrectionError(null);
          setConflictError(response.error);
          requestAnimationFrame(() => conflictErrorRef.current?.focus());
        } else {
          setCorrectionError(response.error);
          requestAnimationFrame(() => correctionErrorRef.current?.focus());
        }
        return;
      }
      pendingCorrection.current = undefined;
      correctionDraft.clear();
      setCorrectionFrozen(false);
      setSessionExpiredFor(null);
      setCorrectionReason('');
      setCorrectionSuccess(true);
      setIsCorrecting(false);
      setLatestResult({
        ...response.data,
        correctionReason: response.data.correctionReason ?? null,
        decisionDocumentId: canReadDocuments ? (response.data.decisionDocumentId ?? null) : null,
        decisionDocument: canReadDocuments ? (response.data.decisionDocument ?? null) : null,
      });
      router.refresh();
    } catch {
      if (isMountedRef.current) {
        setCorrectionFrozen(true);
        setCorrectionError(unknownOutcome);
      }
    } finally {
      submitCorrectionRef.current = false;
      if (isMountedRef.current) {
        setCorrectionSubmitting(false);
      }
    }
  };

  const retryLoadDocuments = async () => {
    if (!canReadDocuments || isRetryingDocs) return;
    setIsRetryingDocs(true);
    setDocsError(null);
    retryDocsAbortRef.current?.abort();
    const controller = new AbortController();
    retryDocsAbortRef.current = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 15_000);

    try {
      const res = await fetch(`/api/documents?matterId=${encodeURIComponent(matterId)}&limit=100`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const body = (await res.json().catch(() => null)) as
        | { success: true; data: { documents: DocumentDTO[]; total?: number } }
        | { success: false; code?: string; error?: string }
        | null;
      if (isAuthFailureResponse(res, body && !body.success ? body.code : undefined) && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('lawoffice:recheck-session'));
      }
      if (controller.signal.aborted) {
        if (timedOut && isMountedRef.current) {
          setDocsError('انتهت مهلة تحميل مستندات الملف. يرجى المحاولة مرة أخرى.');
        }
        return;
      }
      if (!isMountedRef.current) return;
      if (!res.ok || !body || !body.success) {
        setDocsError(
          (body && !body.success && body.error) || 'تعذر تحميل مستندات الملف الجاهزة من الخادم.'
        );
        return;
      }
      setDocsList(
        body.data.documents
          .filter(
            (d) =>
              !d.archivedAt &&
              d.currentVersionId &&
              d.currentVersion?.isReady &&
              (!d.proceedingId || d.proceedingId === proceedingId) &&
              (!d.hearingId || d.hearingId === hearingId)
          )
          .map((d) => ({
            id: d.id,
            title: d.title,
            documentType: d.documentType,
            currentVersionId: d.currentVersionId,
            scanStatus: d.currentVersion!.scanStatus,
            scanStatusLabel: d.currentVersion!.scanStatusLabel,
            proceedingId: d.proceedingId,
            hearingId: d.hearingId,
          }))
      );
      setDocsOverflow(
        typeof body.data.total === 'number'
          ? body.data.total > body.data.documents.length
          : false
      );
      setTotalDocsCount(
        typeof body.data.total === 'number' ? body.data.total : body.data.documents.length
      );
      setDocsError(null);
    } catch {
      if (controller.signal.aborted && !timedOut) return;
      if (isMountedRef.current) {
        setDocsError(
          timedOut
            ? 'انتهت مهلة تحميل مستندات الملف. يرجى المحاولة مرة أخرى.'
            : 'تعذر تحميل مستندات الملف بسبب انقطاع الاتصال.'
        );
      }
    } finally {
      clearTimeout(timeoutId);
      if (isMountedRef.current && retryDocsAbortRef.current === controller) {
        retryDocsAbortRef.current = null;
        setIsRetryingDocs(false);
      }
    }
  };

  const outcomeSummary = buildHearingOutcomeSummaryModel({
    mode: 'outcome',
    decision,
    nextDateDisposition,
    nextHearingDate,
    nextHearingTime,
    tasks,
  });

  const correctionSummary = buildHearingOutcomeSummaryModel({
    mode: 'correction',
    decision: correctedDecision,
    reason: correctionReason,
  });

  const nextHearingDuplicateMatches =
    nextDateDisposition === 'KNOWN' && nextHearingDate
      ? findSameDayScheduledDuplicates(otherScheduledHearings, {
          proceedingId,
          targetDate: nextHearingDate,
          excludeHearingId: hearingId,
        })
      : [];

  const isPreservedDecisionDocExcluded =
    Boolean(latestResult?.decisionDocument) &&
    !docsError &&
    !docsList.some((doc) => doc.id === latestResult?.decisionDocument?.id);

  const correctionSelectableDocuments =
    latestResult?.decisionDocument &&
    !docsList.some((doc) => doc.id === latestResult.decisionDocument?.id)
      ? [latestResult.decisionDocument, ...docsList]
      : docsList;

  return (
    <div className="max-w-3xl mx-auto space-y-6 pb-12" dir="rtl" lang="ar-EG">
      {/* Navigation Breadcrumb */}
      <nav aria-label="مسار التنقل" className="text-xs text-[#586B65] flex items-center gap-1.5 flex-wrap">
        <Link href={`/matters/${matterId}`} className="hover:text-[#15594B] hover:underline font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
          <bdi dir="ltr">{matterFileCode}</bdi>
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href={`/matters/${matterId}/proceedings/${proceedingId}`}
          className="hover:text-[#15594B] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded"
        >
          القيد القضائي
        </Link>
        <span aria-hidden="true">/</span>
        <Link href={`/hearings/${hearingId}`} className="hover:text-[#15594B] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
          جلسة {formatHearingDateDisplay(hearingDate)}
        </Link>
        <span aria-hidden="true">/</span>
        <span className="text-[#182E2A] font-semibold">تسجيل النتيجة</span>
      </nav>

      {/* Header Card */}
      <div className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E8F2ED] pb-3">
          <div className="space-y-0.5">
            <h1 className="text-lg sm:text-xl font-bold text-[#182E2A] flex items-center gap-2">
              <span>تسجيل قرار ونتيجة الجلسة</span>
            </h1>
            <div className="text-base font-bold text-[#15594B] [overflow-wrap:anywhere]" data-testid="result-proceeding-identity">
              <p>{matterTitle}</p>
              <p>{PROCEEDING_INSTANCE_LABELS[proceedingInstance]} · {proceedingNumber
                ? <>رقم <bdi dir="ltr">{proceedingNumber}</bdi>{proceedingYear ? <> لسنة <bdi dir="ltr">{proceedingYear}</bdi></> : ' · السنة غير محددة'}</>
                : 'رقم القيد غير مستكمل'}</p>
            </div>
            <p className="text-sm text-[#586B65]">
              جلسة يوم <span className="font-semibold text-[#182E2A]">{formatHearingDateDisplay(hearingDate)}</span>
              {' • '}
              {hearingTime ? (
                <span>{renderArabicTimeLabel(formatHearingTimeDisplay(hearingTime))}</span>
              ) : (
                <span data-testid="hearing-unknown-time" className="italic text-[#586B65]">
                  الساعة غير محددة
                </span>
              )}
            </p>
          </div>
          <div className="text-xs text-[#586B65]">
            <span className="font-semibold">{courtName}</span>
            {circuit && <span> — {circuit}</span>}
          </div>
        </div>
        {purpose && (
          <p className="text-xs text-[#586B65]">
            <span className="font-semibold">الغرض الأساسي:</span> {purpose}
          </p>
        )}
      </div>

      {/* Concurrency Conflict Banner (T08-TC-05) */}
      {conflictError && (
        <div
          ref={conflictErrorRef}
          tabIndex={-1}
          role="alert"
          data-testid="conflict-error-banner"
          className="p-4 bg-[var(--diwan-danger-bg)] border border-[var(--diwan-danger)]/40 rounded-[9px] text-xs text-[var(--diwan-danger)] space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-danger)]"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>تضارب في تحديث السجل</span>
          </div>
          <p className="leading-relaxed [overflow-wrap:anywhere]">
            {conflictError}
          </p>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-[var(--diwan-danger)] text-[var(--diwan-paper)] font-bold rounded-[9px] hover:opacity-90 transition-opacity min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-danger)] focus-visible:ring-offset-2"
            >
              تحديث الصفحة الآن
            </button>
          </div>
        </div>
      )}

      {/* Non-conflict result error surfaced when result form is hidden (e.g. status or date changed before retry) */}
      {!conflictError && validationError && (savedSuccess || currentStatus !== 'SCHEDULED' || (isFutureScheduledHearing && !isFrozenRetry)) && (
        <div
          ref={validationErrorRef}
          tabIndex={-1}
          role="alert"
          data-testid="hearing-result-error-banner"
          className="p-4 bg-[var(--diwan-danger-bg)] border border-[var(--diwan-danger)]/40 rounded-[9px] text-xs text-[var(--diwan-danger)] font-semibold [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-danger)]"
        >
          {validationError}
        </div>
      )}

      {/* Session Expiry Recovery Banner */}
      {sessionExpiredFor && (
        <div
          role="alert"
          data-testid="hearing-session-recovery-alert"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-amber-900 space-y-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>انتهت صلاحية الجلسة أو يلزم استكمال التحقق</span>
          </div>
          <p className="leading-relaxed">
            البيانات ما زالت في هذه الصفحة فقط ولم يتأكد حفظها بعد — لا تغلق الصفحة. سجّل الدخول في نافذة جديدة ثم أعد المحاولة بنفس الطلب، وتحقق من سجل الجلسة قبل بدء طلب جديد.
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <a
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="hearing-session-login-link"
              className="px-3 py-2 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] hover:bg-[#114252] transition-colors inline-flex items-center min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
            </a>
            <button
              type="button"
              onClick={sessionExpiredFor === 'correction' ? handleSaveCorrection : handleSaveResult}
              disabled={isSubmitting || correctionSubmitting}
              data-testid="hearing-session-retry-btn"
              className="px-3 py-2 border border-[#15594B] text-[#15594B] bg-white text-xs font-semibold rounded-[9px] hover:bg-[#F7F8F5] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إعادة المحاولة بنفس الطلب
            </button>
            <button
              type="button"
              onClick={sessionExpiredFor === 'correction' ? handleStartNewCorrection : handleStartNewResult}
              disabled={isSubmitting || correctionSubmitting}
              data-testid="hearing-session-start-new-btn"
              className="px-3 py-2 border border-[#E1E5DF] text-[#182E2A] bg-white text-xs font-semibold rounded-[9px] hover:bg-[#F7F8F5] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}

      {/* Uncertainty / Network Disconnection Banner (T08-TC-03 & T08-TC-07) */}
      {!sessionExpiredFor && (uncertaintyError || isFrozenRetry) && (
        <div
          role="alert"
          data-testid="uncertainty-error-banner"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 space-y-2"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>تعذّر تأكيد الحفظ</span>
          </div>
          <p className="leading-relaxed">
            {uncertaintyError}
          </p>
          <div className="pt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSaveResult}
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="record-result-retry-btn"
              className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] transition-colors min-h-[44px] flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              <span>إعادة المحاولة وحفظ النتيجة</span>
            </button>
            <button
              type="button"
              onClick={handleStartNewResult}
              disabled={isSubmitting}
              data-testid="record-result-start-new-btn"
              className="px-4 py-2 bg-white border border-[#E1E5DF] text-[#182E2A] font-semibold rounded-[9px] hover:bg-[#F7F8F5] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}

      {/* Success Banner */}
      {savedSuccess && (
        <div
          role="status"
          aria-live="polite"
          data-testid="save-success-banner"
          className="p-4 bg-emerald-50 border border-emerald-300 rounded-[9px] text-xs text-emerald-900 space-y-2 diwan-appear"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <DiwanCheckmark animate className="w-5 h-5 text-emerald-700" dataTestId="hearing-result-success-check" />
            <span>تم حفظ النتيجة بنجاح!</span>
          </div>
          <p className="font-semibold text-emerald-800 [overflow-wrap:anywhere]">{savedDecision}</p>
          {canReadDocuments && latestResult?.decisionDocumentId && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="font-semibold text-emerald-900">مستند القرار المرتبط:</span>
              <Link
                href={`/documents/${latestResult.decisionDocumentId}`}
                data-testid="hearing-decision-document-link"
                className="inline-flex flex-wrap items-center gap-2 px-3 py-1.5 bg-white border border-emerald-300 rounded-[9px] text-[#15594B] font-semibold hover:bg-emerald-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <bdi className="[overflow-wrap:anywhere]">
                  {latestResult.decisionDocument?.title ?? 'عرض مستند القرار'}
                </bdi>
                {latestResult.decisionDocument && (
                  <span className="text-[11px] text-[#586B65]">
                    ({DOCUMENT_TYPE_LABELS_AR[latestResult.decisionDocument.documentType]})
                  </span>
                )}
                {latestResult.decisionDocument?.scanStatusLabel &&
                  shouldShowEverydayScanAlert(latestResult.decisionDocument.scanStatus) && (
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-[9px] text-[11px] font-semibold border ${getLinkableDocumentScanBadgeClass(latestResult.decisionDocument)}`}
                    >
                      {latestResult.decisionDocument.scanStatusLabel}
                    </span>
                  )}
              </Link>
            </div>
          )}
          <div className="pt-1 flex flex-wrap gap-2">
            {hasCustomReturn && (
              <Link
                href={safeReturnTo}
                data-testid="hearing-result-return-link"
                className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0D473B] text-white rounded-[9px] text-xs font-bold min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
              >
                {returnLabel}
              </Link>
            )}
            <Link
              href={detailHref}
              className={`px-3 py-1.5 rounded-[9px] text-xs font-bold min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1 ${
                hasCustomReturn
                  ? 'bg-white border border-emerald-700 text-emerald-900'
                  : 'bg-emerald-700 text-white'
              }`}
            >
              عرض تفاصيل الجلسة
            </Link>
            {latestResult && (
              <button
                type="button"
                data-testid="post-save-correct-result-button"
                onClick={() => {
                  setSavedSuccess(false);
                  setIsCorrecting(true);
                  setCorrectionReason('');
                  setCorrectionSuccess(false);
                  setCorrectionError(null);
                  setConflictError(null);
                  setCorrectedDecision(latestResult.decisionText || savedDecision);
                  setCorrectedDecisionDocumentId(latestResult.decisionDocumentId ?? '');
                }}
                className="px-3 py-1.5 bg-white border border-emerald-700 text-emerald-900 rounded-[9px] text-xs font-bold min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                تصحيح النتيجة المسجلة
              </button>
            )}
          </div>
        </div>
      )}
      {linkedNext && (
        <div className="rounded-[8px] border border-[#E1E5DF] bg-white p-4 text-sm flex flex-wrap items-center gap-2">
          <Link href={`/hearings/${linkedNext.id}`} data-testid="linked-next-hearing" className="font-bold text-[#15594B] underline inline-flex items-center min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
            الجلسة المرتبطة {formatHearingDateDisplay(linkedNext.date)} ({HEARING_STATUS_LABELS[linkedNext.status]})
          </Link>
          <span aria-hidden="true">·</span>
          <Link href={`/matters/${matterId}/proceedings/${proceedingId}`} className="text-[#15594B] underline inline-flex items-center min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
            عرض الموعد أو تغييره من القيد
          </Link>
        </div>
      )}

      {(savedNextDuplicateWarning || linkedNext?.duplicateDateWarning) && (
        <div
          ref={savedDuplicateWarningRef}
          tabIndex={-1}
          role="alert"
          data-testid="next-hearing-saved-duplicate-warning"
          className="rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-4 text-xs text-[var(--diwan-pending)] space-y-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-pending)]"
        >
          <p className="font-bold text-sm">تنبيه: توجد جلسة أخرى في نفس اليوم</p>
          <p className="leading-relaxed [overflow-wrap:anywhere]">
            تم حفظ النتيجة والجلسة القادمة بنجاح، ولكن توجد جلسة مجدولة أخرى في نفس اليوم
            {linkedNext?.date ? ` (${formatHearingDateDisplay(linkedNext.date)})` : ''} لهذا القيد. يُرجى مراجعة جدول الجلسات إذا لم يكن التكرار مقصوداً.
          </p>
        </div>
      )}

      {/* Correction Success Banner */}
      {correctionSuccess && (
        <div
          role="status"
          aria-live="polite"
          className="p-3 bg-emerald-50 border border-emerald-300 rounded-[9px] text-xs text-emerald-900 font-bold flex items-center gap-2 diwan-appear"
        >
          <DiwanCheckmark animate className="w-4 h-4 text-emerald-700" dataTestId="hearing-correction-success-check" />
          <span>تم حفظ التصحيح بنجاح!</span>
        </div>
      )}

      {/* When Hearing Already Has a Persisted Result -> Display Result & Correction Option */}
      {(currentStatus === 'COMPLETED' || latestResult) && !savedSuccess && (
        <div className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-4">
          <div className="flex items-center justify-between border-b border-[#E8F2ED] pb-3">
            <div className="space-y-0.5">
              <h2 className="text-base font-bold text-[#182E2A] flex items-center gap-2">
                <span>النتيجة المسجلة الحالية</span>
              </h2>
              <span className="text-xs text-[#586B65]">
                {(latestResult?.revision ?? 1) > 1
                  ? `تم تصحيحها — مراجعة ${latestResult?.revision}`
                  : 'النتيجة المسجلة'}
              </span>
            </div>
            {!isCorrecting && !isFrozenRetry && latestResult && (
              <button
                type="button"
                onClick={() => {
                  setIsCorrecting(true);
                  setCorrectionReason('');
                  setCorrectionSuccess(false);
                  setCorrectionError(null);
                  setConflictError(null);
                  setCorrectedDecision(latestResult?.decisionText || '');
                  setCorrectedDecisionDocumentId(latestResult?.decisionDocumentId ?? '');
                }}
                data-testid="correct-result-button"
                className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                تصحيح نتيجة الجلسة
              </button>
            )}
          </div>

          <div className="p-4 bg-teal-50 border border-teal-200 rounded-[9px] space-y-1">
            <span className="text-xs font-bold text-[#15594B] block">قرار المحكمة:</span>
            <p
              data-testid="persisted-decision-text"
              className="text-sm font-bold text-[#182E2A] whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]"
            >
              {latestResult?.decisionText}
            </p>
          </div>

          {canReadDocuments && latestResult?.decisionDocumentId && (
            <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] text-xs flex flex-wrap items-center gap-2">
              <span className="font-bold text-[#586B65]">مستند القرار المرتبط:</span>
              <Link
                href={`/documents/${latestResult.decisionDocumentId}`}
                data-testid="hearing-decision-document-link"
                className="inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[9px] bg-white border border-[#E1E5DF] text-[#15594B] hover:bg-[#E8F2ED] font-semibold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <bdi className="[overflow-wrap:anywhere]">
                  {latestResult.decisionDocument?.title ?? 'عرض مستند القرار'}
                </bdi>
                {latestResult.decisionDocument && (
                  <span className="text-[11px] text-[#586B65]">
                    ({DOCUMENT_TYPE_LABELS_AR[latestResult.decisionDocument.documentType]})
                  </span>
                )}
                {latestResult.decisionDocument?.scanStatusLabel &&
                  shouldShowEverydayScanAlert(latestResult.decisionDocument.scanStatus) && (
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-[9px] text-[11px] font-semibold border ${getLinkableDocumentScanBadgeClass(latestResult.decisionDocument)}`}
                    >
                      {latestResult.decisionDocument.scanStatusLabel}
                    </span>
                  )}
              </Link>
            </div>
          )}

          {history.some((result) => result.revision < (latestResult?.revision ?? 0)) && (
            <DiwanDetailsDisclosure
              summary="مراجعات النتيجة السابقة"
              className="rounded-[9px] border border-[#E1E5DF] p-2 text-xs"
            >
              {history.filter((result) => result.revision < (latestResult?.revision ?? 0)).map((result) => (
                <div key={result.revision} className="border-t border-[#E8F2ED] py-2 first:border-t-0">
                  <p className="font-semibold">مراجعة {result.revision}</p>
                  <p className="whitespace-pre-wrap">{result.decisionText}</p>
                  {result.correctionReason && <p>{result.correctionReason}</p>}
                </div>
              ))}
            </DiwanDetailsDisclosure>
          )}
          {latestResult?.correctionReason && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-[9px] text-xs text-amber-900">
              <span className="font-bold">سبب التصحيح السابق: </span>
              <span>{latestResult.correctionReason}</span>
            </div>
          )}

          {/* Inline Result Correction Form (T08-TC-05) */}
          {isCorrecting && (
            <div className="pt-4 border-t border-[#E8F2ED] space-y-4">
              <h3 className="font-bold text-sm text-[#182E2A]">إجراء تصحيح رسمي على النتيجة</h3>
              {correctionError && (
                <p
                  ref={correctionErrorRef}
                  tabIndex={-1}
                  id="hearing-correction-error"
                  role="alert"
                  className="rounded-[9px] border border-[var(--diwan-danger)]/40 bg-[var(--diwan-danger-bg)] p-2.5 text-xs text-[var(--diwan-danger)] font-semibold [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-danger)]"
                >
                  {correctionError}
                </p>
              )}
              <div className="space-y-1 text-xs">
                <label htmlFor="correction-reason" className="block font-bold text-[#182E2A]">
                  سبب التصحيح <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="correction-reason"
                  name="correctionReason"
                  rows={2}
                  required
                  placeholder="أدخل سبب تصحيح نتيجة الجلسة (إلزامي للتوثيق)"
                  value={correctionReason}
                  onChange={(e) => setCorrectionReason(e.target.value)}
                  disabled={correctionFieldsDisabled}
                  aria-invalid={Boolean(correctionError) && !correctionReason.trim()}
                  aria-describedby={correctionError && !correctionReason.trim() ? 'hearing-correction-error' : undefined}
                  className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
              </div>

              <div className="space-y-1 text-xs">
                <label htmlFor="corrected-decision" className="block font-bold text-[#182E2A]">
                  المنطوق المصحح <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="corrected-decision"
                  name="correctedDecision"
                  rows={3}
                  required
                  placeholder="أدخل منطوق القرار أو النتيجة المصححة"
                  value={correctedDecision}
                  onChange={(e) => setCorrectedDecision(e.target.value)}
                  disabled={correctionFieldsDisabled}
                  aria-invalid={Boolean(correctionError) && !correctedDecision.trim()}
                  aria-describedby={correctionError && !correctedDecision.trim() ? 'hearing-correction-error' : undefined}
                  className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
              </div>

              {canReadDocuments && (
                <div className="space-y-1 text-xs">
                  <label htmlFor="correction-decision-document-select" className="block font-bold text-[#182E2A]">
                    مستند القرار المرتبط (اختياري)
                  </label>
                  <select
                    id="correction-decision-document-select"
                    data-testid="hearing-decision-document-select"
                    value={correctedDecisionDocumentId}
                    onChange={(e) => setCorrectedDecisionDocumentId(e.target.value)}
                    disabled={correctionFieldsDisabled}
                    className="w-full max-w-full min-w-0 p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                  >
                    <option value="">بدون مستند قرار مرتبط (اختياري)</option>
                    {correctionSelectableDocuments.map((doc) => {
                      const isArchivedPreserved =
                        isPreservedDecisionDocExcluded &&
                        doc.id === latestResult?.decisionDocument?.id;
                      return (
                        <option key={doc.id} value={doc.id}>
                          {doc.title} — {DOCUMENT_TYPE_LABELS_AR[doc.documentType]}
                          {isArchivedPreserved ? ' (مؤرشف)' : ''}
                        </option>
                      );
                    })}
                  </select>
                  {docsOverflow && !docsError && (
                    <div
                      role="status"
                      aria-live="polite"
                      data-testid="hearing-documents-overflow-notice"
                      className="mt-1.5 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] px-3 py-2 text-xs text-[var(--diwan-pending)] leading-relaxed [overflow-wrap:anywhere]"
                    >
                      {totalDocsCount > 0
                        ? `تُعرض أول 100 مستند من إجمالي ${totalDocsCount} مستند مسجل في هذا الملف. لربط مستند آخر، يُرجى فتحه من أرشيف المستندات.`
                        : 'تُعرض أول 100 مستند مسجل في هذا الملف فقط. لربط مستند آخر، يُرجى فتحه من أرشيف المستندات.'}
                    </div>
                  )}
                  {docsError && (
                    <div
                      role="alert"
                      data-testid="hearing-documents-load-error"
                      className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-red-200 bg-red-50 px-3 py-2 text-xs text-[#A4262C]"
                    >
                      <span>{docsError}</span>
                      <button
                        type="button"
                        disabled={isRetryingDocs}
                        onClick={() => void retryLoadDocuments()}
                        className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-semibold rounded-[9px] min-h-[44px] shrink-0 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        {isRetryingDocs ? 'جارٍ التحميل...' : 'إعادة المحاولة'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {correctionSummary && correctionSummary.mode === 'correction' && (
                <div
                  role="region"
                  aria-label="ملخص تصحيح النتيجة قبل الحفظ"
                  data-testid="correction-summary-banner"
                  className="rounded-[12px] border border-[#D7E0D9] bg-[#E9F3ED]/65 text-[#162E2A] overflow-hidden"
                >
                  <div className="px-4 py-2.5 border-b border-[#D7E0D9] flex items-center gap-2 text-sm font-bold text-[#162E2A]">
                    <IconGavel className="w-4 h-4 text-[#15594B] shrink-0" aria-hidden="true" />
                    <span>ملخص تصحيح النتيجة</span>
                  </div>
                  <dl className="divide-y divide-[#D7E0D9] text-sm">
                    {correctionSummary.reason && (
                      <div className="px-4 py-2.5 space-y-0.5">
                        <dt className="text-sm font-semibold text-[#586E68]">سبب التصحيح</dt>
                        <dd className="text-[#162E2A] [overflow-wrap:anywhere] whitespace-pre-wrap">
                          <bdi dir="auto">{correctionSummary.reason}</bdi>
                        </dd>
                      </div>
                    )}
                    {correctionSummary.decision && (
                      <div className="px-4 py-2.5 space-y-0.5">
                        <dt className="text-sm font-semibold text-[#586E68]">المنطوق المصحح</dt>
                        <dd className="font-semibold text-[#162E2A] [overflow-wrap:anywhere] whitespace-pre-wrap">
                          <bdi dir="auto">{correctionSummary.decision}</bdi>
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                {correctionFrozen && !correctionSubmitting && (
                  <button
                    type="button"
                    onClick={handleStartNewCorrection}
                    data-testid="correction-start-new-btn"
                    className="px-4 py-2 bg-white border border-[#E1E5DF] hover:bg-[#F7F8F5] text-[#182E2A] text-xs font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    بدء طلب جديد
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    pendingCorrection.current = undefined;
                    correctionDraft.clear();
                    setCorrectionFrozen(false);
                    setSessionExpiredFor((prev) => (prev === 'correction' ? null : prev));
                    setIsCorrecting(false);
                    setCorrectionReason('');
                    setCorrectionError(null);
                    setConflictError(null);
                  }}
                  disabled={correctionSubmitting}
                  className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-xs font-semibold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  إلغاء
                </button>
                <button
                  type="button"
                  onClick={handleSaveCorrection}
                  disabled={correctionSubmitting}
                  aria-busy={correctionSubmitting}
                  data-testid="save-correction-btn"
                  className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] min-h-[44px] inline-flex items-center gap-2 diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  {correctionSubmitting && (
                    <IconRefresh className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />
                  )}
                  <span>
                    {correctionSubmitting ? 'جارٍ الحفظ…' : correctionFrozen ? 'إعادة محاولة حفظ التصحيح' : 'حفظ التصحيح'}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Unavailable Result Notice for Cancelled / Rescheduled Hearings */}
      {!savedSuccess && !latestResult && !isFrozenRetry && (currentStatus === 'CANCELLED' || currentStatus === 'RESCHEDULED') && (
        <div
          data-testid="hearing-result-unavailable-banner"
          className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-3 text-xs text-[#182E2A]"
        >
          <p className="font-bold text-sm">
            لا يمكن تسجيل نتيجة لهذه الجلسة لأن حالتها «{HEARING_STATUS_LABELS[currentStatus]}».
          </p>
          <p className="text-[#586B65] leading-relaxed">
            الجلسات الملغاة أو المعاد جدولتها لم تنعقد ولا يُسجل لها منطوق قرار.
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            {hasCustomReturn && (
              <Link
                href={safeReturnTo}
                data-testid="hearing-result-unavailable-return-link"
                className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                {returnLabel}
              </Link>
            )}
            <Link
              href={detailHref}
              className={`px-4 py-2 font-bold rounded-[9px] min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                hasCustomReturn
                  ? 'bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] border border-[#E1E5DF]'
                  : 'bg-[#15594B] hover:bg-[#0E4338] text-white'
              }`}
            >
              العودة لتفاصيل الجلسة
            </Link>
            <Link
              href={`/matters/${matterId}/proceedings/${proceedingId}`}
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              عرض القيد القضائي
            </Link>
          </div>
        </div>
      )}

      {/* Future Hearing Restriction Banner (DIWAN-07) */}
      {!savedSuccess && !latestResult && !isFrozenRetry && isFutureScheduledHearing && (
        <div
          ref={futureRestrictionRef}
          tabIndex={-1}
          role="alert"
          data-testid="future-hearing-result-restricted-banner"
          className="rounded-[8px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-6 shadow-xs space-y-3 text-xs text-[var(--diwan-pending)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-pending)]"
        >
          <p className="font-bold text-sm">لا يمكن تسجيل نتيجة الجلسة قبل حلول موعدها</p>
          <p className="leading-relaxed [overflow-wrap:anywhere]">
            موعد هذه الجلسة هو {formatHearingDateDisplay(hearingDate)}، وتاريخ اليوم بتوقيت القاهرة هو{' '}
            {formatHearingDateDisplay(effectiveCairoToday)}. يبدأ تسجيل قرار ونتيجة الجلسة مع بداية يوم انعقادها بتوقيت القاهرة.
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            {hasCustomReturn && (
              <Link
                href={safeReturnTo}
                data-testid="future-hearing-return-link"
                className="px-4 py-2 bg-[var(--diwan-action)] hover:bg-[var(--diwan-action-hover)] text-white font-bold rounded-[9px] min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pine)]"
              >
                {returnLabel}
              </Link>
            )}
            <Link
              href={detailHref}
              className={`px-4 py-2 font-bold rounded-[9px] min-h-[44px] inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pine)] ${
                hasCustomReturn
                  ? 'bg-[var(--diwan-paper)] border border-[var(--diwan-divider)] text-[var(--diwan-ink)] hover:opacity-90'
                  : 'bg-[var(--diwan-action)] hover:bg-[var(--diwan-action-hover)] text-white'
              }`}
            >
              العودة لتفاصيل الجلسة
            </Link>
            <Link
              href={`/matters/${matterId}/proceedings/${proceedingId}`}
              className="px-4 py-2 bg-[var(--diwan-paper)] border border-[var(--diwan-divider)] text-[var(--diwan-ink)] font-semibold rounded-[9px] min-h-[44px] inline-flex items-center hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pine)]"
            >
              عرض القيد القضائي
            </Link>
            <button
              type="button"
              onClick={() => router.refresh()}
              className="px-4 py-2 bg-[var(--diwan-paper)] border border-[var(--diwan-pending)]/40 text-[var(--diwan-pending)] font-semibold rounded-[9px] min-h-[44px] inline-flex items-center hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-pending)]"
            >
              تحديث الصفحة
            </button>
          </div>
        </div>
      )}

      {/* Main Result Entry Form (When not yet completed or submitting) */}
      {!savedSuccess && ((currentStatus === 'SCHEDULED' && !isFutureScheduledHearing) || isFrozenRetry) && (
        <div className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-5">
          {validationError && (
            <div
              ref={validationErrorRef}
              tabIndex={-1}
              id="hearing-result-validation-error"
              data-testid="hearing-result-validation-error"
              role="alert"
              className="p-3 bg-[var(--diwan-danger-bg)] border border-[var(--diwan-danger)]/40 rounded-[9px] text-xs text-[var(--diwan-danger)] font-semibold [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--diwan-danger)]"
            >
              {validationError}
            </div>
          )}

          {/* Decision / Ruling Input (Required) */}
          <div className="space-y-1 text-xs">
            <label htmlFor="hearing-decision-input" className="block font-bold text-[#182E2A]">
              منطوق القرار أو نتيجة الجلسة <span className="text-red-600">*</span>
            </label>
            <textarea
              id="hearing-decision-input"
              name="decision"
              rows={3}
              required
              placeholder="مثال: تأجيل لتقديم مذكرة ومستندات، أو حجز للحكم لجلسة..."
              value={decision}
              onChange={(e) => {
                setDecision(e.target.value);
                if (validationField === 'decision') setValidationField(null);
              }}
              disabled={resultFieldsDisabled}
              aria-invalid={validationField === 'decision'}
              aria-describedby={validationField === 'decision' ? 'hearing-result-validation-error' : undefined}
              data-testid="hearing-decision-textarea"
              className="w-full p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] leading-relaxed"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
            <label className="space-y-1 font-semibold">
              <span>ملخص الجلسة (اختياري)</span>
              <textarea value={summary} maxLength={1000} disabled={resultFieldsDisabled} onChange={(event) => setSummary(event.target.value)} className="w-full rounded-[9px] border border-[#E1E5DF] p-2 min-h-[44px] text-base focus:outline-none focus:ring-2 focus:ring-[#15594B]" />
            </label>
            <label className="space-y-1 font-semibold">
              <span>الحضور (اختياري)</span>
              <input value={attendance} maxLength={500} disabled={resultFieldsDisabled} onChange={(event) => setAttendance(event.target.value)} className="w-full rounded-[9px] border border-[#E1E5DF] p-2 min-h-[44px] text-base focus:outline-none focus:ring-2 focus:ring-[#15594B]" />
            </label>
          </div>

          {canReadDocuments && (
            <div className="space-y-1 text-xs">
              <label htmlFor="hearing-decision-document-select" className="block font-bold text-[#182E2A]">
                مستند القرار المرتبط (اختياري)
              </label>
              <select
                id="hearing-decision-document-select"
                data-testid="hearing-decision-document-select"
                value={decisionDocumentId}
                onChange={(e) => setDecisionDocumentId(e.target.value)}
                disabled={resultFieldsDisabled}
                className="w-full max-w-full min-w-0 p-2.5 bg-white border border-[#E1E5DF] rounded-[9px] text-base text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                <option value="">بدون مستند قرار مرتبط (اختياري)</option>
                {docsList.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.title} — {DOCUMENT_TYPE_LABELS_AR[doc.documentType]}
                  </option>
                ))}
              </select>
              {docsOverflow && !docsError && (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="hearing-documents-overflow-notice"
                  className="mt-1.5 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] px-3 py-2 text-xs text-[var(--diwan-pending)] leading-relaxed [overflow-wrap:anywhere]"
                >
                  {totalDocsCount > 0
                    ? `تُعرض أول 100 مستند من إجمالي ${totalDocsCount} مستند مسجل في هذا الملف. لربط مستند آخر، يُرجى فتحه من أرشيف المستندات.`
                    : 'تُعرض أول 100 مستند مسجل في هذا الملف فقط. لربط مستند آخر، يُرجى فتحه من أرشيف المستندات.'}
                </div>
              )}
              {docsError && (
                <div
                  role="alert"
                  data-testid="hearing-documents-load-error"
                  className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-red-200 bg-red-50 px-3 py-2 text-xs text-[#A4262C]"
                >
                  <span>{docsError}</span>
                  <button
                    type="button"
                    disabled={isRetryingDocs}
                    onClick={() => void retryLoadDocuments()}
                    className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-semibold rounded-[9px] min-h-[44px] shrink-0 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    {isRetryingDocs ? 'جارٍ التحميل...' : 'إعادة المحاولة'}
                  </button>
                </div>
              )}
            </div>
          )}
          {/* Next Date Radio Group */}
          <fieldset className="space-y-2 p-3.5 bg-slate-50 border border-slate-200 rounded-[9px] text-xs min-w-0">
            <legend className="font-bold text-[#182E2A] px-1">
              هل تقرر تأجيل الجلسة لموعد قادم؟ <span className="text-red-600">*</span>
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label
                className={`p-2.5 rounded-[9px] border text-center cursor-pointer transition-colors flex items-center justify-center gap-1.5 min-h-[44px] focus-within:ring-2 focus-within:ring-[#15594B] focus-within:ring-offset-1 ${
                  nextDateDisposition === 'KNOWN'
                    ? 'bg-[#15594B] text-white border-[#15594B] font-bold'
                    : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-gray-50'
                }`}
              >
                <input
                  type="radio"
                  name="nextDateDisposition"
                  value="KNOWN"
                  checked={nextDateDisposition === 'KNOWN'}
                  disabled={resultFieldsDisabled}
                  onChange={() => setNextDateDisposition('KNOWN')}
                  className="sr-only"
                />
                {nextDateDisposition === 'KNOWN' && (
                  <IconCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span>نعم، يوجد موعد قادم (تأجيل لتاريخ محدد)</span>
              </label>

              <label
                className={`p-2.5 rounded-[9px] border text-center cursor-pointer transition-colors flex items-center justify-center gap-1.5 min-h-[44px] focus-within:ring-2 focus-within:ring-[#15594B] focus-within:ring-offset-1 ${
                  nextDateDisposition === 'UNDETERMINED'
                    ? 'bg-[#15594B] text-white border-[#15594B] font-bold'
                    : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-gray-50'
                }`}
              >
                <input
                  type="radio"
                  name="nextDateDisposition"
                  value="UNDETERMINED"
                  checked={nextDateDisposition === 'UNDETERMINED'}
                  disabled={resultFieldsDisabled}
                  onChange={() => {
                    setNextDateDisposition('UNDETERMINED');
                    setNextDateValidityError(null);
                  }}
                  className="sr-only"
                />
                {nextDateDisposition === 'UNDETERMINED' && (
                  <IconCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span>لم يحدد موعد بعد</span>
              </label>

              <label
                className={`p-2.5 rounded-[9px] border text-center cursor-pointer transition-colors flex items-center justify-center gap-1.5 min-h-[44px] focus-within:ring-2 focus-within:ring-[#15594B] focus-within:ring-offset-1 ${
                  nextDateDisposition === 'NONE'
                    ? 'bg-[#15594B] text-white border-[#15594B] font-bold'
                    : 'bg-white text-[#182E2A] border-[#E1E5DF] hover:bg-gray-50'
                }`}
              >
                <input
                  type="radio"
                  name="nextDateDisposition"
                  value="NONE"
                  checked={nextDateDisposition === 'NONE'}
                  disabled={resultFieldsDisabled}
                  onChange={() => {
                    setNextDateDisposition('NONE');
                    setNextDateValidityError(null);
                  }}
                  className="sr-only"
                />
                {nextDateDisposition === 'NONE' && (
                  <IconCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span>لا توجد جلسة أخرى (انتهت الدعوى / حجز للحكم)</span>
              </label>
            </div>

            {/* Next Date Input */}
            {nextDateDisposition === 'KNOWN' && (
              <div className="pt-2">
                <label htmlFor="next-hearing-date-input" className="block font-bold text-[#182E2A] mb-1">
                  تاريخ الجلسة القادمة <span className="text-red-600">*</span>
                </label>
                <ArabicDateField
                  id="next-hearing-date-input"
                  name="nextHearingDate"
                  required
                  value={nextHearingDate}
                  onChange={(nextIso) => {
                    setNextHearingDate(nextIso);
                    if (validationField === 'nextHearingDate') setValidationField(null);
                  }}
                  onValidityChange={(isValid, err) => {
                    setNextDateValidityError(isValid ? null : (err ?? 'تاريخ الجلسة القادمة غير صالح.'));
                    if (isValid && validationField === 'nextHearingDate') {
                      setValidationField(null);
                      setValidationError(null);
                    }
                  }}
                  showErrorTrigger={dateErrorTrigger}
                  disabled={resultFieldsDisabled}
                  min={hearingDate}
                  ariaInvalid={validationField === 'nextHearingDate'}
                  ariaDescribedBy={validationField === 'nextHearingDate' ? 'hearing-result-validation-error' : undefined}
                  dataTestId="next-hearing-date-input"
                  className="w-full sm:w-72"
                  inputClassName="p-2 border-[#74877E] text-base text-[#182E2A]"
                />
                {nextHearingDuplicateMatches.length > 0 && (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="next-hearing-duplicate-date-warning"
                    className="mt-2 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] p-2.5 text-xs font-medium text-[var(--diwan-pending)] leading-relaxed [overflow-wrap:anywhere]"
                  >
                    {formatDuplicateDatePreWarning(nextHearingDate, nextHearingDuplicateMatches)}
                  </div>
                )}
                <label className="mt-2 block font-bold text-[#182E2A]">
                  وقت الجلسة القادمة (اختياري)
                  <input type="time" dir="ltr" value={nextHearingTime} disabled={resultFieldsDisabled} onChange={(event) => setNextHearingTime(event.target.value)} className="mt-1 block min-h-[44px] w-full rounded-[9px] border border-[#E1E5DF] p-2 sm:w-64 text-base focus:outline-none focus:ring-2 focus:ring-[#15594B]" />
                </label>
              </div>
            )}
          </fieldset>

          {/* Follow-up Tasks Section */}
          <div className="space-y-3 p-3.5 bg-slate-50 border border-slate-200 rounded-[9px] text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <h2 className="font-bold text-[#182E2A]">مهام المتابعة الناتجة عن الجلسة (اختياري)</h2>
                <p className="text-xs text-[#586B65]">
                  مهام عمل تُسجّل مع نتيجة الجلسة لمتابعة الإجراءات المطلوبة
                </p>
              </div>
              <button
                type="button"
                onClick={handleAddTask}
                disabled={resultFieldsDisabled}
                data-testid="add-task-button"
                className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] transition-colors min-h-[44px] flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <span>إضافة مهمة عمل مطلوبة</span>
              </button>
            </div>

            {tasks.length > 0 && (
              <div className="space-y-2 pt-1">
                {tasks.map((task, idx) => (
                  <div
                    key={task.id}
                    data-testid={`task-item-${idx}`}
                    className="p-3 bg-white rounded-[9px] border border-[#E1E5DF] space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#15594B]">مهمة #{idx + 1}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveTask(task.id)}
                        disabled={resultFieldsDisabled}
                        className="text-red-600 hover:text-red-800 text-xs font-semibold p-1 min-h-[44px] flex items-center gap-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                      >
                        <span aria-hidden="true">✕</span> حذف
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label htmlFor={`task-title-${task.id}`} className="block text-[11px] font-semibold text-[#182E2A]">
                          عنوان المهمة <span className="text-red-600">*</span>
                        </label>
                        <input
                          id={`task-title-${task.id}`}
                          type="text"
                          name={`task_title_${idx}`}
                          required
                          placeholder="مثال: إعداد مذكرة الدفاع بالدفوع الشكلية"
                          value={task.title}
                          onChange={(e) => handleUpdateTaskTitle(task.id, e.target.value)}
                          disabled={resultFieldsDisabled}
                          aria-invalid={validationField === 'tasks' && !task.title.trim()}
                          aria-describedby={validationField === 'tasks' && !task.title.trim() ? 'hearing-result-validation-error' : undefined}
                          data-testid={`task-title-${idx}`}
                          className="w-full p-2 bg-white border border-[#E1E5DF] rounded-[9px] text-base text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                        />
                      </div>

                      <div className="space-y-1">
                        <label htmlFor={`task-due-${task.id}`} className="block text-[11px] font-semibold text-[#182E2A]">
                          تاريخ الاستحقاق (اختياري)
                        </label>
                        <ArabicDateField
                          id={`task-due-${task.id}`}
                          name={`task_due_${idx}`}
                          value={task.dueDate}
                          onChange={(nextIso) => handleUpdateTaskDue(task.id, nextIso)}
                          onValidityChange={(isValid, err) => {
                            setTaskDateValidityErrors((prev) => {
                              if (isValid) {
                                if (!(task.id in prev)) return prev;
                                const next = { ...prev };
                                delete next[task.id];
                                return next;
                              }
                              const msg = err ?? 'تاريخ استحقاق المهمة غير صالح.';
                              return prev[task.id] === msg ? prev : { ...prev, [task.id]: msg };
                            });
                          }}
                          showErrorTrigger={dateErrorTrigger}
                          disabled={resultFieldsDisabled}
                          dataTestId={`task-due-${idx}`}
                          inputClassName="p-2 border-[#74877E] text-base text-[#182E2A]"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Live Pre-Save Outcome Summary Card */}
          {outcomeSummary && outcomeSummary.mode === 'outcome' && (
            <div
              role="region"
              aria-label="ملخص الجلسة قبل الحفظ"
              data-testid="presave-summary-banner"
              className="rounded-[12px] border border-[#D7E0D9] bg-[#E9F3ED]/65 text-[#162E2A] overflow-hidden"
            >
              <div className="px-4 py-2.5 border-b border-[#D7E0D9] flex items-center gap-2 text-sm font-bold text-[#162E2A]">
                <IconGavel className="w-4 h-4 text-[#15594B] shrink-0" aria-hidden="true" />
                <span>ملخص الجلسة</span>
              </div>
              <dl className="divide-y divide-[#D7E0D9] text-sm">
                {outcomeSummary.decision && (
                  <div className="px-4 py-3 flex items-start gap-2.5">
                    <IconGavel className="w-4 h-4 text-[#586E68] shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <dt className="text-sm font-semibold text-[#586E68]">القرار</dt>
                      <dd className="font-semibold text-[#162E2A] [overflow-wrap:anywhere] whitespace-pre-wrap">
                        <bdi dir="auto">{outcomeSummary.decision}</bdi>
                      </dd>
                    </div>
                  </div>
                )}
                {outcomeSummary.nextHearing && (
                  <div className="px-4 py-3 flex items-start gap-2.5">
                    <IconCalendar className="w-4 h-4 text-[#586E68] shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <dt className="text-sm font-semibold text-[#586E68]">الجلسة القادمة</dt>
                      <dd className="text-[#162E2A] space-y-1 [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-semibold">{outcomeSummary.nextHearing.dateLabel}</span>
                          <span aria-hidden="true" className="text-[#586E68]">·</span>
                          <span className={outcomeSummary.nextHearing.isTimeUnknown ? 'text-[#586E68]' : 'font-medium'}>
                            {outcomeSummary.nextHearing.isTimeUnknown
                              ? outcomeSummary.nextHearing.timeLabel
                              : renderArabicTimeLabel(outcomeSummary.nextHearing.timeLabel)}
                          </span>
                        </div>
                        {nextHearingDuplicateMatches.length > 0 && (
                          <p className="rounded-[8px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] px-2.5 py-1.5 text-xs font-semibold text-[var(--diwan-pending)] [overflow-wrap:anywhere]">
                            تنبيه: توجد جلسة مجدولة أخرى في نفس اليوم لهذا القيد (الحفظ متاح).
                          </p>
                        )}
                      </dd>
                    </div>
                  </div>
                )}
                {outcomeSummary.tasks.length > 0 && outcomeSummary.taskCountLabel && (
                  <div className="px-4 py-3 flex items-start gap-2.5">
                    <IconTask className="w-4 h-4 text-[#586E68] shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <dt className="text-sm font-semibold text-[#586E68]">
                        مهام المتابعة ({outcomeSummary.taskCountLabel})
                      </dt>
                      <dd>
                        <ul className="space-y-1 list-disc ps-5 text-[#162E2A]">
                          {outcomeSummary.tasks.map((task) => (
                            <li key={task.id} className="[overflow-wrap:anywhere]">
                              <span className="font-medium">
                                <bdi dir="auto">{task.title}</bdi>
                              </span>
                              {task.dueDateLabel && (
                                <span className="text-sm text-[#586E68]">
                                  {' — '}
                                  {task.dueDateLabel}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                  </div>
                )}
              </dl>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-[#E8F2ED]">
            <Link
              href={safeReturnTo}
              data-testid="hearing-result-cancel-link"
              className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-[#182E2A] text-xs font-semibold rounded-[9px] min-h-[44px] flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إلغاء
            </Link>
            <button
              type="button"
              onClick={handleSaveResult}
              disabled={resultFieldsDisabled}
              aria-busy={isSubmitting}
              data-testid="save-hearing-result-btn"
              className="px-6 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:bg-gray-400 text-white text-xs font-bold rounded-[9px] transition-colors shadow-xs min-h-[44px] flex items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
            >
              {isSubmitting ? (
                <>
                  <IconRefresh className="w-4 h-4 animate-spin motion-reduce:animate-none" />
                  <span>جارٍ الحفظ…</span>
                </>
              ) : (
                <>
                  <span>حفظ النتيجة</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
