'use client';

import { RecoveryControl } from '@/components/recovery/control';
import { toLocalizedErrorMessage } from '@/lib/localized-error';
import { formatEgpPiastres } from '@/lib/egp-money';
import { getCairoTodayDateString, formatCairoDateArabic, formatCairoInstantArabic, formatTimeOrUnspecified } from '@/lib/cairo-date';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import {
  DiwanDetailsDisclosure,
  DiwanDisclosure,
  useNewItemIds,
  useSlidingIndicator,
} from '@/components/diwan-motion';
import { useAppShellViewLocked } from '@/components/app-shell';
import { buildContextualReturnNoticeMessage } from '@/lib/contextual-return-notice';
import {
  type ContextualReturnFocusIntent,
  useQuickAddContext,
  useRegisterQuickAddMatter,
} from '@/components/quick-add-context';
import {
  IconBack,
  IconBox,
  IconCalendar,
  IconChevronLeft,
  IconDeadline,
  IconDocument,
  IconFolder,
  IconGavel,
  IconStar,
  IconTask,
  IconWallet,
} from '@/components/stitch-icons';
import {
  isFocusableElement,
  renderArabicTimeLabel,
} from '@/components/productivity/productivity-ui-types';
import { HEARING_STATUS_CLASSES, HEARING_STATUS_LABELS, type HearingDTO } from '@/components/hearings/hearing-ui-types';
import {
  reconcileHearingsWithMutations,
  type LocalHearingMutation,
} from '@/components/hearings/hearing-recovery';
import { shouldShowEverydayScanAlert } from '@/components/documents/document-ui-helpers';
import { ScheduleHearingModal } from '@/components/hearings/schedule-hearing-modal';
import type { MatterDetailExtrasDTO, MatterDetailHearingDTO } from '@/modules/matters/matter-detail-read-service';
import {
  InlinePartyCreateDialog,
  type InlinePartySelectedValue,
} from '@/components/parties/inline-party-create-dialog';

import React, { Suspense, useState, useRef, useEffect, useCallback, useMemo } from 'react';
import NextLink from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { GuardedLink as Link, useCanLeavePage, useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { ConfirmModal } from '@/components/confirm-modal';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import {
  MatterDTO,
  MatterPartyRole,
  MatterPartySummaryDTO,
  MatterAuthorizationSummaryDTO,
  ProceedingSummaryDTO,
  MatterStatus,
  ProceedingStatus,
  hasCompleteProceedingRegistration,
} from '@/modules/matters/matter-types';
import {
  linkMatterPartyAction,
  updateMatterPartyAction,
  unlinkMatterPartyAction,
  linkMatterAuthorizationAction,
  unlinkMatterAuthorizationAction,
  archiveMatterAction,
  reopenMatterAction,
  archiveProceedingAction,
  reopenProceedingAction,
} from '@/modules/matters/matter-actions';
import { searchPartiesAction } from '@/modules/parties/actions';
import { listMatterAuthorizationOptionsAction } from '@/modules/matters/matter-actions';
import {
  MATTER_KIND_LABELS,
  MATTER_STATUS_LABELS,
  MATTER_STATUS_CLASSES,
  MATTER_PARTY_ROLE_LABELS,
  PROCEEDING_INSTANCE_LABELS,
  PROCEEDING_STATUS_LABELS,
  PROCEEDING_LEGAL_CAPACITY_LABELS,
  POA_REVIEW_STATUS_LABELS,
  POA_REVIEW_STATUS_CLASSES,
  formatCairoDateOnly,
  generateClientRequestId,
  isAuthRecoveryCode,
} from './matter-ui-types';
import { TasksView } from '@/components/productivity/tasks-view';
import { DeadlinesView } from '@/components/deadlines/deadlines-view';
import { FinanceWorkspace } from '@/components/finance/finance-workspace';
import type { TaskItemDTO, TaskListPageDTO } from '@/modules/productivity/productivity-types';
import type { DeadlineDTO, DeadlineListPageDTO, LinkableDocumentSummary } from '@/modules/scheduling/deadline-types';
import type { FinanceOverviewDTO, MatterFinanceSummaryDTO } from '@/modules/finance/finance-types';
import type { DocumentDTO } from '@/modules/documents/document-types';
import type { ScannerUiConfig } from '@/modules/documents/scanner-types';
import { ScannerCapturePanel } from '@/components/documents/scanner-capture-panel';
import { mapDocumentDtoToLinkableSummary } from '@/components/documents/scanner-ui-helpers';

interface MatterDetailClientProps {
  ownerId: string;
  initialMatter: MatterDTO;
  initialTodayDate?: string;
  initialTasks?: TaskItemDTO[];
  initialTasksMeta?: Omit<TaskListPageDTO, 'items'>;
  initialDeadlines?: DeadlineDTO[];
  initialDeadlinesMeta?: Omit<DeadlineListPageDTO, 'items'>;
  initialDocuments?: LinkableDocumentSummary[];
  canReadDocuments?: boolean;
  canWriteDocuments?: boolean;
  scannerUiConfig?: ScannerUiConfig;
  canReadFinance?: boolean;
  canWriteFinance?: boolean;
  canWriteClientData?: boolean;
  initialFinanceSummary?: MatterFinanceSummaryDTO;
  financeError?: string;
  documentsError?: string;
  tasksError?: string;
  deadlinesError?: string;
  initialExtras?: MatterDetailExtrasDTO;
  extrasError?: string;
  initialTab?: string;
}

type MatterDetailTabId =
  | 'overview'
  | 'parties'
  | 'proceedings'
  | 'hearings'
  | 'authorizations'
  | 'tasksDeadlines'
  | 'finance'
  | 'summary';

function resolveInitialMatterTab(rawTab: string | undefined, canReadFinance: boolean): MatterDetailTabId {
  switch (rawTab) {
    case 'parties':
      return 'parties';
    case 'proceedings':
      return 'proceedings';
    case 'hearings':
      return 'hearings';
    case 'documents':
    case 'authorizations':
      return 'authorizations';
    case 'tasksDeadlines':
      return 'tasksDeadlines';
    case 'finance':
      return canReadFinance ? 'finance' : 'overview';
    case 'activity':
    case 'summary':
      return 'summary';
    case 'overview':
    default:
      return 'overview';
  }
}

function MatterSearchParamSync({
  onParamsChange,
}: {
  onParamsChange: (params: { tab: string | null; create: boolean; recordResult: boolean }) => void;
}) {
  const searchParams = useSearchParams();
  const tab = searchParams.get('tab');
  const create = searchParams.get('create') === '1';
  const recordResult = searchParams.get('recordResult') === '1';

  useEffect(() => {
    onParamsChange({ tab, create, recordResult });
  }, [tab, create, recordResult, onParamsChange]);

  return null;
}

function mapHearingToMatterDetailDTO(
  h: HearingDTO,
  proc: ProceedingSummaryDTO
): MatterDetailHearingDTO {
  const docket = proc.numberText
    ? `${proc.numberText}${proc.yearLabel ? ` / ${proc.yearLabel}` : ''}`
    : 'الرقم غير مستكمل';
  return {
    id: h.id,
    proceedingId: h.proceedingId,
    proceedingLabel: `${proc.courtName} — ${docket}`,
    instance: proc.instance,
    courtName: proc.courtName,
    circuit: proc.circuit ?? null,
    hearingDate: h.hearingDate,
    hearingTime: h.hearingTime ?? null,
    timeLabel: formatTimeOrUnspecified(h.hearingTime),
    courtHall: h.courtHall ?? h.locationRoom ?? null,
    purpose: h.purpose ?? null,
    rollNumber: h.rollNumber ?? null,
    status: h.status,
    version: h.version,
    latestResultSummary:
      h.latestResult?.summary?.trim() || h.latestResult?.decisionText?.trim() || null,
  };
}

function sortMatterHearings(a: MatterDetailHearingDTO, b: MatterDetailHearingDTO): number {
  return (
    b.hearingDate.localeCompare(a.hearingDate) ||
    (a.hearingTime ?? '99:99').localeCompare(b.hearingTime ?? '99:99') ||
    a.id.localeCompare(b.id)
  );
}

function mergeMatterHearing(
  list: MatterDetailHearingDTO[],
  incoming: MatterDetailHearingDTO
): MatterDetailHearingDTO[] {
  const next = [...list.filter((item) => item.id !== incoming.id), incoming];
  next.sort(sortMatterHearings);
  return next;
}

export function MatterDetailClient({
  ownerId,
  initialMatter,
  initialTodayDate,
  initialTasks = [],
  initialTasksMeta,
  initialDeadlines = [],
  initialDeadlinesMeta,
  initialDocuments,
  canReadDocuments = false,
  canWriteDocuments = false,
  scannerUiConfig,
  canReadFinance = false,
  canWriteFinance = false,
  canWriteClientData = true,
  initialFinanceSummary,
  financeError,
  documentsError,
  tasksError,
  deadlinesError,
  initialExtras,
  extrasError,
  initialTab,
}: MatterDetailClientProps) {
  const router = useRouter();
  const canLeavePage = useCanLeavePage();
  const viewLocked = useAppShellViewLocked();
  const { consumePendingReturnFocus } = useQuickAddContext();
  const {
    privacyMode,
    maskMoneyDisplay,
    pinnedMatterIds,
    togglePinMatter,
    recordRecentMatter,
    showToast,
    isReducedMotion,
  } = useDiwanPreferences();
  const [pinPopped, setPinPopped] = useState(false);
  const pinPopTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
    };
  }, []);
  const newActivityIds = useNewItemIds((initialExtras?.activity ?? []).map((a) => a.id));
  const [matter, setMatter] = useState<MatterDTO>(initialMatter);
  // U8: router.refresh() supplies a newly confirmed aggregate. Replace the
  // optimistic local copy with it instead of keeping the first server render.
  const prevInitialMatterRef = useRef(initialMatter);
  useEffect(() => {
    if (initialMatter !== prevInitialMatterRef.current) {
      prevInitialMatterRef.current = initialMatter;
      setMatter(initialMatter);
    }
  }, [initialMatter]);
  const [activeTab, setActiveTab] = useState<MatterDetailTabId>(() =>
    resolveInitialMatterTab(initialTab, canReadFinance)
  );
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [finalizedLocalDocs, setFinalizedLocalDocs] = useState<LinkableDocumentSummary[]>([]);
  const matterDocuments = useMemo<LinkableDocumentSummary[] | undefined>(() => {
    if (!initialDocuments && finalizedLocalDocs.length === 0) return initialDocuments;
    const serverList = initialDocuments ?? [];
    const serverIds = new Set(serverList.map((d) => d.id));
    const pendingLocal = finalizedLocalDocs.filter((d) => !serverIds.has(d.id));
    return pendingLocal.length > 0 ? [...pendingLocal, ...serverList] : serverList;
  }, [initialDocuments, finalizedLocalDocs]);
  const handleScannerDocumentFinalized = useCallback(
    (doc: DocumentDTO) => {
      const summary = mapDocumentDtoToLinkableSummary(doc);
      setFinalizedLocalDocs((prev) =>
        prev.some((existing) => existing.id === summary.id)
          ? prev.map((existing) => (existing.id === summary.id ? summary : existing))
          : [summary, ...prev]
      );
      router.refresh();
    },
    [router]
  );
  const tabUnderlineRef = useSlidingIndicator(activeTab);
  const [scheduleProceedingId, setScheduleProceedingId] = useState<string | null>(null);
  const [scheduleDialogEpoch, setScheduleDialogEpoch] = useState(0);
  const [matterHearings, setMatterHearings] = useState<MatterDetailHearingDTO[]>(
    () => initialExtras?.hearings ?? []
  );
  const hearingCount = Math.max(matterHearings.length, initialExtras?.hearingCount ?? 0);
  const [hearingsRefreshError, setHearingsRefreshError] = useState<string | null>(null);
  const [isRefreshingHearings, setIsRefreshingHearings] = useState(false);
  const hearingsRefreshGenRef = useRef(0);
  const hearingsMutationSeqRef = useRef(0);
  const localHearingMutationsRef = useRef<Map<string, LocalHearingMutation<MatterDetailHearingDTO>>>(new Map());
  const prevInitialHearingsRef = useRef(initialExtras?.hearings);
  const prevHearingsMatterIdRef = useRef(initialMatter.id);
  const [managementOpen, setManagementOpen] = useState(false);
  const [showProceedingPicker, setShowProceedingPicker] = useState(false);
  const [showResultHearingPicker, setShowResultHearingPicker] = useState(false);
  const [shortcutAlertMessage, setShortcutAlertMessage] = useState<string | null>(null);
  const handledCreateShortcutRef = useRef(false);
  const handledResultShortcutRef = useRef(false);
  const scheduleHearingTriggerRef = useRef<HTMLButtonElement | null>(null);
  const scheduleTriggerElRef = useRef<HTMLElement | null>(null);
  const proceedingPickerShouldRestoreFocusRef = useRef(true);

  useEffect(() => {
    if (prevHearingsMatterIdRef.current !== initialMatter.id) {
      prevHearingsMatterIdRef.current = initialMatter.id;
      prevInitialHearingsRef.current = initialExtras?.hearings;
      hearingsRefreshGenRef.current += 1;
      hearingsMutationSeqRef.current = 0;
      localHearingMutationsRef.current.clear();
      setMatterHearings(initialExtras?.hearings ?? []);
      setHearingsRefreshError(null);
      setIsRefreshingHearings(false);
      return;
    }
    if (prevInitialHearingsRef.current !== initialExtras?.hearings) {
      prevInitialHearingsRef.current = initialExtras?.hearings;
      setMatterHearings(
        reconcileHearingsWithMutations(
          initialExtras?.hearings ?? [],
          localHearingMutationsRef.current,
          sortMatterHearings
        )
      );
    }
  }, [initialExtras?.hearings, initialMatter.id]);

  const refreshMatterHearings = useCallback(async () => {
    const gen = ++hearingsRefreshGenRef.current;
    const snapshotAtStart = prevInitialHearingsRef.current;
    const startedAtSeq = hearingsMutationSeqRef.current;
    setIsRefreshingHearings(true);
    try {
      const res = await fetch(
        `/api/scheduling/hearings?matterId=${encodeURIComponent(matter.id)}`,
        {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        }
      );
      if (!res.ok) {
        throw new Error('MATTER_HEARINGS_REFRESH_FAILED');
      }
      const json = (await res.json()) as { success?: boolean; hearings?: MatterDetailHearingDTO[] };
      if (!json.success || !Array.isArray(json.hearings)) {
        throw new Error('MATTER_HEARINGS_REFRESH_FAILED');
      }
      if (gen !== hearingsRefreshGenRef.current) return;
      // A same-matter server render can arrive while the retry is pending.
      // Keep its newer rows, but still settle this request's error and busy state.
      if (snapshotAtStart === prevInitialHearingsRef.current) {
        setMatterHearings(
          reconcileHearingsWithMutations(
            json.hearings,
            localHearingMutationsRef.current,
            sortMatterHearings,
            startedAtSeq
          )
        );
      }
      setHearingsRefreshError(null);
      router.refresh();
    } catch {
      if (gen !== hearingsRefreshGenRef.current) return;
      setHearingsRefreshError(
        'تم حفظ الجلسة ولكن تعذر تحديث قائمة الجلسات. اضغط على «تحديث القائمة» دون إعادة الإرسال.'
      );
    } finally {
      if (gen === hearingsRefreshGenRef.current) {
        setIsRefreshingHearings(false);
      }
    }
  }, [matter.id, router]);

  const closeScheduleModalAndRestoreFocus = useCallback(() => {
    setScheduleProceedingId(null);
    const savedTrigger = scheduleTriggerElRef.current;
    requestAnimationFrame(() => {
      const target =
        (savedTrigger && savedTrigger.isConnected ? savedTrigger : null) ??
        (scheduleHearingTriggerRef.current && scheduleHearingTriggerRef.current.isConnected
          ? scheduleHearingTriggerRef.current
          : null) ??
        document.getElementById('matter-tab-hearings') ??
        document.getElementById('main-content');
      target?.focus();
    });
  }, []);

  const primaryClientNameForCtx = useMemo(
    () => (matter.parties || []).find((p) => p.role === 'CLIENT')?.partyName ?? '',
    [matter.parties]
  );

  const urlTabKey =
    activeTab === 'authorizations' ? 'documents' : activeTab === 'summary' ? 'activity' : activeTab;

  useRegisterQuickAddMatter({
    matterId: matter.id,
    matterTitle: matter.title,
    matterFileCode: matter.fileCode,
    activeTab: urlTabKey,
  });

  const recordedVisitIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (recordedVisitIdRef.current === matter.id) return;
    recordedVisitIdRef.current = matter.id;
    recordRecentMatter({
      id: matter.id,
      kind: matter.kind,
      title: matter.title,
      fileCode: matter.fileCode,
      clientName: primaryClientNameForCtx || 'غير محدد',
    });
  }, [matter.id, matter.kind, matter.title, matter.fileCode, primaryClientNameForCtx, recordRecentMatter]);
  const financeInitialOverview = useMemo<FinanceOverviewDTO | null>(() => {
    if (!initialFinanceSummary) return null;
    return {
      currency: 'EGP',
      totals: {
        feesChargedPiastres: initialFinanceSummary.feesChargedPiastres,
        feesCollectedPiastres: initialFinanceSummary.feesCollectedPiastres,
        feesDuePiastres: initialFinanceSummary.feesDuePiastres,
        feesCashCollectedPiastres: initialFinanceSummary.feesCashCollectedPiastres,
        feesSettledFromAdvancePiastres: initialFinanceSummary.feesSettledFromAdvancePiastres,
        expensesDuePiastres: initialFinanceSummary.expensesDuePiastres,
        expensesIncurredLawyerPiastres: initialFinanceSummary.expensesIncurredLawyerPiastres,
        expensesReimbursedPiastres: initialFinanceSummary.expensesReimbursedPiastres,
        expensesSpentFromAdvancePiastres: initialFinanceSummary.expensesSpentFromAdvancePiastres,
        advanceAvailablePiastres: initialFinanceSummary.advanceAvailablePiastres,
        advancesReceivedPiastres: initialFinanceSummary.advancesReceivedPiastres,
        advancesSpentPiastres: initialFinanceSummary.advancesSpentPiastres,
        advancesTransferredToFeesPiastres: initialFinanceSummary.advancesTransferredToFeesPiastres,
        recordedCashNetPiastres: initialFinanceSummary.recordedCashNetPiastres,
      },
      selectableMatters: [
        {
          matterId: matter.id,
          fileCode: matter.fileCode,
          title: matter.title,
          status: matter.status,
          clients: initialFinanceSummary.clients.filter((c) => !c.partyArchived),
        },
      ],
      selectableParties: initialFinanceSummary.selectableParties,
      agreements: initialFinanceSummary.agreements,
      openCharges: initialFinanceSummary.charges.filter(
        (c) => BigInt(c.remainingPiastres) > 0n
      ),
      expenses: initialFinanceSummary.expenses,
      openReimbursableExpenses: initialFinanceSummary.openReimbursableExpenses,
      openingReceivableLines: (initialFinanceSummary.openingReceivableLines ?? []).filter(
        (l) => BigInt(l.remainingPiastres) > 0n
      ),
      recentTransactions: initialFinanceSummary.transactions,
      selectedMatterSummary: initialFinanceSummary,
      page: 1,
      limit: 20,
      totalAgreements: initialFinanceSummary.agreements.length,
    };
  }, [initialFinanceSummary, matter.id, matter.fileCode, matter.title, matter.status]);
  const tabRefs = useRef<Partial<Record<MatterDetailTabId, HTMLButtonElement | null>>>({});
  const mobileTabSelectRef = useRef<HTMLSelectElement | null>(null);
  const [contextualReturnNotice, setContextualReturnNotice] = useState<{
    intentKey: string;
    message: string;
    entityKind: 'task' | 'deadline';
    createdId?: string;
  } | null>(null);
  const contextualReturnNoticeRef = useRef<HTMLDivElement | null>(null);
  const activeReturnFocusRef = useRef<ContextualReturnFocusIntent | null>(null);
  const returnFocusUserInteractedRef = useRef(false);
  const returnFocusNoticeQueuedRef = useRef(false);
  const prevNoticeMatterIdRef = useRef(matter.id);

  useEffect(() => {
    if (prevNoticeMatterIdRef.current !== matter.id) {
      prevNoticeMatterIdRef.current = matter.id;
      activeReturnFocusRef.current = null;
      returnFocusNoticeQueuedRef.current = false;
      setContextualReturnNotice(null);
    }
  }, [matter.id]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionEnded = () => {
      activeReturnFocusRef.current = null;
      returnFocusNoticeQueuedRef.current = false;
      setContextualReturnNotice(null);
    };
    window.addEventListener('lawoffice:session-ended', handleSessionEnded);
    return () => window.removeEventListener('lawoffice:session-ended', handleSessionEnded);
  }, []);

  // Party Linking Modal / Form State (C11 guarded async lifecycle + inline creation)
  const [showAddPartyModal, setShowAddPartyModal] = useState(false);
  const [showInlineCreateParty, setShowInlineCreateParty] = useState(false);
  const [inlineCreatePartyEpoch, setInlineCreatePartyEpoch] = useState(0);
  const [inlinePartyFocusSeq, setInlinePartyFocusSeq] = useState(0);
  const [inlineCreatedPartyId, setInlineCreatedPartyId] = useState<string | null>(null);
  const [partySearchQuery, setPartySearchQuery] = useState('');
  const [searchedParties, setSearchedParties] = useState<{ id: string; name: string; primaryPhone?: string | null }[]>([]);
  const [isSearchingParty, setIsSearchingParty] = useState(false);
  const [partySearchError, setPartySearchError] = useState<string | null>(null);
  const partySearchGenRef = useRef(0);
  const partySearchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inlinePartyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const partyLinkSubmitRef = useRef<HTMLButtonElement | null>(null);
  const shouldRestoreInlinePartyFocusRef = useRef(true);

  useEffect(() => {
    return () => {
      if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    };
  }, []);

  const [selectedPartyId, setSelectedPartyId] = useState('');
  const [selectedPartyRole, setSelectedPartyRole] = useState<MatterPartyRole>('CLIENT');
  const [isPrimaryContact, setIsPrimaryContact] = useState(false);
  const [partyNotes, setPartyNotes] = useState('');
  const [isSubmittingParty, setIsSubmittingParty] = useState(false);
  const [partyActionError, setPartyActionError] = useState<string | null>(null);

  // POA Linking State
  const [showAddPoaModal, setShowAddPoaModal] = useState(false);
  const [availablePoas, setAvailablePoas] = useState<
    { id: string; poaNumberText: string; poaYearLabel: string; notarizationOffice: string; partyName: string }[]
  >([]);
  const [selectedPoaId, setSelectedPoaId] = useState('');
  const [isLoadingPoas, setIsLoadingPoas] = useState(false);
  const [isSubmittingPoa, setIsSubmittingPoa] = useState(false);
  const [poaActionError, setPoaActionError] = useState<string | null>(null);
  const poaLoadGenRef = useRef(0);

  // General Notification / Error
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const lifecycleDraft = useFormDraft<LifecycleOp>(ownerId, `/matters/${initialMatter.id}`);
  const pendingLifecycleOpRef = useRef<LifecycleOp | null>(lifecycleDraft.restored ?? null);
  const [pendingLifecycleOp, setPendingLifecycleOp] = useState<LifecycleOp | null>(lifecycleDraft.restored ?? null);

  // Matter Archive/Reopen State
  const [showArchiveMatterModal, setShowArchiveMatterModal] = useState(false);
  const [showReopenMatterModal, setShowReopenMatterModal] = useState(false);
  const [matterLifecycleReason, setMatterLifecycleReason] = useState(() =>
    lifecycleDraft.restored &&
    (lifecycleDraft.restored.kind === 'archiveMatter' || lifecycleDraft.restored.kind === 'reopenMatter')
      ? lifecycleDraft.restored.payload.reason
      : ''
  );
  const [isLifecycleSubmitting, setIsLifecycleSubmitting] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [lifecycleSessionExpired, setLifecycleSessionExpired] = useState(false);

  // Proceeding Archive/Reopen State
  const [selectedProceedingForLifecycle, setSelectedProceedingForLifecycle] = useState<ProceedingSummaryDTO | null>(null);
  const [proceedingLifecycleAction, setProceedingLifecycleAction] = useState<'archive' | 'reopen' | null>(null);
  const [proceedingLifecycleReason, setProceedingLifecycleReason] = useState(() =>
    lifecycleDraft.restored &&
    (lifecycleDraft.restored.kind === 'archiveProceeding' || lifecycleDraft.restored.kind === 'reopenProceeding')
      ? lifecycleDraft.restored.payload.reason
      : ''
  );
  const [isProceedingLifecycleSubmitting, setIsProceedingLifecycleSubmitting] = useState(false);
  const [proceedingLifecycleError, setProceedingLifecycleError] = useState<string | null>(null);

  // Lifecycle Operations Recovery & Frozen Key (Standards 3)
  type LifecycleOp =
    | {
        kind: 'archiveMatter';
        key: string;
        payload: {
          matterId: string;
          reason: string;
          expectedVersion: number;
        };
        description: string;
      }
    | {
        kind: 'reopenMatter';
        key: string;
        payload: {
          matterId: string;
          reason: string;
          expectedVersion: number;
        };
        description: string;
      }
    | {
        kind: 'archiveProceeding';
        key: string;
        proceedingId: string;
        payload: {
          proceedingId: string;
          matterId: string;
          reason: string;
          expectedVersion: number;
        };
        description: string;
      }
    | {
        kind: 'reopenProceeding';
        key: string;
        proceedingId: string;
        payload: {
          proceedingId: string;
          matterId: string;
          reason: string;
          expectedVersion: number;
        };
        description: string;
      };

  function updatePendingLifecycleOp(operation: LifecycleOp | null) {
    if (operation === null) {
      lifecycleDraft.clear();
    } else if (!lifecycleDraft.isCurrent()) {
      return;
    } else {
      lifecycleDraft.keep(operation);
    }
    if (!lifecycleDraft.isCurrent()) return;
    pendingLifecycleOpRef.current = operation;
    setPendingLifecycleOp(operation);
  }

  // Standards 5: Modal Focus Management
  const archiveMatterReasonInputRef = useRef<HTMLTextAreaElement>(null);
  const reopenMatterReasonInputRef = useRef<HTMLTextAreaElement>(null);
  const procLifecycleReasonInputRef = useRef<HTMLTextAreaElement>(null);

  // Association Operations Recovery & Frozen Key (U1/U3)
  type AssociationOp =
    | {
        kind: 'linkParty';
        key: string;
        targetId: string;
        payload: {
          matterId: string;
          partyId: string;
          role: MatterPartyRole;
          isPrimaryContact: boolean;
          billingEnabled: boolean;
          notes: string | null;
        };
        description: string;
      }
    | {
        kind: 'unlinkParty';
        key: string;
        targetId: string;
        partyName: string;
        payload: {
          id: string;
          matterId: string;
          expectedVersion: number;
        };
        description: string;
      }
    | {
        kind: 'togglePrimary';
        key: string;
        targetId: string;
        payload: {
          id: string;
          matterId: string;
          expectedVersion: number;
          role: MatterPartyRole;
          isPrimaryContact: boolean;
          billingEnabled?: boolean;
          notes?: string | null;
        };
        description: string;
      }
    | {
        kind: 'linkPoa';
        key: string;
        targetId: string;
        payload: {
          matterId: string;
          powerOfAttorneyId: string;
        };
        description: string;
      }
    | {
        kind: 'unlinkPoa';
        key: string;
        targetId: string;
        payload: {
          id: string;
          matterId: string;
        };
        description: string;
      };

  const pendingAssocOpRef = useRef<AssociationOp | null>(null);
  const [pendingAssocOp, setPendingAssocOp] = useState<AssociationOp | null>(null);
  const updatePendingAssocOp = (op: AssociationOp | null) => {
    pendingAssocOpRef.current = op;
    setPendingAssocOp(op);
  };
  const [assocSessionExpired, setAssocSessionExpired] = useState(false);
  const [isAssocSubmitting, setIsAssocSubmitting] = useState(false);
  const assocSubmittingRef = useRef(false);
  const lifecycleSubmittingRef = useRef(false);
  const procLifecycleSubmittingRef = useRef(false);
  const [confirmUnlinkTarget, setConfirmUnlinkTarget] = useState<
    | { kind: 'party'; partyLink: MatterPartySummaryDTO }
    | { kind: 'poa'; auth: MatterAuthorizationSummaryDTO }
    | null
  >(null);

  const switchMatterTab = (nextTab: MatterDetailTabId): boolean => {
    if (nextTab === activeTab) return true;
    if (
      isAssocSubmitting ||
      isSubmittingParty ||
      isSubmittingPoa ||
      Boolean(pendingAssocOp) ||
      isLifecycleSubmitting ||
      isProceedingLifecycleSubmitting ||
      Boolean(pendingLifecycleOp)
    ) {
      setActionError('يرجى إتمام أو حسم الطلب النشط أو المعلق قبل الانتقال إلى تبويب آخر.');
      return false;
    }
    if (!canLeavePage()) {
      return false;
    }
    setActiveTab(nextTab);
    if (typeof window !== 'undefined' && window.location.pathname === `/matters/${matter.id}`) {
      const sp = new URLSearchParams(window.location.search);
      const urlKey =
        nextTab === 'authorizations' ? 'documents' : nextTab === 'summary' ? 'activity' : nextTab;
      if (urlKey === 'overview') sp.delete('tab');
      else sp.set('tab', urlKey);
      const qs = sp.toString();
      window.history.replaceState(
        window.history.state,
        '',
        qs ? `/matters/${matter.id}?${qs}` : `/matters/${matter.id}`
      );
    }
    return true;
  };

  const handleMatterTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    currentTab: MatterDetailTabId
  ) => {
    const tabs: readonly MatterDetailTabId[] = canReadFinance
      ? ['overview', 'parties', 'proceedings', 'hearings', 'authorizations', 'tasksDeadlines', 'finance', 'summary']
      : ['overview', 'parties', 'proceedings', 'hearings', 'authorizations', 'tasksDeadlines', 'summary'];
    const idx = tabs.indexOf(currentTab);
    let nextIdx = -1;
    if (e.key === 'ArrowLeft') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowRight') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx === -1) return;
    e.preventDefault();
    const nextTab = tabs[nextIdx];
    if (switchMatterTab(nextTab)) {
      tabRefs.current[nextTab]?.focus();
    }
  };

  const parties = matter.parties || [];
  const proceedings = useMemo(() => matter.proceedings || [], [matter.proceedings]);
  const authorizations = matter.authorizations || [];
  const switchMatterTabRef = useRef(switchMatterTab);
  useEffect(() => {
    switchMatterTabRef.current = switchMatterTab;
  });
  const activeProceedings = useMemo(
    () => proceedings.filter((p) => !p.archivedAt && p.status !== 'CLOSED'),
    [proceedings]
  );
  const [cairoToday, setCairoToday] = useState(() => initialTodayDate ?? getCairoTodayDateString());
  useEffect(() => {
    const syncToday = () => setCairoToday(getCairoTodayDateString());
    const timer = window.setInterval(syncToday, 30_000);
    window.addEventListener('focus', syncToday);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncToday);
    };
  }, []);
  const scheduledHearings = useMemo(
    () => matterHearings.filter((h) => h.status === 'SCHEDULED' && h.hearingDate <= cairoToday),
    [matterHearings, cairoToday]
  );
  const chosenScheduleProceeding = useMemo(
    () =>
      scheduleProceedingId
        ? activeProceedings.find((p) => p.id === scheduleProceedingId) ?? null
        : null,
    [activeProceedings, scheduleProceedingId]
  );
  const handleScheduleHearingSuccess = useCallback(
    (createdHearing: HearingDTO) => {
      setShowProceedingPicker(false);
      if (chosenScheduleProceeding) {
        const mapped = mapHearingToMatterDetailDTO(createdHearing, chosenScheduleProceeding);
        const seq = ++hearingsMutationSeqRef.current;
        localHearingMutationsRef.current.set(mapped.id, { row: mapped, seq });
        setMatterHearings((prev) => mergeMatterHearing(prev, mapped));
      }
      requestAnimationFrame(() => {
        showToast('تمت جدولة الجلسة بنجاح');
      });
      void refreshMatterHearings();
    },
    [chosenScheduleProceeding, refreshMatterHearings, showToast]
  );

  const openScheduleHearingFlow = useCallback((triggerEl?: HTMLElement | null) => {
    setShortcutAlertMessage(null);
    scheduleTriggerElRef.current = triggerEl ?? scheduleHearingTriggerRef.current;
    if (matter.status === 'ARCHIVED' || Boolean(matter.archivedAt)) {
      setShortcutAlertMessage('لا يمكن جدولة جلسة داخل ملف قضية مؤرشف.');
      return;
    }
    if (activeProceedings.length === 0) {
      setShortcutAlertMessage('لا يوجد قيد قضائي نشط داخل هذا الملف. أضف قيداً قضائياً من تبويب «القيود القضائية» أولاً ثم جدول الجلسة.');
      return;
    }
    if (activeProceedings.length === 1) {
      setScheduleDialogEpoch((ep) => ep + 1);
      setScheduleProceedingId(activeProceedings[0].id);
      return;
    }
    proceedingPickerShouldRestoreFocusRef.current = true;
    setShowProceedingPicker(true);
  }, [activeProceedings, matter.archivedAt, matter.status]);

  const openRecordResultFlow = useCallback(() => {
    setShortcutAlertMessage(null);
    if (scheduledHearings.length === 0) {
      setShortcutAlertMessage(matterHearings.some((h) => h.status === 'SCHEDULED')
        ? 'تُسجّل النتيجة يوم الجلسة بتوقيت القاهرة.'
        : 'لا توجد جلسات مجدولة حالياً لتسجيل نتيجتها في هذا الملف.');
      return;
    }
    if (scheduledHearings.length === 1) {
      const returnUrl = `/matters/${matter.id}?tab=hearings`;
      router.push(`/hearings/${scheduledHearings[0].id}/result?returnTo=${encodeURIComponent(returnUrl)}`);
      return;
    }
    setShowResultHearingPicker(true);
  }, [matter.id, router, matterHearings, scheduledHearings]);

  const handleMatterSearchParams = useCallback(
    ({ tab, create, recordResult }: { tab: string | null; create: boolean; recordResult: boolean }) => {
      if (tab) {
        const nextTab = resolveInitialMatterTab(tab, canReadFinance);
        if (nextTab !== activeTab) {
          switchMatterTabRef.current(nextTab);
        }
      }
      if (create && !handledCreateShortcutRef.current) {
        handledCreateShortcutRef.current = true;
        if (typeof window !== 'undefined' && window.location.pathname === `/matters/${matter.id}`) {
          const sp = new URLSearchParams(window.location.search);
          sp.delete('create');
          if (!sp.get('tab')) sp.set('tab', 'hearings');
          router.replace(`/matters/${matter.id}?${sp.toString()}`, { scroll: false });
        }
        openScheduleHearingFlow();
      } else if (!create) {
        handledCreateShortcutRef.current = false;
      }

      if (recordResult && !handledResultShortcutRef.current) {
        handledResultShortcutRef.current = true;
        if (typeof window !== 'undefined' && window.location.pathname === `/matters/${matter.id}`) {
          const sp = new URLSearchParams(window.location.search);
          sp.delete('recordResult');
          if (!sp.get('tab')) sp.set('tab', 'hearings');
          router.replace(`/matters/${matter.id}?${sp.toString()}`, { scroll: false });
        }
        openRecordResultFlow();
      } else if (!recordResult) {
        handledResultShortcutRef.current = false;
      }
    },
    [activeTab, canReadFinance, matter.id, openRecordResultFlow, openScheduleHearingFlow, router]
  );

  // R03b: Restore focus & unobstructed scroll after returning from contextual task/deadline create/cancel
  useEffect(() => {
    if (viewLocked || typeof window === 'undefined') return;

    if (!activeReturnFocusRef.current) {
      const consumed = consumePendingReturnFocus(matter.id);
      if (consumed) {
        activeReturnFocusRef.current = consumed;
        returnFocusUserInteractedRef.current = false;
        returnFocusNoticeQueuedRef.current = false;
      }
    }

    const intent = activeReturnFocusRef.current;
    if (!intent) return;

    const currentUrlTab = new URLSearchParams(window.location.search).get('tab');
    const expectedTab = resolveInitialMatterTab(
      currentUrlTab ?? intent.tab,
      canReadFinance
    );
    if (currentUrlTab && activeTab !== expectedTab) {
      return;
    }

    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let chosenTarget: HTMLElement | null = null;

    const abortForUserInteraction = () => {
      returnFocusUserInteractedRef.current = true;
      activeReturnFocusRef.current = null;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };

    const onPointerDown = () => abortForUserInteraction();
    const onKeyDown = () => abortForUserInteraction();
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target;
      if (t instanceof HTMLElement && t !== document.body && t !== chosenTarget) {
        abortForUserInteraction();
      }
    };

    const focusAndScrollUnobstructed = (target: HTMLElement) => {
      target.focus({ preventScroll: true });
      let topSafe = 12;
      const headerEl = document.querySelector<HTMLElement>('[data-testid="app-header"]');
      if (headerEl) {
        const headerPos = getComputedStyle(headerEl).position;
        const parentEl = headerEl.parentElement;
        const parentPos = parentEl ? getComputedStyle(parentEl).position : '';
        const stickyWrapper =
          headerPos === 'sticky' || headerPos === 'fixed'
            ? headerEl
            : parentEl && (parentPos === 'sticky' || parentPos === 'fixed')
              ? parentEl
              : null;
        if (stickyWrapper) {
          const headerRect = stickyWrapper.getBoundingClientRect();
          if (headerRect.bottom > 0) {
            topSafe = Math.max(topSafe, headerRect.bottom + 12);
          }
        }
      }
      let bottomSafe = window.innerHeight - 12;
      const bottomNav = document.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]');
      if (bottomNav) {
        const navStyle = getComputedStyle(bottomNav);
        const navPos = navStyle.position;
        if (
          navStyle.display !== 'none' &&
          navStyle.visibility !== 'hidden' &&
          (navPos === 'fixed' || navPos === 'sticky')
        ) {
          const navRect = bottomNav.getBoundingClientRect();
          if (navRect.height > 0 && navRect.top > 0 && navRect.top < window.innerHeight) {
            bottomSafe = Math.min(bottomSafe, navRect.top - 12);
          }
        }
      }
      const rect = target.getBoundingClientRect();
      let deltaY = 0;
      if (rect.top < topSafe) {
        deltaY = rect.top - topSafe;
      } else if (rect.bottom > bottomSafe) {
        deltaY = Math.min(rect.bottom - bottomSafe, rect.top - topSafe);
      }
      if (Math.abs(deltaY) > 1) {
        window.scrollBy({ top: deltaY, behavior: 'auto' });
      }
    };

    const scheduleFocus = (target: HTMLElement) => {
      chosenTarget = target;
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('focusin', onFocusIn, true);
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          if (cancelled || returnFocusUserInteractedRef.current) return;
          activeReturnFocusRef.current = null;
          window.removeEventListener('pointerdown', onPointerDown, true);
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('focusin', onFocusIn, true);
          focusAndScrollUnobstructed(target);
        });
      });
    };

    const intentKey = `${intent.entityKind}:${intent.outcome}:${intent.createdId ?? ''}:${intent.savedAssociation ?? 'unknown'}:${intent.timestampMs}`;

    if (intent.outcome === 'saved') {
      if (intent.savedAssociation === 'same_matter' && intent.createdId && activeTab === 'tasksDeadlines') {
        const cardTestId = `${intent.entityKind === 'task' ? 'task-card' : 'deadline-card'}-${intent.createdId}`;
        const cardEl = Array.from(document.querySelectorAll<HTMLElement>('[data-testid]')).find(
          (el) => el.getAttribute('data-testid') === cardTestId && el.offsetParent !== null
        );
        if (cardEl) {
          setContextualReturnNotice(null);
          scheduleFocus(cardEl);
          return () => {
            cancelled = true;
            window.cancelAnimationFrame(raf1);
            window.cancelAnimationFrame(raf2);
            window.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('focusin', onFocusIn, true);
          };
        }
      }

      if (contextualReturnNotice?.intentKey === intentKey && contextualReturnNoticeRef.current) {
        scheduleFocus(contextualReturnNoticeRef.current);
      } else if (!returnFocusNoticeQueuedRef.current) {
        returnFocusNoticeQueuedRef.current = true;
        const message = buildContextualReturnNoticeMessage({
          entityKind: intent.entityKind,
          association: intent.savedAssociation ?? 'unknown',
          savedStatus: intent.savedStatus,
        });
        setContextualReturnNotice({
          intentKey,
          entityKind: intent.entityKind,
          createdId: intent.createdId,
          message,
        });
      }
    } else {
      setContextualReturnNotice(null);
      const mobileSelect = mobileTabSelectRef.current;
      const target =
        mobileSelect && mobileSelect.offsetParent !== null
          ? mobileSelect
          : (tabRefs.current[activeTab] ?? null);
      if (target) {
        scheduleFocus(target);
      } else {
        activeReturnFocusRef.current = null;
      }
    }

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focusin', onFocusIn, true);
    };
  }, [
    viewLocked,
    activeTab,
    matter.id,
    canReadFinance,
    contextualReturnNotice,
    consumePendingReturnFocus,
    initialTasks,
    initialDeadlines,
  ]);

  const clients = parties.filter((p) => p.role === 'CLIENT');
  const opponents = parties.filter((p) => p.role === 'OPPONENT');
  const otherParties = parties.filter((p) => p.role === 'OTHER');

  const hasMissingPaperLocation = !matter.paperLocationId && matter.status === 'ACTIVE';

  const handleOpenPartyModal = () => {
    setActionMessage(null);
    setActionError(null);
    setPartyActionError(null);
    setPartySearchError(null);
    setInlineCreatedPartyId(null);
    if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    partySearchGenRef.current++;
    setSearchedParties([]);
    setShowAddPartyModal(true);
  };

  const closePartyModal = () => {
    // U4: invalidate any in-flight search so a late response cannot repopulate
    // the panel after it was closed.
    if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    partySearchGenRef.current++;
    setSearchedParties([]);
    setIsSearchingParty(false);
    setInlineCreatedPartyId(null);
    setShowAddPartyModal(false);
  };

  const openInlineMatterPartyDialog = (triggerEl: HTMLButtonElement | null) => {
    inlinePartyTriggerRef.current = triggerEl;
    shouldRestoreInlinePartyFocusRef.current = true;
    setInlineCreatePartyEpoch((ep) => ep + 1);
    setShowInlineCreateParty(true);
  };

  useEffect(() => {
    if (
      inlinePartyFocusSeq === 0 ||
      showInlineCreateParty ||
      !showAddPartyModal ||
      !selectedPartyId
    ) {
      return;
    }
    let rafId: number | null = null;
    const timeoutId = setTimeout(() => {
      rafId = requestAnimationFrame(() => {
        if (isFocusableElement(partyLinkSubmitRef.current)) {
          partyLinkSubmitRef.current.focus();
        }
      });
    }, 0);
    return () => {
      clearTimeout(timeoutId);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [inlinePartyFocusSeq, selectedPartyId, showAddPartyModal, showInlineCreateParty]);

  const handleInlineMatterPartySelected = (
    party: InlinePartySelectedValue,
    source: 'created' | 'existing'
  ) => {
    if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    partySearchGenRef.current += 1;
    setIsSearchingParty(false);
    setPartySearchError(null);
    setSearchedParties([]);
    setSelectedPartyId(party.id);
    setPartySearchQuery(party.name);
    setInlineCreatedPartyId(source === 'created' ? party.id : null);
    shouldRestoreInlinePartyFocusRef.current = false;
    setShowInlineCreateParty(false);
    setInlinePartyFocusSeq((seq) => seq + 1);
    requestAnimationFrame(() => {
      showToast(
        source === 'created'
          ? 'تم حفظ الطرف في دليل الأطراف واختياره للربط'
          : 'تم اختيار الطرف المسجّل مسبقاً للربط'
      );
    });
  };

  const hasUnsavedModalInput = Boolean(
    pendingAssocOp ||
      ((showArchiveMatterModal || showReopenMatterModal) && matterLifecycleReason.trim()) ||
      (selectedProceedingForLifecycle && proceedingLifecycleReason.trim()) ||
      (showAddPartyModal && (selectedPartyId || partyNotes.trim())) ||
      (showAddPoaModal && selectedPoaId)
  );
  const hasPendingOperations = Boolean(
    isLifecycleSubmitting ||
      isProceedingLifecycleSubmitting ||
      isAssocSubmitting ||
      isSubmittingParty ||
      isSubmittingPoa
  );
  useLeaveGuard(hasUnsavedModalInput, hasPendingOperations);

  const openArchiveMatterModal = () => {
    if (pendingLifecycleOpRef.current && pendingLifecycleOpRef.current.kind !== 'archiveMatter') {
      setActionMessage(null);
      setActionError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}). يرجى حسمها أولاً.`);
      return;
    }
    setActionError(null);
    const isFrozenMatching = pendingLifecycleOpRef.current?.kind === 'archiveMatter';
    if (!isFrozenMatching) {
      setLifecycleError(null);
      setLifecycleSessionExpired(false);
    }
    setMatterLifecycleReason(
      isFrozenMatching && pendingLifecycleOpRef.current?.kind === 'archiveMatter'
        ? pendingLifecycleOpRef.current.payload.reason
        : ''
    );
    setShowArchiveMatterModal(true);
  };

  const closeArchiveMatterModal = useCallback(() => {
    if (isLifecycleSubmitting) return;
    setShowArchiveMatterModal(false);
  }, [isLifecycleSubmitting]);

  const openReopenMatterModal = () => {
    if (pendingLifecycleOpRef.current && pendingLifecycleOpRef.current.kind !== 'reopenMatter') {
      setActionMessage(null);
      setActionError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}). يرجى حسمها أولاً.`);
      return;
    }
    setActionError(null);
    const isFrozenMatching = pendingLifecycleOpRef.current?.kind === 'reopenMatter';
    if (!isFrozenMatching) {
      setLifecycleError(null);
      setLifecycleSessionExpired(false);
    }
    setMatterLifecycleReason(
      isFrozenMatching && pendingLifecycleOpRef.current?.kind === 'reopenMatter'
        ? pendingLifecycleOpRef.current.payload.reason
        : ''
    );
    setShowReopenMatterModal(true);
  };

  const closeReopenMatterModal = useCallback(() => {
    if (isLifecycleSubmitting) return;
    setShowReopenMatterModal(false);
  }, [isLifecycleSubmitting]);

  const openProceedingLifecycleModal = (
    proc: ProceedingSummaryDTO,
    action: 'archive' | 'reopen'
  ) => {
    if (
      pendingLifecycleOpRef.current &&
      !(
        ((action === 'archive' && pendingLifecycleOpRef.current.kind === 'archiveProceeding') ||
          (action === 'reopen' && pendingLifecycleOpRef.current.kind === 'reopenProceeding')) &&
        pendingLifecycleOpRef.current.proceedingId === proc.id
      )
    ) {
      setActionMessage(null);
      setActionError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}). يرجى حسمها أولاً.`);
      return;
    }
    setActionError(null);
    setSelectedProceedingForLifecycle(proc);
    setProceedingLifecycleAction(action);
    const isFrozenMatching =
      pendingLifecycleOpRef.current &&
      ((action === 'archive' && pendingLifecycleOpRef.current.kind === 'archiveProceeding') ||
        (action === 'reopen' && pendingLifecycleOpRef.current.kind === 'reopenProceeding')) &&
      pendingLifecycleOpRef.current.proceedingId === proc.id;
    if (!isFrozenMatching) {
      setProceedingLifecycleError(null);
      setLifecycleSessionExpired(false);
    }
    setProceedingLifecycleReason(
      isFrozenMatching && pendingLifecycleOpRef.current
        ? pendingLifecycleOpRef.current.payload.reason
        : ''
    );
  };

  const closeProceedingLifecycleModal = useCallback(() => {
    if (isProceedingLifecycleSubmitting) return;
    setSelectedProceedingForLifecycle(null);
    setProceedingLifecycleAction(null);
  }, [isProceedingLifecycleSubmitting]);

  // Search Parties for Linking (C11/U4: separate query from selection, clear
  // stale rows on query change, and invalidate generations on selection/close)
  const runPartySearchNow = async (q: string) => {
    if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    const gen = ++partySearchGenRef.current;
    if (!q.trim()) {
      setIsSearchingParty(false);
      setPartySearchError(null);
      setSearchedParties([]);
      return;
    }
    setIsSearchingParty(true);
    setPartySearchError(null);
    try {
      const res = await searchPartiesAction({ query: q.trim(), limit: 10 });
      if (gen !== partySearchGenRef.current) return; // Stale delayed response, discard
      if (res.success) {
        setSearchedParties(
          res.data.parties.map((p) => ({
            id: p.id,
            name: p.name,
            primaryPhone: p.primaryPhone,
          }))
        );
      } else {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setPartySearchError(res.error || 'تعذر البحث عن الأطراف.');
      }
    } catch {
      if (gen === partySearchGenRef.current) {
        setPartySearchError('حدث خطأ في الاتصال أثناء البحث.');
      }
    } finally {
      if (gen === partySearchGenRef.current) {
        setIsSearchingParty(false);
      }
    }
  };

  const handleSearchParties = (q: string) => {
    setPartySearchQuery(q);
    setSelectedPartyId('');
    setInlineCreatedPartyId(null);
    setSearchedParties([]);
    if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
    partySearchGenRef.current++;

    if (!q.trim()) {
      setIsSearchingParty(false);
      setPartySearchError(null);
      return;
    }

    setIsSearchingParty(true);
    setPartySearchError(null);

    partySearchTimerRef.current = setTimeout(() => {
      void runPartySearchNow(q);
    }, 250);
  };

  // Execute Link Party (U1/U3 frozen recovery)
  const executeLinkParty = async (op: Extract<AssociationOp, { kind: 'linkParty' }>) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;
    assocSubmittingRef.current = true;
    setIsAssocSubmitting(true);
    setIsSubmittingParty(true);
    setPartyActionError(null);
    try {
      const res = await linkMatterPartyAction({
        ...op.payload,
        idempotencyKey: op.key,
      });

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setAssocSessionExpired(true);
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً.'
          );
        } else {
          if (pendingAssocOpRef.current?.key === op.key) {
            updatePendingAssocOp(null);
          }
          setPartyActionError(res.error || 'تعذر ربط الطرف بالملف.');
        }
        return;
      }

      if (pendingAssocOpRef.current?.key === op.key) {
        updatePendingAssocOp(null);
        setAssocSessionExpired(false);
      }
      setShowAddPartyModal(false);
      partySearchGenRef.current++;
      setSearchedParties([]);
      setSelectedPartyId('');
      setInlineCreatedPartyId(null);
      setPartySearchQuery('');
      setPartyNotes('');
      setIsPrimaryContact(false);
      router.refresh();
      setMatter((prev) => {
        const existingParties = (prev.parties || []).map((p) =>
          res.data.role === 'CLIENT' && res.data.isPrimaryContact && p.id !== res.data.id
            ? { ...p, isPrimaryContact: false }
            : p
        );
        const alreadyPresent = existingParties.some((p) => p.id === res.data.id);
        return {
          ...prev,
          version: prev.version + 1,
          parties: alreadyPresent
            ? existingParties.map((p) => (p.id === res.data.id ? res.data : p))
            : [...existingParties, res.data],
        };
      });
      setActionMessage('تم ربط الطرف بالملف بنجاح.');
    } catch (err: unknown) {
      if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
        updatePendingAssocOp(op);
      }
      setPartyActionError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال.'));
    } finally {
      assocSubmittingRef.current = false;
      setIsSubmittingParty(false);
      setIsAssocSubmitting(false);
    }
  };

  const handleLinkParty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPartyId || isAssocSubmitting) return;

    if (
      pendingAssocOpRef.current &&
      (pendingAssocOpRef.current.kind !== 'linkParty' ||
        pendingAssocOpRef.current.targetId !== selectedPartyId)
    ) {
      setPartyActionError(
        'توجد عملية سابقة قيد الانتظار أو لم يتأكد اكتمالها بعد. يرجى إعادة محاولة أو حسم العملية العالقة أولاً قبل بدء عملية جديدة.'
      );
      return;
    }

    let op = pendingAssocOpRef.current;
    if (!op || op.kind !== 'linkParty') {
      op = {
        kind: 'linkParty',
        key: generateClientRequestId('lp'),
        targetId: selectedPartyId,
        payload: {
          matterId: matter.id,
          partyId: selectedPartyId,
          role: selectedPartyRole,
          isPrimaryContact: selectedPartyRole === 'CLIENT' && isPrimaryContact,
          billingEnabled: selectedPartyRole === 'CLIENT',
          notes: partyNotes.trim() || null,
        },
        description: 'ربط طرف بالملف',
      };
      pendingAssocOpRef.current = op;
    }
    await executeLinkParty(op as Extract<AssociationOp, { kind: 'linkParty' }>);
  };

  // Execute Unlink Party (U1/U3 frozen recovery)
  const executeUnlinkParty = async (op: Extract<AssociationOp, { kind: 'unlinkParty' }>) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;
    assocSubmittingRef.current = true;
    setIsAssocSubmitting(true);
    setPartyActionError(null);
    try {
      const res = await unlinkMatterPartyAction({
        ...op.payload,
        idempotencyKey: op.key,
      });

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setAssocSessionExpired(true);
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً.'
          );
        } else {
          if (pendingAssocOpRef.current?.key === op.key) {
            updatePendingAssocOp(null);
          }
          setPartyActionError(res.error || 'تعذر إزالة الطرف.');
        }
        return;
      }

      if (pendingAssocOpRef.current?.key === op.key) {
        updatePendingAssocOp(null);
        setAssocSessionExpired(false);
      }
      setMatter((prev) => ({
        ...prev,
        version: prev.version + 1,
        parties: prev.parties?.filter((p) => p.id !== op.targetId),
      }));
      router.refresh();
      setActionMessage('تمت إزالة الطرف من الملف بنجاح.');
    } catch (err: unknown) {
      if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
        updatePendingAssocOp(op);
      }
      setPartyActionError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال.'));
    } finally {
      assocSubmittingRef.current = false;
      setIsAssocSubmitting(false);
    }
  };

  const startConfirmedUnlinkParty = async (partyLink: MatterPartySummaryDTO) => {
    let op = pendingAssocOpRef.current;
    if (!op || op.kind !== 'unlinkParty' || op.targetId !== partyLink.id) {
      op = {
        kind: 'unlinkParty',
        key: generateClientRequestId('up'),
        targetId: partyLink.id,
        partyName: partyLink.partyName,
        payload: {
          id: partyLink.id,
          matterId: matter.id,
          expectedVersion: partyLink.version,
        },
        description: `إزالة الطرف "${partyLink.partyName}"`,
      };
      pendingAssocOpRef.current = op;
    }
    await executeUnlinkParty(op as Extract<AssociationOp, { kind: 'unlinkParty' }>);
  };

  const handleUnlinkParty = (partyLink: MatterPartySummaryDTO) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;

    if (
      pendingAssocOpRef.current &&
      (pendingAssocOpRef.current.kind !== 'unlinkParty' ||
        pendingAssocOpRef.current.targetId !== partyLink.id)
    ) {
      setPartyActionError(
        'توجد عملية سابقة قيد الانتظار أو لم يتأكد اكتمالها بعد. يرجى إعادة محاولة أو حسم العملية العالقة أولاً قبل بدء عملية جديدة.'
      );
      return;
    }

    setConfirmUnlinkTarget({ kind: 'party', partyLink });
  };

  // Execute Toggle Primary Contact (U1/U3 frozen recovery)
  const executeTogglePrimary = async (op: Extract<AssociationOp, { kind: 'togglePrimary' }>) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;
    assocSubmittingRef.current = true;
    setIsAssocSubmitting(true);
    setPartyActionError(null);
    try {
      const res = await updateMatterPartyAction({
        ...op.payload,
        idempotencyKey: op.key,
      });

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setAssocSessionExpired(true);
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPartyActionError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً.'
          );
        } else {
          if (pendingAssocOpRef.current?.key === op.key) {
            updatePendingAssocOp(null);
          }
          setPartyActionError(res.error || 'تعذر تعديل جهة الاتصال الأساسية.');
        }
        return;
      }

      if (pendingAssocOpRef.current?.key === op.key) {
        updatePendingAssocOp(null);
        setAssocSessionExpired(false);
      }
      setMatter((prev) => ({
        ...prev,
        version: prev.version + 1,
        parties: prev.parties?.map((p) => {
          if (p.id === op.targetId) return res.data;
          if (res.data.isPrimaryContact && p.role === 'CLIENT') {
            return { ...p, isPrimaryContact: false };
          }
          return p;
        }),
      }));
      router.refresh();
      setActionMessage('تم تحديث جهة الاتصال الأساسية بنجاح.');
    } catch (err: unknown) {
      if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
        updatePendingAssocOp(op);
      }
      setPartyActionError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال.'));
    } finally {
      assocSubmittingRef.current = false;
      setIsAssocSubmitting(false);
    }
  };

  const handleTogglePrimary = async (partyLink: MatterPartySummaryDTO) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;

    if (
      pendingAssocOpRef.current &&
      (pendingAssocOpRef.current.kind !== 'togglePrimary' ||
        pendingAssocOpRef.current.targetId !== partyLink.id)
    ) {
      setPartyActionError(
        'توجد عملية سابقة قيد الانتظار أو لم يتأكد اكتمالها بعد. يرجى إعادة محاولة أو حسم العملية العالقة أولاً قبل بدء عملية جديدة.'
      );
      return;
    }

    let op = pendingAssocOpRef.current;
    if (!op || op.kind !== 'togglePrimary' || op.targetId !== partyLink.id) {
      op = {
        kind: 'togglePrimary',
        key: generateClientRequestId('tp'),
        targetId: partyLink.id,
        payload: {
          id: partyLink.id,
          matterId: matter.id,
          expectedVersion: partyLink.version,
          role: partyLink.role,
          isPrimaryContact: !partyLink.isPrimaryContact,
          billingEnabled: partyLink.billingEnabled,
          notes: partyLink.notes,
        },
        description: `تعديل جهة الاتصال الأساسية للطرف "${partyLink.partyName}"`,
      };
      pendingAssocOpRef.current = op;
    }
    await executeTogglePrimary(op as Extract<AssociationOp, { kind: 'togglePrimary' }>);
  };

  // Load POAs for linking
  const handleOpenPoaModal = async () => {
    const gen = ++poaLoadGenRef.current;
    setActionMessage(null);
    setActionError(null);
    setAvailablePoas([]);
    setSelectedPoaId('');
    setShowAddPoaModal(true);
    setIsLoadingPoas(true);
    setPoaActionError(null);
    try {
      const res = await listMatterAuthorizationOptionsAction(matter.id);
      if (gen !== poaLoadGenRef.current) return;
      if (res.success) {
        setAvailablePoas(res.data);
      } else {
        if (isAuthRecoveryCode(res.code) && typeof window !== 'undefined') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setPoaActionError(res.error || 'تعذر تحميل التوكيلات. يمكنك إعادة المحاولة.');
      }
      setIsLoadingPoas(false);
    } catch {
      if (gen !== poaLoadGenRef.current) return;
      setPoaActionError('حدث خطأ في الاتصال أثناء جلب التوكيلات. القائمة المعروضة غير كاملة.');
      setIsLoadingPoas(false);
    }
  };

  const closePoaModal = () => {
    poaLoadGenRef.current++;
    setIsLoadingPoas(false);
    setShowAddPoaModal(false);
  };

  // Execute Link POA (U1/U3 frozen recovery)
  const executeLinkPoa = async (op: Extract<AssociationOp, { kind: 'linkPoa' }>) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;
    assocSubmittingRef.current = true;
    setIsAssocSubmitting(true);
    setIsSubmittingPoa(true);
    setPoaActionError(null);
    try {
      const res = await linkMatterAuthorizationAction({
        ...op.payload,
        idempotencyKey: op.key,
      });

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setAssocSessionExpired(true);
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPoaActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setPoaActionError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً.'
          );
        } else {
          if (pendingAssocOpRef.current?.key === op.key) {
            updatePendingAssocOp(null);
          }
          setPoaActionError(res.error || 'تعذر ربط التوكيل بالملف.');
        }
        return;
      }

      if (pendingAssocOpRef.current?.key === op.key) {
        updatePendingAssocOp(null);
        setAssocSessionExpired(false);
      }
      setShowAddPoaModal(false);
      poaLoadGenRef.current++;
      setSelectedPoaId('');
      router.refresh();
      setMatter((prev) => {
        const existingAuths = prev.authorizations || [];
        const alreadyPresent = existingAuths.some((a) => a.id === res.data.id);
        return {
          ...prev,
          version: prev.version + 1,
          authorizations: alreadyPresent
            ? existingAuths.map((a) => (a.id === res.data.id ? res.data : a))
            : [...existingAuths, res.data],
        };
      });
      setActionMessage('تم ربط التوكيل بالملف بنجاح.');
    } catch (err: unknown) {
      if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
        updatePendingAssocOp(op);
      }
      setPoaActionError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال.'));
    } finally {
      assocSubmittingRef.current = false;
      setIsSubmittingPoa(false);
      setIsAssocSubmitting(false);
    }
  };

  const handleLinkPoa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPoaId || assocSubmittingRef.current || isAssocSubmitting) return;

    if (
      pendingAssocOpRef.current &&
      (pendingAssocOpRef.current.kind !== 'linkPoa' ||
        pendingAssocOpRef.current.targetId !== selectedPoaId)
    ) {
      setPoaActionError(
        'توجد عملية سابقة قيد الانتظار أو لم يتأكد اكتمالها بعد. يرجى إعادة محاولة أو حسم العملية العالقة أولاً قبل بدء عملية جديدة.'
      );
      return;
    }

    let op = pendingAssocOpRef.current;
    if (!op || op.kind !== 'linkPoa') {
      op = {
        kind: 'linkPoa',
        key: generateClientRequestId('lpoa'),
        targetId: selectedPoaId,
        payload: {
          matterId: matter.id,
          powerOfAttorneyId: selectedPoaId,
        },
        description: 'ربط توكيل بالملف',
      };
      pendingAssocOpRef.current = op;
    }
    await executeLinkPoa(op as Extract<AssociationOp, { kind: 'linkPoa' }>);
  };

  // Execute Unlink POA (U1/U3 frozen recovery)
  const executeUnlinkPoa = async (op: Extract<AssociationOp, { kind: 'unlinkPoa' }>) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;
    assocSubmittingRef.current = true;
    setIsAssocSubmitting(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await unlinkMatterAuthorizationAction({
        ...op.payload,
        idempotencyKey: op.key,
      });

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setAssocSessionExpired(true);
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setActionError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
            updatePendingAssocOp(op);
          }
          setActionError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً.'
          );
        } else {
          if (pendingAssocOpRef.current?.key === op.key) {
            updatePendingAssocOp(null);
          }
          setActionError(`تعذر إلغاء الربط: ${res.error}`);
        }
        return;
      }

      if (pendingAssocOpRef.current?.key === op.key) {
        updatePendingAssocOp(null);
        setAssocSessionExpired(false);
      }
      setMatter((prev) => ({
        ...prev,
        version: prev.version + 1,
        authorizations: prev.authorizations?.filter((a) => a.id !== op.targetId),
      }));
      router.refresh();
      setActionMessage('تم إلغاء ربط التوكيل بنجاح.');
    } catch {
      if (!pendingAssocOpRef.current || pendingAssocOpRef.current.key === op.key) {
        updatePendingAssocOp(op);
      }
      setActionError('حدث خطأ أثناء إلغاء الربط.');
    } finally {
      assocSubmittingRef.current = false;
      setIsAssocSubmitting(false);
    }
  };

  const startConfirmedUnlinkPoa = async (auth: MatterAuthorizationSummaryDTO) => {
    let op = pendingAssocOpRef.current;
    if (!op || op.kind !== 'unlinkPoa' || op.targetId !== auth.id) {
      op = {
        kind: 'unlinkPoa',
        key: generateClientRequestId('upoa'),
        targetId: auth.id,
        payload: {
          id: auth.id,
          matterId: matter.id,
        },
        description: 'إلغاء ربط توكيل',
      };
      pendingAssocOpRef.current = op;
    }
    await executeUnlinkPoa(op as Extract<AssociationOp, { kind: 'unlinkPoa' }>);
  };

  const handleUnlinkPoa = (auth: MatterAuthorizationSummaryDTO) => {
    if (assocSubmittingRef.current || isAssocSubmitting) return;

    if (
      pendingAssocOpRef.current &&
      (pendingAssocOpRef.current.kind !== 'unlinkPoa' ||
        pendingAssocOpRef.current.targetId !== auth.id)
    ) {
      setActionError(
        'توجد عملية سابقة قيد الانتظار أو لم يتأكد اكتمالها بعد. يرجى إعادة محاولة أو حسم العملية العالقة أولاً قبل بدء عملية جديدة.'
      );
      return;
    }

    setConfirmUnlinkTarget({ kind: 'poa', auth });
  };

  const handleRetryPendingAssoc = async () => {
    const op = pendingAssocOpRef.current;
    if (!op) return;
    if (op.kind === 'linkParty') {
      await executeLinkParty(op);
    } else if (op.kind === 'unlinkParty') {
      await executeUnlinkParty(op);
    } else if (op.kind === 'togglePrimary') {
      await executeTogglePrimary(op);
    } else if (op.kind === 'linkPoa') {
      await executeLinkPoa(op);
    } else if (op.kind === 'unlinkPoa') {
      await executeUnlinkPoa(op);
    }
  };

  const isMatterArchived = matter.status === 'ARCHIVED' || Boolean(matter.archivedAt);

  const executeArchiveMatter = async (op: Extract<LifecycleOp, { kind: 'archiveMatter' }>) => {
    if (lifecycleSubmittingRef.current) return;
    lifecycleSubmittingRef.current = true;
    setIsLifecycleSubmitting(true);
    setLifecycleError(null);
    try {
      const res = await archiveMatterAction({
        ...op.payload,
        idempotencyKey: op.key,
      }, ownerId);
      const isDefinitiveFailure =
        !res.success &&
        !isAuthRecoveryCode(res.code) &&
        Boolean(res.code) &&
        res.code !== 'INTERNAL_ERROR' &&
        res.code !== 'DATABASE_UNAVAILABLE' &&
        res.code !== 'IDEMPOTENCY_CONCURRENT_CONFLICT';
      if (res.success || isDefinitiveFailure) {
        lifecycleDraft.clear();
      }
      if (!lifecycleDraft.isCurrent()) return;

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          updatePendingLifecycleOp(op);
          setLifecycleSessionExpired(true);
          setLifecycleError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة بنفس الطلب.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(op);
          setLifecycleError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'
          );
        } else {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(null);
          setLifecycleError(res.error || 'تعذر أرشفة الملف.');
        }
        return;
      }

      setLifecycleSessionExpired(false);
      updatePendingLifecycleOp(null);
      setMatter((prev) => ({
        ...prev,
        status: 'ARCHIVED',
        archivedAt: res.data.archivedAt,
        version: res.data.version,
      }));
      setShowArchiveMatterModal(false);
      setMatterLifecycleReason('');
      setActionMessage('تمت أرشفة ملف القضية بنجاح.');
      router.refresh();
    } catch (err: unknown) {
      if (!lifecycleDraft.isCurrent()) return;
      updatePendingLifecycleOp(op);
      setLifecycleError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'));
    } finally {
      lifecycleSubmittingRef.current = false;
      setIsLifecycleSubmitting(false);
    }
  };

  const handleArchiveMatter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lifecycleSubmittingRef.current || isLifecycleSubmitting) return;

    if (pendingLifecycleOpRef.current) {
      if (pendingLifecycleOpRef.current.kind === 'archiveMatter') {
        await executeArchiveMatter(pendingLifecycleOpRef.current as Extract<LifecycleOp, { kind: 'archiveMatter' }>);
        return;
      }
      setLifecycleError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}).`);
      return;
    }

    if (matterLifecycleReason.trim().length < 3) {
      setLifecycleError('سبب الأرشفة مطلوب ويجب ألا يقل عن 3 أحرف.');
      return;
    }

    const op: Extract<LifecycleOp, { kind: 'archiveMatter' }> = {
      kind: 'archiveMatter',
      key: generateClientRequestId('arch-m'),
      payload: {
        matterId: matter.id,
        reason: matterLifecycleReason.trim(),
        expectedVersion: matter.version,
      },
      description: 'أرشفة ملف القضية',
    };
    updatePendingLifecycleOp(op);
    await executeArchiveMatter(op);
  };

  const executeReopenMatter = async (op: Extract<LifecycleOp, { kind: 'reopenMatter' }>) => {
    if (lifecycleSubmittingRef.current) return;
    lifecycleSubmittingRef.current = true;
    setIsLifecycleSubmitting(true);
    setLifecycleError(null);
    try {
      const res = await reopenMatterAction({
        ...op.payload,
        idempotencyKey: op.key,
      }, ownerId);
      const isDefinitiveFailure =
        !res.success &&
        !isAuthRecoveryCode(res.code) &&
        Boolean(res.code) &&
        res.code !== 'INTERNAL_ERROR' &&
        res.code !== 'DATABASE_UNAVAILABLE' &&
        res.code !== 'IDEMPOTENCY_CONCURRENT_CONFLICT';
      if (res.success || isDefinitiveFailure) {
        lifecycleDraft.clear();
      }
      if (!lifecycleDraft.isCurrent()) return;

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          updatePendingLifecycleOp(op);
          setLifecycleSessionExpired(true);
          setLifecycleError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة بنفس الطلب.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(op);
          setLifecycleError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'
          );
        } else {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(null);
          setLifecycleError(res.error || 'تعذر إعادة فتح الملف.');
        }
        return;
      }

      setLifecycleSessionExpired(false);
      updatePendingLifecycleOp(null);
      setMatter((prev) => ({
        ...prev,
        status: (res.data.status as MatterStatus) || 'ACTIVE',
        archivedAt: null,
        version: res.data.version,
      }));
      setShowReopenMatterModal(false);
      setMatterLifecycleReason('');
      setActionMessage('تمت إعادة فتح ملف القضية بنجاح.');
      router.refresh();
    } catch (err: unknown) {
      if (!lifecycleDraft.isCurrent()) return;
      updatePendingLifecycleOp(op);
      setLifecycleError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'));
    } finally {
      lifecycleSubmittingRef.current = false;
      setIsLifecycleSubmitting(false);
    }
  };

  const handleReopenMatter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lifecycleSubmittingRef.current || isLifecycleSubmitting) return;

    if (pendingLifecycleOpRef.current) {
      if (pendingLifecycleOpRef.current.kind === 'reopenMatter') {
        await executeReopenMatter(pendingLifecycleOpRef.current as Extract<LifecycleOp, { kind: 'reopenMatter' }>);
        return;
      }
      setLifecycleError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}).`);
      return;
    }

    if (matterLifecycleReason.trim().length < 3) {
      setLifecycleError('سبب إعادة الفتح مطلوب ويجب ألا يقل عن 3 أحرف.');
      return;
    }

    const op: Extract<LifecycleOp, { kind: 'reopenMatter' }> = {
      kind: 'reopenMatter',
      key: generateClientRequestId('reop-m'),
      payload: {
        matterId: matter.id,
        reason: matterLifecycleReason.trim(),
        expectedVersion: matter.version,
      },
      description: 'إعادة فتح ملف القضية',
    };
    updatePendingLifecycleOp(op);
    await executeReopenMatter(op);
  };

  const executeArchiveProceeding = async (op: Extract<LifecycleOp, { kind: 'archiveProceeding' }>) => {
    if (procLifecycleSubmittingRef.current) return;
    procLifecycleSubmittingRef.current = true;
    setIsProceedingLifecycleSubmitting(true);
    setProceedingLifecycleError(null);
    try {
      const res = await archiveProceedingAction({
        ...op.payload,
        idempotencyKey: op.key,
      }, ownerId);
      const isDefinitiveFailure =
        !res.success &&
        !isAuthRecoveryCode(res.code) &&
        Boolean(res.code) &&
        res.code !== 'INTERNAL_ERROR' &&
        res.code !== 'DATABASE_UNAVAILABLE' &&
        res.code !== 'IDEMPOTENCY_CONCURRENT_CONFLICT';
      if (res.success || isDefinitiveFailure) {
        lifecycleDraft.clear();
      }
      if (!lifecycleDraft.isCurrent()) return;

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          updatePendingLifecycleOp(op);
          setLifecycleSessionExpired(true);
          setProceedingLifecycleError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة بنفس الطلب.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(op);
          setProceedingLifecycleError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'
          );
        } else {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(null);
          setProceedingLifecycleError(res.error || 'تعذر أرشفة القيد القضائي.');
        }
        return;
      }

      setLifecycleSessionExpired(false);
      updatePendingLifecycleOp(null);
      // NOTE (Spec 4): Closed Proceeding must not be presented as archived, and archiving keeps existing status
      setMatter((prev) => ({
        ...prev,
        version: prev.version + 1,
        proceedings: prev.proceedings?.map((p) =>
          p.id === op.proceedingId
            ? { ...p, archivedAt: res.data.archivedAt, version: res.data.version }
            : p
        ),
      }));
      setSelectedProceedingForLifecycle(null);
      setProceedingLifecycleAction(null);
      setProceedingLifecycleReason('');
      setActionMessage('تمت أرشفة القيد القضائي بنجاح.');
      router.refresh();
    } catch (err: unknown) {
      if (!lifecycleDraft.isCurrent()) return;
      updatePendingLifecycleOp(op);
      setProceedingLifecycleError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'));
    } finally {
      procLifecycleSubmittingRef.current = false;
      setIsProceedingLifecycleSubmitting(false);
    }
  };

  const handleArchiveProceeding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProceedingForLifecycle || procLifecycleSubmittingRef.current || isProceedingLifecycleSubmitting) return;

    if (pendingLifecycleOpRef.current) {
      if (
        pendingLifecycleOpRef.current.kind === 'archiveProceeding' &&
        pendingLifecycleOpRef.current.proceedingId === selectedProceedingForLifecycle.id
      ) {
        await executeArchiveProceeding(pendingLifecycleOpRef.current as Extract<LifecycleOp, { kind: 'archiveProceeding' }>);
        return;
      }
      setProceedingLifecycleError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}).`);
      return;
    }

    if (proceedingLifecycleReason.trim().length < 3) {
      setProceedingLifecycleError('سبب الأرشفة مطلوب ويجب ألا يقل عن 3 أحرف.');
      return;
    }

    const op: Extract<LifecycleOp, { kind: 'archiveProceeding' }> = {
      kind: 'archiveProceeding',
      key: generateClientRequestId('arch-p'),
      proceedingId: selectedProceedingForLifecycle.id,
      payload: {
        proceedingId: selectedProceedingForLifecycle.id,
        matterId: matter.id,
        reason: proceedingLifecycleReason.trim(),
        expectedVersion: selectedProceedingForLifecycle.version ?? 1,
      },
      description: 'أرشفة القيد القضائي',
    };
    updatePendingLifecycleOp(op);
    await executeArchiveProceeding(op);
  };

  const executeReopenProceeding = async (op: Extract<LifecycleOp, { kind: 'reopenProceeding' }>) => {
    if (procLifecycleSubmittingRef.current) return;
    procLifecycleSubmittingRef.current = true;
    setIsProceedingLifecycleSubmitting(true);
    setProceedingLifecycleError(null);
    try {
      const res = await reopenProceedingAction({
        ...op.payload,
        idempotencyKey: op.key,
      }, ownerId);
      const isDefinitiveFailure =
        !res.success &&
        !isAuthRecoveryCode(res.code) &&
        Boolean(res.code) &&
        res.code !== 'INTERNAL_ERROR' &&
        res.code !== 'DATABASE_UNAVAILABLE' &&
        res.code !== 'IDEMPOTENCY_CONCURRENT_CONFLICT';
      if (res.success || isDefinitiveFailure) {
        lifecycleDraft.clear();
      }
      if (!lifecycleDraft.isCurrent()) return;

      if (!res.success) {
        if (isAuthRecoveryCode(res.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          updatePendingLifecycleOp(op);
          setLifecycleSessionExpired(true);
          setProceedingLifecycleError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقي الطلب معلقاً؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة بنفس الطلب.');
        } else if (
          !res.code ||
          res.code === 'INTERNAL_ERROR' ||
          res.code === 'DATABASE_UNAVAILABLE' ||
          res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
        ) {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(op);
          setProceedingLifecycleError(
            res.code === 'IDEMPOTENCY_CONCURRENT_CONFLICT'
              ? 'الطلب لا يزال قيد التنفيذ. أعد المحاولة بنفس الطلب.'
              : res.error || 'تعذّر تأكيد الحفظ. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'
          );
        } else {
          setLifecycleSessionExpired(false);
          updatePendingLifecycleOp(null);
          setProceedingLifecycleError(res.error || 'تعذر إعادة فتح القيد القضائي.');
        }
        return;
      }

      setLifecycleSessionExpired(false);
      updatePendingLifecycleOp(null);
      setMatter((prev) => ({
        ...prev,
        version: prev.version + 1,
        proceedings: prev.proceedings?.map((p) =>
          p.id === op.proceedingId
            ? { ...p, status: (res.data.status as ProceedingStatus) || p.status, archivedAt: null, version: res.data.version }
            : p
        ),
      }));
      setSelectedProceedingForLifecycle(null);
      setProceedingLifecycleAction(null);
      setProceedingLifecycleReason('');
      setActionMessage('تمت إعادة فتح القيد القضائي بنجاح.');
      router.refresh();
    } catch (err: unknown) {
      if (!lifecycleDraft.isCurrent()) return;
      updatePendingLifecycleOp(op);
      setProceedingLifecycleError(toLocalizedErrorMessage(err, 'حدث خطأ في الاتصال. أُبقي الطلب معلقاً؛ يمكنك إعادة المحاولة.'));
    } finally {
      procLifecycleSubmittingRef.current = false;
      setIsProceedingLifecycleSubmitting(false);
    }
  };

  const handleReopenProceeding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProceedingForLifecycle || procLifecycleSubmittingRef.current || isProceedingLifecycleSubmitting) return;

    if (pendingLifecycleOpRef.current) {
      if (
        pendingLifecycleOpRef.current.kind === 'reopenProceeding' &&
        pendingLifecycleOpRef.current.proceedingId === selectedProceedingForLifecycle.id
      ) {
        await executeReopenProceeding(pendingLifecycleOpRef.current as Extract<LifecycleOp, { kind: 'reopenProceeding' }>);
        return;
      }
      setProceedingLifecycleError(`توجد عملية معلقة أخرى لم تُحسم بعد (${pendingLifecycleOpRef.current.description}).`);
      return;
    }

    if (proceedingLifecycleReason.trim().length < 3) {
      setProceedingLifecycleError('سبب إعادة الفتح مطلوب ويجب ألا يقل عن 3 أحرف.');
      return;
    }

    const op: Extract<LifecycleOp, { kind: 'reopenProceeding' }> = {
      kind: 'reopenProceeding',
      key: generateClientRequestId('reop-p'),
      proceedingId: selectedProceedingForLifecycle.id,
      payload: {
        proceedingId: selectedProceedingForLifecycle.id,
        matterId: matter.id,
        reason: proceedingLifecycleReason.trim(),
        expectedVersion: selectedProceedingForLifecycle.version ?? 1,
      },
      description: 'إعادة فتح القيد القضائي',
    };
    updatePendingLifecycleOp(op);
    await executeReopenProceeding(op);
  };

  return (
    <div className="space-y-5 max-w-[1280px] mx-auto">
      {/* 1. Diwan 2.0 Folder Header Card (390ms unfold reveal) */}
      <div className="bg-white border border-[#DFE6DF] rounded-[16px] px-6 max-[739px]:px-3.5 py-[18px] max-[739px]:py-3.5 space-y-3.5 diwan-unfold">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5 min-w-0 flex-1">
            <nav aria-label="مسار التنقل" className="text-[0.84rem] text-[#586E68] flex flex-wrap items-center gap-1.5">
              <Link href="/matters" className="inline-flex items-center gap-1 hover:text-[#15594B] font-medium">
                <IconBack className="w-3.5 h-3.5" />
                <span>رجوع</span>
              </Link>
              <span aria-hidden="true" className="opacity-45">/</span>
              <Link href="/matters" className="hover:text-[#15594B] hover:underline">
                القضايا
              </Link>
              <span aria-hidden="true" className="opacity-45">/</span>
              <bdi dir="ltr" className="font-mono text-[#15594B] font-bold">
                {matter.fileCode}
              </bdi>
            </nav>

            <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
              <h1 className="min-w-0 max-w-full text-[1.5rem] max-[739px]:text-[1.24rem] font-bold text-[#162E2A] leading-snug [overflow-wrap:anywhere]">
                {matter.title}
              </h1>
              <button
                type="button"
                data-testid="matter-pin-toggle"
                aria-label={pinnedMatterIds.has(matter.id) ? 'إلغاء تثبيت الملف' : 'تثبيت الملف'}
                aria-pressed={pinnedMatterIds.has(matter.id)}
                onClick={() => {
                  const wasPinned = pinnedMatterIds.has(matter.id);
                  togglePinMatter(matter.id);
                  showToast(wasPinned ? 'تم إلغاء تثبيت الملف' : 'تم تثبيت الملف للوصول السريع');
                  setPinPopped(true);
                  if (pinPopTimerRef.current !== null) window.clearTimeout(pinPopTimerRef.current);
                  pinPopTimerRef.current = window.setTimeout(() => {
                    pinPopTimerRef.current = null;
                    setPinPopped(false);
                  }, 220);
                }}
                className={`inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-[10px] diwan-pressable focus-visible:outline-[3px] focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 ${
                  pinnedMatterIds.has(matter.id)
                    ? 'text-[#A67124] bg-[#FFF1DA]/70'
                    : 'text-[#8EA39B] hover:bg-[#F5F6F2] hover:text-[#15594B]'
                }`}
              >
                <IconStar
                  className={`w-5 h-5 ${pinPopped && !isReducedMotion ? 'diwan-pin-pop' : ''}`}
                  filled={pinnedMatterIds.has(matter.id)}
                />
              </button>
              {isMatterArchived ? (
                <span
                  data-testid="matter-status-badge"
                  className="inline-flex items-center px-2.5 py-0.5 rounded-[7px] text-xs font-bold border bg-stone-100 text-stone-700 border-stone-300"
                >
                  مؤرشف
                </span>
              ) : (
                <span
                  data-testid="matter-status-badge"
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-[7px] text-xs font-bold border ${
                    MATTER_STATUS_CLASSES[matter.status]
                  }`}
                >
                  {MATTER_STATUS_LABELS[matter.status]}
                </span>
              )}
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-[7px] text-xs font-medium bg-[#EFF2EF] text-[#586E68]">
                {MATTER_KIND_LABELS[matter.kind]}
              </span>
            </div>

            {clients.length > 0 && (
              <p className="text-[0.88rem] text-[#586E68]">
                الموكل: <strong className="text-[#162E2A]">{clients.map((c) => c.partyName).join('، ')}</strong>
              </p>
            )}
            <div className="pt-1 [overflow-wrap:anywhere]">
              {hasMissingPaperLocation ? (
                <div
                  role="alert"
                  data-testid="missing-paper-location-warning"
                  className="bg-amber-50 border border-amber-300 rounded-[9px] px-3 py-1.5 flex flex-wrap items-center justify-between gap-1 text-amber-900 shadow-xs"
                >
                  <div className="flex items-start sm:items-center gap-2.5">
                    <div className="text-sm leading-relaxed">
                      <span className="font-bold block text-sm mb-0.5">الملف نشط بدون مكان حفظ ورقي محدد</span>
                    </div>
                  </div>
                  {canWriteClientData && (
                    <Link
                      href={`/matters/${matter.id}/edit`}
                      className="px-3.5 py-1.5 bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold rounded-[9px] shrink-0 self-start sm:self-center transition-colors min-h-[44px] flex items-center justify-center"
                    >
                      تحديد مكان الحفظ
                    </Link>
                  )}
                </div>
              ) : matter.paperLocationName ? (
                <div
                  data-testid="paper-location-card"
                  className="bg-white rounded-[9px] border border-[#E1E5DF] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-sm text-[#182E2A]"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-semibold text-[#586B65]">مكان الحفظ الورقي بالمكتب:</span>
                    <span className="font-bold text-[#15594B]">{matter.paperLocationName}</span>
                  </div>
                  {!isMatterArchived && canWriteClientData && (
                    <Link
                      href={`/matters/${matter.id}/edit`}
                      className="text-[#15594B] hover:underline font-medium min-h-[44px] inline-flex items-center"
                    >
                      تغيير
                    </Link>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
        {!isMatterArchived && (
          <button type="button" className="diwan-tool-toggle w-full lg:hidden" aria-expanded={managementOpen}
            aria-controls="matter-management" data-testid="matter-management-toggle"
            onClick={() => setManagementOpen((open) => !open)}>
            إدارة الملف والطباعة
            <span aria-hidden="true">{managementOpen ? '−' : '+'}</span>
          </button>
        )}
        <DiwanDisclosure
          open={isMatterArchived || managementOpen}
          id="matter-management"
          alwaysVisibleQuery="(min-width: 1024px)"
          alwaysVisibleClass="lg:block"
        >
          <div className="flex flex-wrap items-center gap-2">
            {!isMatterArchived ? (
              <>
                {canWriteClientData && !pendingLifecycleOp && <RecoveryControl kind="Matter" id={matter.id} title={matter.title} version={matter.version} returnTo="/matters" />}
                {canWriteClientData && (
                  <button
                    type="button"
                    data-testid="archive-matter-button"
                    disabled={Boolean(pendingLifecycleOp && pendingLifecycleOp.kind !== 'archiveMatter')}
                    onClick={openArchiveMatterModal}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-bold rounded-[10px] border border-amber-300 diwan-pressable min-h-[44px] disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <span>أرشفة الملف</span>
                  </button>
                )}
                <Link
                  href={`/reports?reportType=MATTER_SUMMARY&matterId=${encodeURIComponent(matter.id)}`}
                  data-testid="matter-export-report-link"
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white hover:bg-[#E9F3ED] text-[#15594B] text-xs font-bold rounded-[10px] border border-[#15594B]/35 diwan-pressable min-h-[44px]"
                >
                  <span>تصدير / طباعة</span>
                </Link>
                {canWriteClientData && (
                  <>
                    <Link
                      href={`/matters/${matter.id}/edit`}
                      data-testid="edit-matter-button"
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#162E2A] text-xs font-bold rounded-[10px] border border-[#DFE6DF] diwan-pressable min-h-[44px]"
                    >
                      <span>تعديل بيانات الملف</span>
                    </Link>
                    <Link
                      href={`/matters/${matter.id}/proceedings/new`}
                      data-testid="add-proceeding-button"
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-[#15594B] hover:bg-[#0D473B] text-white text-xs font-bold rounded-[10px] diwan-pressable min-h-[44px]"
                    >
                      <span>+ إضافة قيد قضائي</span>
                    </Link>
                  </>
                )}
              </>
            ) : canWriteClientData ? (
              <button
                type="button"
                data-testid="reopen-matter-button"
                disabled={Boolean(pendingLifecycleOp && pendingLifecycleOp.kind !== 'reopenMatter')}
                onClick={openReopenMatterModal}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-[#15594B] hover:bg-[#0D473B] text-white text-xs font-bold rounded-[10px] diwan-pressable min-h-[44px] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span>إعادة فتح الملف</span>
              </button>
            ) : null}
          </div>
        </DiwanDisclosure>

        {/* Quick Contextual Actions Strip */}
        {!isMatterArchived && (
          <div className="grid grid-cols-2 min-[480px]:flex min-[480px]:flex-wrap gap-2 pt-3 border-t border-[#E9EDE7] [&>a]:justify-center [&>button]:justify-center [&>a]:text-sm [&>button]:text-sm">
            <button
              type="button"
              onClick={() => switchMatterTab('hearings')}
              className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#162E2A] text-[0.84rem] font-semibold diwan-pressable"
            >
              <IconGavel className="w-4 h-4 text-[#15594B]" />
              <span>جلسة</span>
            </button>
            {canReadDocuments && (
              <Link
                href={`/documents?upload=1&matterId=${encodeURIComponent(matter.id)}`}
                className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#162E2A] text-[0.84rem] font-semibold diwan-pressable"
              >
                <IconDocument className="w-4 h-4 text-[#15594B]" />
                <span>مستند</span>
              </Link>
            )}
            {canReadFinance && (
              <button
                type="button"
                onClick={() => switchMatterTab('finance')}
                className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#162E2A] text-[0.84rem] font-semibold diwan-pressable"
              >
                <IconWallet className="w-4 h-4 text-[#15594B]" />
                <span>دفعة</span>
              </button>
            )}
            <Link
              href={`/tasks?create=1&matterId=${encodeURIComponent(matter.id)}`}
              className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] bg-[#F5F6F2] hover:bg-[#E9F3ED] text-[#162E2A] text-[0.84rem] font-semibold diwan-pressable"
            >
              <IconTask className="w-4 h-4 text-[#15594B]" />
              <span>مهمة</span>
            </Link>
          </div>
        )}
      </div>

      {/* Unresolved Lifecycle Banner */}
      {pendingLifecycleOp && !showArchiveMatterModal && !showReopenMatterModal && !selectedProceedingForLifecycle && (
        <div
          role="alert"
          data-testid="unresolved-lifecycle-banner"
          className="p-3.5 bg-amber-50 border-2 border-amber-300 rounded-[9px] text-amber-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs shadow-xs"
        >
          <div className="space-y-0.5">
            <div className="font-bold flex items-center gap-1.5 text-amber-900 text-sm">
              <span>عملية غير محسومة قيد الانتظار: {pendingLifecycleOp.description}</span>
            </div>
            <p className="text-amber-800">
              تعذّر تأكيد اكتمال العملية. أُبقي الطلب معلقاً بنفس السبب والبيانات.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="reopen-unresolved-lifecycle-button"
              disabled={isLifecycleSubmitting || isProceedingLifecycleSubmitting}
              onClick={() => {
                if (pendingLifecycleOp.kind === 'archiveMatter') {
                  setShowArchiveMatterModal(true);
                } else if (pendingLifecycleOp.kind === 'reopenMatter') {
                  setShowReopenMatterModal(true);
                } else if (
                  pendingLifecycleOp.kind === 'archiveProceeding' ||
                  pendingLifecycleOp.kind === 'reopenProceeding'
                ) {
                  const proc = matter.proceedings?.find((p) => p.id === pendingLifecycleOp.proceedingId);
                  if (proc) {
                    setSelectedProceedingForLifecycle(proc);
                    setProceedingLifecycleAction(
                      pendingLifecycleOp.kind === 'archiveProceeding' ? 'archive' : 'reopen'
                    );
                  } else {
                    setActionError('القيد القضائي المرتبط بهذه العملية المعلّقة لم يعد ظاهراً في بيانات الملف. يمكنك بدء طلب جديد بعد تحديث الصفحة.');
                  }
                }
              }}
              className="px-3.5 py-1.5 bg-amber-700 hover:bg-amber-800 text-white font-bold rounded-[9px] transition-colors whitespace-nowrap min-h-[44px]"
            >
              متابعة وإعادة المحاولة
            </button>
            <button
              type="button"
              data-testid="reset-unresolved-lifecycle-button"
              disabled={isLifecycleSubmitting || isProceedingLifecycleSubmitting}
              onClick={() => {
                updatePendingLifecycleOp(null);
                setLifecycleSessionExpired(false);
                setLifecycleError(null);
                setProceedingLifecycleError(null);
              }}
              className="px-3.5 py-1.5 bg-white hover:bg-amber-100 text-amber-900 border border-amber-400 font-semibold rounded-[9px] transition-colors whitespace-nowrap min-h-[44px]"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}

      {/* Read-Only Banner for Archived Matter */}
      {isMatterArchived && (
        <div
          role="alert"
          data-testid="matter-archived-banner"
          className="p-4 bg-stone-100 border-2 border-stone-300 rounded-[9px] text-stone-900 space-y-1 shadow-xs"
        >
          <div className="flex items-center gap-2 font-bold text-sm text-stone-900">
            <span>ملف القضية مؤرشف — وضع القراءة فقط</span>
          </div>
          <p className="text-xs text-stone-700 leading-relaxed">
            تمت أرشفة هذا الملف وهو في حالة قراءة فقط. تم تعطيل عمليات التعديل وإضافة القيود وربط الأطراف والتوكيلات. لإجراء أي تعديل، يجب إعادة فتح الملف أولاً.
          </p>
        </div>
      )}

      {/* Notifications */}
      {actionMessage && (
        <div
          role="status"
          data-testid="detail-action-message"
          className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-[9px] text-xs flex items-center justify-between"
        >
          <span><span aria-hidden="true">✓</span> {actionMessage}</span>
          <button
            type="button"
            onClick={() => setActionMessage(null)}
            aria-label="إغلاق رسالة التأكيد"
            className="text-emerald-700 hover:text-emerald-900 font-bold px-2 py-0.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          data-testid="detail-action-error"
          className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs flex items-center justify-between"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="إغلاق رسالة الخطأ"
            className="text-red-700 hover:text-red-900 font-bold px-2 py-0.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {partyActionError && !showAddPartyModal && (
        <div
          role="alert"
          data-testid="party-action-error"
          className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs flex items-center justify-between"
        >
          <span>{partyActionError}</span>
          <button
            type="button"
            onClick={() => setPartyActionError(null)}
            aria-label="إغلاق رسالة خطأ الأطراف"
            className="text-red-700 hover:text-red-900 font-bold px-2 py-0.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}

      {/* Session Recovery Banner for Association Mutations (U1/U3) */}
      {assocSessionExpired && (
        <div
          role="alert"
          data-testid="assoc-session-recovery-alert"
          className="p-4 bg-amber-50 border border-amber-300 rounded-[9px] text-amber-900 space-y-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>انتهت صلاحية الجلسة أو يلزم استكمال التحقق أثناء تعديل العلاقات</span>
          </div>
          <p className="leading-relaxed">
            تم إبقاء الطلب الأصلي ({pendingAssocOp?.description || 'العملية'}) معلقاً بنفس بياناته. سجّل الدخول في نافذة جديدة ثم اضغط على زر إعادة المحاولة لإتمامه دون تكرار.
          </p>
          <div className="flex items-center gap-3 pt-1">
            <a
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="assoc-session-login-link"
              className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] hover:bg-[#114252] transition-colors inline-flex items-center min-h-[44px]"
            >
              فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
            </a>
            <button
              type="button"
              onClick={handleRetryPendingAssoc}
              disabled={isAssocSubmitting}
              data-testid="assoc-session-retry-button"
              className="px-3 py-1.5 border border-[#15594B] text-[#15594B] bg-white text-xs font-semibold rounded-[9px] hover:bg-[#F7F8F5] disabled:opacity-50 transition-colors min-h-[44px]"
            >
              إعادة محاولة العملية
            </button>
            <button
              type="button"
              disabled={isAssocSubmitting}
              onClick={() => {
                updatePendingAssocOp(null);
                setAssocSessionExpired(false);
                setPartyActionError(null);
                setPoaActionError(null);
                setActionError(null);
              }}
              data-testid="assoc-session-reset-button"
              className="px-3 py-1.5 border border-amber-400 text-amber-900 bg-white text-xs font-semibold rounded-[9px] hover:bg-amber-100 disabled:opacity-50 transition-colors min-h-[44px]"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}

      {/* Frozen Association Operation Banner (U1) */}
      {pendingAssocOp && !assocSessionExpired && (
        <div
          role="alert"
          data-testid="assoc-operation-pending-banner"
          className="p-4 bg-sky-50 border border-sky-300 rounded-[9px] text-sky-950 space-y-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <span>عملية ({pendingAssocOp.description}) معلّقة بانتظار نتيجة مؤكدة</span>
          </div>
          <p className="leading-relaxed">
            أُبقي الطلب بنفس بياناته لمنع التكرار. أعد المحاولة للتأكد من النتيجة.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRetryPendingAssoc}
              disabled={isAssocSubmitting}
              data-testid="assoc-operation-retry-button"
              className="px-3 py-1.5 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] disabled:opacity-50 min-h-[44px]"
            >
              إعادة محاولة العملية الأصلية
            </button>
            <button
              type="button"
              disabled={isAssocSubmitting}
              onClick={() => {
                updatePendingAssocOp(null);
                setAssocSessionExpired(false);
                setPartyActionError(null);
                setPoaActionError(null);
                setActionError(null);
              }}
              data-testid="assoc-operation-reset-button"
              className="px-3 py-1.5 bg-white border border-sky-400 text-sky-900 text-xs font-semibold rounded-[9px] disabled:opacity-50 min-h-[44px]"
            >
              بدء طلب جديد
            </button>
          </div>
        </div>
      )}


      {(matter.paperFileCode || matter.verificationStatus) && (
        <div
          dir="rtl"
          data-testid="matter-migration-verification-card"
          className="bg-white rounded-[9px] border border-[#E1E5DF] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-[#182E2A]"
        >
          <div className="flex flex-wrap items-center gap-3">
            {matter.paperFileCode && (
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-[#586B65]">كود الملف الورقي:</span>
                <bdi
                  dir="ltr"
                  className="font-mono font-bold text-[#15594B] bg-slate-50 px-2 py-0.5 rounded border border-slate-200"
                >
                  {matter.paperFileCode}
                </bdi>
              </div>
            )}
            {matter.verificationStatus && (
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-[#586B65]">حالة مراجعة البيانات:</span>
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded font-semibold border ${
                    matter.verificationStatus === 'VERIFIED'
                      ? 'bg-[#E6F4EA] text-[#137333] border-[#B7DFBF]'
                      : matter.verificationStatus === 'DISPUTED'
                        ? 'bg-[#FDECEA] text-[#A4262C] border-[#F5C2C7]'
                        : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  {matter.verificationStatus === 'VERIFIED'
                    ? 'تمت مراجعة البيانات'
                    : matter.verificationStatus === 'DISPUTED'
                      ? 'بيانات محل خلاف'
                      : 'البيانات لسه محتاجة مراجعة'}
                </span>
              </div>
            )}
          </div>
          {(matter.verifiedByName || matter.verifiedDate) && (
            <div className="flex flex-wrap items-center gap-3 text-[#586B65]">
              {matter.verifiedByName && (
                <span>
                  المراجع: <strong className="text-[#182E2A]">{matter.verifiedByName}</strong>
                </span>
              )}
              {matter.verifiedDate && (
                <span>
                  تاريخ المراجعة:{' '}
                  <bdi dir="ltr" className="font-mono text-[#182E2A]">
                    {matter.verifiedDate}
                  </bdi>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3. Core Meta Summary Card */}
      <div className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 shadow-xs grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
        <div>
          <span className="block text-[#586B65] mb-1 font-medium">كود الملف الداخلي:</span>
          <bdi dir="ltr" className="font-mono text-sm font-bold text-[#15594B] bg-slate-50 px-2 py-0.5 rounded border border-slate-200 inline-block">
            {matter.fileCode}
          </bdi>
        </div>

        <div>
          <span className="block text-[#586B65] mb-1 font-medium">طبيعة العمل:</span>
          <span className="font-bold text-[#182E2A] text-sm">
            {MATTER_KIND_LABELS[matter.kind]}
          </span>
        </div>

        <div>
          <span className="block text-[#586B65] mb-1 font-medium">دائرة التخصص:</span>
          <span className="font-bold text-[#182E2A] text-sm">
            {matter.practiceAreaName || '—'}
          </span>
        </div>

        <div>
          <span className="block text-[#586B65] mb-1 font-medium">تاريخ الفتح:</span>
          <span className="font-bold text-[#182E2A] text-sm">
            {formatCairoDateOnly(matter.openingDate)}
          </span>
        </div>
      </div>

      {/* 4. Diwan 2.0 Navigation Tabs (8 tabs, select on <=739px, sliding underline on >=740px) */}
      <div>
        <div className="min-[740px]:hidden mb-3">
          <label className="flex items-center gap-2.5 text-[0.9rem] font-semibold text-[#162E2A]">
            <span className="shrink-0">أقسام الملف</span>
            <select
              ref={mobileTabSelectRef}
              aria-label="أقسام ملف القضية"
              data-testid="matter-tab-select"
              value={activeTab}
              onChange={(e) => switchMatterTab(e.target.value as MatterDetailTabId)}
              className="flex-1 min-h-[45px] rounded-[9px] border border-[#B6C7BF] bg-white px-3 text-[#15594B] font-bold"
            >
              <option value="overview">نظرة عامة</option>
              <option value="parties">الأطراف ({parties.length})</option>
              <option value="proceedings">القيود القضائية ({proceedings.length})</option>
              <option value="hearings">الجلسات والقرارات ({hearingCount})</option>
              <option value="authorizations">المستندات والتوكيلات ({(matterDocuments?.length ?? 0) + authorizations.length})</option>
              <option value="tasksDeadlines">
                المهام والمواعيد ({tasksError || deadlinesError ? '—' : (initialTasksMeta?.counts.all ?? initialTasks.length) + (initialDeadlinesMeta?.counts.all ?? initialDeadlines.length)})
              </option>
              {canReadFinance && <option value="finance">الحسابات</option>}
              <option value="summary">سجل النشاط</option>
            </select>
          </label>
        </div>

        <div className="hidden min-[740px]:block border-b border-[#D6DFD8]">
          <div className="flex items-center gap-1 min-[1031px]:gap-2 overflow-x-auto" aria-label="أقسام ملف القضية" role="tablist">
            {(
              [
                { id: 'overview', domId: 'matter-tab-overview', testId: 'tab-overview', label: 'نظرة عامة' },
                { id: 'parties', domId: 'matter-tab-parties', testId: 'tab-parties', label: `الأطراف (${parties.length})` },
                { id: 'proceedings', domId: 'matter-tab-proceedings', testId: 'tab-proceedings', label: `القيود القضائية (${proceedings.length})` },
                { id: 'hearings', domId: 'matter-tab-hearings', testId: 'tab-hearings', label: `الجلسات والقرارات (${hearingCount})` },
                {
                  id: 'authorizations',
                  domId: 'matter-tab-authorizations',
                  testId: 'tab-authorizations',
                  label: `المستندات والتوكيلات (${(matterDocuments?.length ?? 0) + authorizations.length})`,
                },
                {
                  id: 'tasksDeadlines',
                  domId: 'matter-tab-tasksDeadlines',
                  testId: 'tab-tasks-deadlines',
                  label: `المهام والمواعيد (${
                    tasksError || deadlinesError
                      ? '—'
                      : (initialTasksMeta?.counts.all ?? initialTasks.length) +
                        (initialDeadlinesMeta?.counts.all ?? initialDeadlines.length)
                  })`,
                },
                ...(canReadFinance
                  ? [{ id: 'finance' as const, domId: 'matter-tab-finance', testId: 'tab-finance', label: 'الحسابات' }]
                  : []),
                { id: 'summary', domId: 'matter-tab-summary', testId: 'tab-summary', label: 'سجل النشاط' },
              ] as const
            ).map((tab) => {
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabRefs.current[tab.id] = el;
                  }}
                  id={tab.domId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-controls={isSelected ? `matter-tabpanel-${tab.id}` : undefined}
                  tabIndex={isSelected ? 0 : -1}
                  data-testid={tab.testId}
                  onClick={() => switchMatterTab(tab.id)}
                  onKeyDown={(e) => handleMatterTabKeyDown(e, tab.id)}
                  className={`relative flex-none whitespace-nowrap py-2.5 px-2.5 text-[0.88rem] min-h-[44px] diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] focus-visible:ring-offset-1 ${
                    isSelected
                      ? 'text-[#15594B] font-bold'
                      : 'text-[#586E68] hover:text-[#15594B] font-medium'
                  }`}
                >
                  {tab.label}
                  {isSelected && (
                    <span
                      ref={tabUnderlineRef}
                      aria-hidden="true"
                      className="absolute bottom-0 inset-x-0 h-[3px] rounded-[2px] bg-[#15594B]"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {contextualReturnNotice && (
        <div
          ref={contextualReturnNoticeRef}
          role="status"
          data-testid="matter-contextual-return-status"
          tabIndex={-1}
          className="rounded-[12px] border border-[#15594B]/30 bg-[#EDF5F1] text-[#145C4A] px-4 py-2.5 text-sm font-semibold flex items-center justify-between gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21] focus-visible:ring-offset-2 focus:ring-2 focus:ring-[#B67A21] focus:ring-offset-2"
        >
          <span>{contextualReturnNotice.message}</span>
          <button
            type="button"
            onClick={() => setContextualReturnNotice(null)}
            aria-label="إغلاق الإشعار"
            className="min-h-[44px] min-w-[44px] px-3 rounded-[8px] hover:bg-[#D5EBDF] text-xs font-bold shrink-0"
          >
            إغلاق
          </button>
        </div>
      )}

      {/* Tab 0: Overview (Diwan 2.0 Default 2-column Layout) */}
      {activeTab === 'overview' && (() => {
        const allHearings = matterHearings;
        const upcomingHearing = allHearings.find((h) => h.status === 'SCHEDULED') ?? null;
        const lastDecisionHearing = allHearings.find((h) => Boolean(h.latestResultSummary)) ?? null;
        const openDeadlines = initialDeadlines.filter(
          (d) => d.status === 'DRAFT' || d.status === 'CONFIRMED'
        );
        const latestDocs = (matterDocuments ?? []).slice(0, 3);
        const latestActivity = (initialExtras?.activity ?? []).slice(0, 3);
        const financeLines = initialFinanceSummary
          ? [
              { label: 'الأتعاب المتفق عليها', value: formatEgpPiastres(initialFinanceSummary.feesChargedPiastres) },
              { label: 'المحصّل من الأتعاب', value: formatEgpPiastres(initialFinanceSummary.feesCollectedPiastres) },
              { label: 'الأتعاب المتبقية', value: formatEgpPiastres(initialFinanceSummary.feesDuePiastres) },
              { label: 'مصروفات القضايا المستردة', value: formatEgpPiastres(initialFinanceSummary.expensesDuePiastres) },
              { label: 'أمانات الموكلين المتاحة', value: formatEgpPiastres(initialFinanceSummary.advanceAvailablePiastres) },
            ]
          : [];

        return (
          <div
            id="matter-tabpanel-overview"
            role="tabpanel"
            aria-labelledby="matter-tab-overview"
            data-testid="matter-overview-panel"
            className="grid grid-cols-1 min-[740px]:grid-cols-[minmax(0,1.45fr)_minmax(290px,1fr)] min-[1031px]:grid-cols-[minmax(0,1.94fr)_minmax(315px,1fr)] gap-4 min-[1031px]:gap-5 items-start diwan-appear"
          >
            <div className="space-y-[18px] min-w-0">
              {/* Case Summary Panel */}
              <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-3">
                <div className="min-h-[54px] flex items-center justify-between border-b border-[#E9EDE7]">
                  <h2 className="text-[1.08rem] font-bold text-[#162E2A]">ملخص القضية</h2>
                </div>
                <div className="divide-y divide-[#E8EDE8] text-[0.92rem]">
                  <div className="flex items-center justify-between gap-3 py-3">
                    <span className="text-[#586E68] inline-flex items-center gap-1.5">
                      <IconBox className="w-4 h-4 text-[#15594B]" />
                      <span>مكان الحفظ الورقي</span>
                    </span>
                    <strong className="text-[#162E2A]">{matter.paperLocationName || 'غير محدد'}</strong>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-3">
                    <span className="text-[#586E68]">الموكل</span>
                    <strong className="text-[#162E2A] text-end">{clients.map((c) => c.partyName).join('، ') || 'غير مرتبط'}</strong>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-3">
                    <span className="text-[#586E68]">الخصم</span>
                    <strong className="text-[#162E2A] text-end">{opponents.map((o) => o.partyName).join('، ') || 'غير مسجّل'}</strong>
                  </div>
                  <div className="flex items-start justify-between gap-3 py-3">
                    <span className="text-[#586E68] shrink-0">آخر قرار مسجّل</span>
                    <strong className="text-[#162E2A] text-end [overflow-wrap:anywhere]">
                      {lastDecisionHearing?.latestResultSummary || 'لا يوجد قرار مسجّل بعد'}
                    </strong>
                  </div>
                  {upcomingHearing?.purpose && (
                    <div className="flex items-start justify-between gap-3 py-3">
                      <span className="text-[#586E68] shrink-0">المطلوب القادم</span>
                      <strong className="text-[#895613] text-end [overflow-wrap:anywhere]">
                        {upcomingHearing.purpose}
                      </strong>
                    </div>
                  )}
                </div>
              </section>

              {/* Next Upcoming Hearing */}
              <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-4">
                <div className="min-h-[54px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
                  <h2 className="text-[1.08rem] font-bold text-[#162E2A] flex items-center gap-2">
                    <IconGavel className="w-[18px] h-[18px] text-[#15594B]" />
                    <span>الجلسة القادمة</span>
                  </h2>
                  <button
                    type="button"
                    onClick={() => switchMatterTab('hearings')}
                    className="inline-flex items-center gap-1 text-[0.86rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
                  >
                    <span>كل الجلسات</span>
                    <IconChevronLeft className="w-4 h-4" />
                  </button>
                </div>

                {extrasError ? (
                  <p className="py-5 text-sm text-[#A83828]">{extrasError}</p>
                ) : !upcomingHearing ? (
                  <p className="py-5 text-sm text-[#586E68]">لا توجد جلسة مجدولة قادمة لهذا الملف حالياً.</p>
                ) : (
                  <div className="pt-3.5 space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-[0.84rem] font-bold px-2.5 py-1 rounded-[8px] ${upcomingHearing.hearingTime ? 'bg-[#E9F3ED] text-[#15594B]' : 'bg-[#FFF1DA] text-[#895613]'}`}>
                        {upcomingHearing.hearingTime ? renderArabicTimeLabel(upcomingHearing.timeLabel) : 'بدون ساعة'}
                      </span>
                      <span className="text-[0.9rem] font-semibold text-[#162E2A]">
                        {formatCairoDateArabic(upcomingHearing.hearingDate)}
                      </span>
                      <span className="text-xs px-2 py-0.5 rounded-[7px] bg-[#EFF2EF] text-[#586E68]">
                        {PROCEEDING_INSTANCE_LABELS[upcomingHearing.instance]}
                      </span>
                    </div>
                    <div className="text-[0.9rem] text-[#586E68]">
                      <strong className="text-[#162E2A]">{upcomingHearing.courtName}</strong>
                      {upcomingHearing.circuit ? ` • ${upcomingHearing.circuit}` : ''} —{' '}
                      <bdi dir="ltr" className="font-mono">{upcomingHearing.proceedingLabel}</bdi>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {upcomingHearing.hearingDate > cairoToday ? (
                        <span data-testid="matter-future-hearing-hint" className="self-center text-xs font-semibold text-[var(--diwan-pending)]">
                          تُسجّل النتيجة يوم الجلسة بتوقيت القاهرة
                        </span>
                      ) : (
                        <Link
                          href={`/hearings/${upcomingHearing.id}/result?returnTo=${encodeURIComponent(`/matters/${matter.id}`)}`}
                          className="inline-flex items-center gap-1.5 min-h-[44px] px-4 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-bold diwan-pressable"
                        >
                          <IconGavel className="w-4 h-4" />
                          <span>تسجيل النتيجة</span>
                        </Link>
                      )}
                      <button
                        type="button"
                        onClick={() => switchMatterTab('hearings')}
                        className="inline-flex items-center gap-1.5 min-h-[44px] px-4 rounded-[10px] border border-[#D7E0D9] bg-white hover:bg-[#F5F9F6] text-[#162E2A] text-sm font-semibold diwan-pressable"
                      >
                        <span>تفاصيل الجلسات</span>
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Latest Linked Documents */}
              <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-3">
                <div className="min-h-[54px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
                  <h2 className="text-[1.08rem] font-bold text-[#162E2A] flex items-center gap-2">
                    <IconDocument className="w-[18px] h-[18px] text-[#15594B]" />
                    <span>آخر المستندات</span>
                  </h2>
                  <button
                    type="button"
                    onClick={() => switchMatterTab('authorizations')}
                    className="inline-flex items-center gap-1 text-[0.86rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
                  >
                    <span>كل المستندات والتوكيلات</span>
                    <IconChevronLeft className="w-4 h-4" />
                  </button>
                </div>

                {!canReadDocuments ? (
                  <p className="py-5 text-sm text-[#586E68]">ليس لديك صلاحية استعراض المستندات.</p>
                ) : documentsError ? (
                  <p className="py-5 text-sm text-[#A83828]">{documentsError}</p>
                ) : latestDocs.length === 0 ? (
                  <p className="py-5 text-sm text-[#586E68]">لا توجد مستندات مرتبطة بهذا الملف بعد.</p>
                ) : (
                  <div className="divide-y divide-[#E8EDE8]">
                    {latestDocs.map((doc) => (
                      <Link
                        key={doc.id}
                        href={`/documents/${doc.id}`}
                        className="flex items-center justify-between gap-3 py-3 hover:bg-[#F5F9F6] -mx-2 px-2 rounded-[8px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[0.92rem] font-semibold text-[#162E2A] truncate">{doc.title}</div>
                          {shouldShowEverydayScanAlert(doc.scanStatus) && (
                            <div className="text-[0.8rem] text-[#586E68]">{doc.scanStatusLabel}</div>
                          )}
                        </div>
                        <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            </div>

            <div className="space-y-[18px] min-w-0">
              {/* Legal Deadlines Summary */}
              <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-3">
                <div className="min-h-[54px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
                  <h2 className="text-[1.08rem] font-bold text-[#162E2A] flex items-center gap-2">
                    <IconDeadline className="w-[18px] h-[18px] text-[#895613]" />
                    <span>المواعيد القانونية</span>
                  </h2>
                  <button
                    type="button"
                    onClick={() => switchMatterTab('tasksDeadlines')}
                    className="text-[0.84rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
                  >
                    + إضافة
                  </button>
                </div>

                {deadlinesError ? (
                  <p className="py-5 text-sm text-[#A83828]">{deadlinesError}</p>
                ) : openDeadlines.length === 0 ? (
                  <p className="py-5 text-sm text-[#586E68]">لا توجد مواعيد قانونية مفتوحة حالياً.</p>
                ) : (
                  <div className="divide-y divide-[#E8EDE8]">
                    {openDeadlines.slice(0, 4).map((d) => (
                      <div key={d.id} className="py-3 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[0.9rem] font-semibold text-[#162E2A] [overflow-wrap:anywhere]">{d.title}</span>
                          <span className={`text-[0.76rem] px-2 py-0.5 rounded-[7px] shrink-0 ${d.status === 'DRAFT' ? 'bg-[#FFF1DA] text-[#895613]' : d.isOverdue ? 'bg-[#FCECE8] text-[#A83828]' : 'bg-[#E9F3ED] text-[#15594B]'}`}>
                            {d.status === 'DRAFT' ? 'مسودة' : d.isOverdue ? 'متأخر' : 'مؤكد'}
                          </span>
                        </div>
                        {d.dueDate && (
                          <div className="text-[0.8rem] text-[#586E68]">{formatCairoDateArabic(d.dueDate)}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Matter Finance Summary (5 strictly separate buckets) */}
              {canReadFinance && (
                <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-3">
                  <div className="min-h-[54px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
                    <h2 className="text-[1.08rem] font-bold text-[#162E2A] flex items-center gap-2">
                      <IconWallet className="w-[18px] h-[18px] text-[#15594B]" />
                      <span>الحساب</span>
                    </h2>
                    <button
                      type="button"
                      onClick={() => switchMatterTab('finance')}
                      className="inline-flex items-center gap-1 text-[0.85rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
                    >
                      <span>التفاصيل</span>
                      <IconChevronLeft className="w-4 h-4" />
                    </button>
                  </div>
                  {financeError ? (
                    <p className="py-5 text-sm text-[#A83828]">{financeError}</p>
                  ) : financeLines.length === 0 ? (
                    <p className="py-5 text-sm text-[#586E68]">لا توجد بيانات مالية مسجّلة لهذا الملف بعد.</p>
                  ) : (
                    <div className="divide-y divide-[#E8EDE8]">
                      {financeLines.map((line) => (
                        <div key={line.label} className="flex items-center justify-between gap-2 py-2.5 text-[0.89rem]">
                          <span className="text-[#586E68]">{line.label}</span>
                          <strong className="font-bold text-[#162E2A] tabular-nums" dir="auto">
                            {privacyMode ? (
                              <span data-privacy-masked="true">
                                <span className="sr-only">المبلغ مخفي</span>
                                <span aria-hidden="true">{maskMoneyDisplay('')}</span>
                              </span>
                            ) : (
                              line.value
                            )}
                          </strong>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Activity Snapshot */}
              <section className="bg-white border border-[#DFE6DF] rounded-[16px] px-5 pt-1.5 pb-3">
                <div className="min-h-[54px] flex items-center justify-between gap-2 border-b border-[#E9EDE7]">
                  <h2 className="text-[1.08rem] font-bold text-[#162E2A]">سجل النشاط</h2>
                  <button
                    type="button"
                    onClick={() => switchMatterTab('summary')}
                    className="inline-flex items-center gap-1 text-[0.85rem] font-semibold text-[#15594B] hover:underline min-h-[44px] min-w-[44px]"
                  >
                    <span>الكل</span>
                    <IconChevronLeft className="w-4 h-4" />
                  </button>
                </div>
                {latestActivity.length === 0 ? (
                  <p className="py-5 text-sm text-[#586E68]">لا توجد نشاطات حديثة مسجّلة.</p>
                ) : (
                  <div className="divide-y divide-[#E8EDE8]">
                    {latestActivity.map((act) => (
                      <div key={act.id} className="py-2.5">
                        <div className="text-[0.88rem] font-medium text-[#162E2A]">{act.label}</div>
                        <div className="text-[0.78rem] text-[#586E68]">
                          {act.actorName ? `${act.actorName} • ` : ''}
                          {formatCairoInstantArabic(act.createdAtIso)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        );
      })()}

      {/* Tab: Hearings & Decisions */}
      {activeTab === 'hearings' && (
        <div
          id="matter-tabpanel-hearings"
          role="tabpanel"
          aria-labelledby="matter-tab-hearings"
          data-testid="matter-hearings-panel"
          className="space-y-4 diwan-appear"
        >
          <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-[1.08rem] font-bold text-[#162E2A]">الجلسات والقرارات</h2>
              <p className="text-[0.84rem] text-[#586E68]">
                معروضة وفق كل درجة تقاضٍ وقيد قضائي مستقل بدون دمج السجلات.
              </p>
            </div>
            {!isMatterArchived && (
              <button
                ref={scheduleHearingTriggerRef}
                type="button"
                data-testid="matter-schedule-hearing-button"
                onClick={(e) => openScheduleHearingFlow(e.currentTarget)}
                className="inline-flex items-center gap-1.5 min-h-[44px] px-4 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-xs font-bold diwan-pressable"
              >
                <IconCalendar className="w-4 h-4" />
                <span>جدولة جلسة</span>
              </button>
            )}
          </div>

          {hearingsRefreshError && (
            <div
              role="alert"
              data-testid="hearings-refresh-error"
              className="p-3.5 rounded-[12px] bg-amber-50 border border-amber-300 text-amber-950 text-xs flex flex-wrap items-center justify-between gap-2"
            >
              <span className="font-semibold [overflow-wrap:anywhere]">{hearingsRefreshError}</span>
              <button
                type="button"
                data-testid="retry-refresh-hearings-button"
                disabled={isRefreshingHearings}
                onClick={() => void refreshMatterHearings()}
                className="px-3 py-1.5 rounded-[9px] bg-white border border-amber-400 text-amber-950 font-bold min-h-[44px] shrink-0 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                {isRefreshingHearings ? 'جارٍ التحديث...' : 'تحديث القائمة'}
              </button>
            </div>
          )}

          {shortcutAlertMessage && (
            <div
              role="alert"
              data-testid="matter-hearing-shortcut-alert"
              className="p-4 rounded-[12px] bg-[#FFF1DA] border border-[#EFCE89] text-[#895613] text-sm font-medium flex flex-wrap items-center justify-between gap-2"
            >
              <span>{shortcutAlertMessage}</span>
              <div className="flex flex-wrap items-center gap-2">
                {activeProceedings.length === 0 && !isMatterArchived && (
                  <button
                    type="button"
                    onClick={() => switchMatterTab('proceedings')}
                    className="px-3 py-1.5 rounded-[8px] bg-[#15594B] text-white text-xs font-bold min-h-[44px]"
                  >
                    عرض القيود القضائية
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShortcutAlertMessage(null)}
                  className="px-3 py-1.5 rounded-[8px] bg-white border border-[#EFCE89] text-[#895613] text-xs font-bold min-h-[44px]"
                >
                  إغلاق
                </button>
              </div>
            </div>
          )}

          {extrasError ? (
            <div role="alert" className="p-4 rounded-[12px] bg-[#FCECE8] text-[#A83828] text-sm font-medium">
              {extrasError}
            </div>
          ) : matterHearings.length === 0 ? (
            <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-8 text-center text-sm text-[#586E68]">
              لا توجد جلسات مسجّلة لهذا الملف حتى الآن.
            </div>
          ) : (
            <div className="space-y-3">
              {hearingCount > matterHearings.length && (
                <p className="text-sm text-[#435E56]">
                  معروض أحدث {matterHearings.length.toLocaleString('ar-EG')} من {hearingCount.toLocaleString('ar-EG')} جلسة. الجلسات الأقدم لا تظهر في هذه القائمة.
                </p>
              )}
              {matterHearings.map((h) => (
                <article
                  key={h.id}
                  data-testid={`matter-hearing-card-${h.id}`}
                  className="bg-white border border-[#DFE6DF] rounded-[16px] p-4 sm:p-5 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-xs font-bold px-2.5 py-1 rounded-[8px] ${h.hearingTime ? 'bg-[#E9F3ED] text-[#15594B]' : 'bg-[#FFF1DA] text-[#895613]'}`}>
                        {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'بدون ساعة'}
                      </span>
                      <span className="text-sm font-bold text-[#162E2A]">
                        {formatCairoDateArabic(h.hearingDate)}
                      </span>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-[7px] ${HEARING_STATUS_CLASSES[h.status]}`}>
                        {HEARING_STATUS_LABELS[h.status]}
                      </span>
                      <span className="text-xs px-2 py-0.5 rounded-[7px] bg-[#EFF2EF] text-[#586E68]">
                        {PROCEEDING_INSTANCE_LABELS[h.instance]}
                      </span>
                    </div>
                    <bdi dir="ltr" className="text-xs font-mono font-semibold text-[#15594B]">
                      {h.proceedingLabel}
                    </bdi>
                  </div>

                  <div className="text-[0.88rem] text-[#586E68]">
                    {h.courtName}{h.circuit ? ` • ${h.circuit}` : ''}
                    {h.purpose ? ` • المطلوب: ${h.purpose}` : ''}
                  </div>

                  {h.latestResultSummary && (
                    <div className="text-[0.88rem] bg-[#F5F6F2] border border-[#DFE6DF] rounded-[10px] px-3 py-2 text-[#162E2A]">
                      <strong className="text-[#586E68]">القرار:</strong> {h.latestResultSummary}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {canWriteClientData && !isMatterArchived && h.status === "SCHEDULED" && <RecoveryControl kind="Hearing" id={h.id} title={h.courtName+" · "+h.hearingDate} version={h.version} manageHref={"/matters/"+matter.id+"/proceedings/"+h.proceedingId+"#hearing-actions-"+h.id} />}
                    {h.status === 'SCHEDULED' && h.hearingDate > cairoToday ? (
                      <span data-testid={`matter-future-hearing-${h.id}`} className="self-center text-xs font-semibold text-[var(--diwan-pending)]">
                        تُسجّل النتيجة يوم الجلسة بتوقيت القاهرة
                      </span>
                    ) : (
                      <Link
                        href={`/hearings/${h.id}/result?returnTo=${encodeURIComponent(`/matters/${matter.id}?tab=hearings`)}`}
                        className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] bg-[#E9F3ED] hover:bg-[#D5EBDF] text-[#145C4A] text-xs font-bold diwan-pressable"
                      >
                        <IconGavel className="w-3.5 h-3.5" />
                        <span>تسجيل / تحديث النتيجة</span>
                      </Link>
                    )}
                    <Link
                      href={`/hearings/${h.id}?from=history`}
                      className="inline-flex items-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-[9px] border border-[#DFE6DF] bg-white hover:bg-[#F5F9F6] text-[#162E2A] text-xs font-semibold diwan-pressable"
                    >
                      <IconFolder className="w-3.5 h-3.5 text-[#15594B]" />
                      <span>تفاصيل الجلسة</span>
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 1: Parties Section */}
      {activeTab === 'parties' && (
        <div id="matter-tabpanel-parties" role="tabpanel" aria-labelledby="matter-tab-parties" className="space-y-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-[#182E2A]">
              أطراف الملف (الموكلون والخصوم)
            </h2>
            {!isMatterArchived && canWriteClientData && (
              <button
                type="button"
                data-testid="open-add-party-modal"
                onClick={handleOpenPartyModal}
                disabled={isAssocSubmitting || !!pendingAssocOp}
                className={`px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] min-h-[44px] flex items-center gap-1.5 transition-colors ${
                  isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                }`}
              >
                <span>+</span>
                <span>ربط طرف جديد بالملف</span>
              </button>
            )}
          </div>

          {/* Add Party Modal / Panel */}
          {showAddPartyModal && (
            <div
              data-testid="add-party-panel"
              className="bg-white rounded-[9px] border-2 border-[#15594B] p-5 shadow-md space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8F2ED]">
                <h3 className="text-sm font-bold text-[#182E2A]">
                  ربط طرف من دليل الأطراف بهذا الملف
                </h3>
                <button
                  type="button"
                  onClick={closePartyModal}
                  aria-label="إغلاق لوحة ربط الطرف"
                  className="text-xs text-[#586B65] hover:text-[#182E2A] px-2 py-1 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  <span aria-hidden="true">✕</span> إغلاق
                </button>
              </div>

              {partyActionError && (
                <div
                  role="alert"
                  data-testid="party-action-error"
                  className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs flex items-center justify-between"
                >
                  <span>{partyActionError}</span>
                  <button
                    type="button"
                    onClick={() => setPartyActionError(null)}
                    aria-label="إغلاق رسالة خطأ الأطراف"
                    className="text-red-700 hover:text-red-900 font-bold px-2 py-0.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded"
                  >
                    <span aria-hidden="true">✕</span>
                  </button>
                </div>
              )}

              <form onSubmit={handleLinkParty} noValidate className="space-y-4 text-xs">
                {/* Search / Select Party */}
                <div className="space-y-1">
                  <label htmlFor="link-party-search-input" className="block font-bold text-[#182E2A]">
                    اختر الطرف من دليل الأطراف <span className="text-red-600">*</span>
                  </label>
                  <input
                    id="link-party-search-input"
                    type="text"
                    value={partySearchQuery}
                    disabled={isSubmittingParty || Boolean(pendingAssocOp)}
                    onChange={(e) => handleSearchParties(e.target.value)}
                    placeholder="اكتب اسم الطرف للبحث..."
                    data-testid="party-search-input"
                    className="w-full px-3 py-2 text-sm border border-[#E1E5DF] rounded-[9px] min-h-[44px] disabled:bg-[#F7F8F5] disabled:opacity-70"
                  />

                  {isSearchingParty && (
                    <p role="status" aria-live="polite" className="text-xs text-[#586B65] italic pt-1">
                      جارٍ البحث في دليل الأطراف...
                    </p>
                  )}
                  {partySearchError && (
                    <div
                      role="alert"
                      data-testid="party-search-error"
                      className="mt-1 p-3 bg-red-50 border border-red-200 rounded-[9px] text-xs text-[#A4262C] flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="font-semibold [overflow-wrap:anywhere]">{partySearchError}</span>
                      <button
                        type="button"
                        data-testid="retry-party-search-button"
                        onClick={() => void runPartySearchNow(partySearchQuery)}
                        className="px-3 py-1.5 bg-white border border-red-300 text-[#A4262C] font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
                      >
                        إعادة البحث
                      </button>
                    </div>
                  )}
                  {!isSearchingParty && !partySearchError && searchedParties.length === 0 && !selectedPartyId && (
                    <div
                      role="status"
                      aria-live="polite"
                      data-testid="party-search-empty-state"
                      className="mt-1 p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] text-xs text-[#586B65] flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="[overflow-wrap:anywhere]">
                        {partySearchQuery.trim()
                          ? 'لم يتم العثور على أطراف مطابقة.'
                          : 'ابحث باسم الطرف أو أضف طرفاً جديداً مباشرة إلى دليل الأطراف.'}
                      </span>
                      {!isSubmittingParty && !pendingAssocOp && (
                        <button
                          type="button"
                          data-testid="open-inline-create-matter-party-button"
                          onClick={(e) => openInlineMatterPartyDialog(e.currentTarget)}
                          className="px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
                        >
                          {selectedPartyRole === 'CLIENT'
                            ? 'إضافة موكل جديد'
                            : selectedPartyRole === 'OPPONENT'
                              ? 'إضافة خصم جديد'
                              : 'إضافة طرف جديد'}
                        </button>
                      )}
                    </div>
                  )}

                  {inlineCreatedPartyId && selectedPartyId === inlineCreatedPartyId && (
                    <p
                      role="status"
                      data-testid="inline-created-matter-party-note"
                      className="text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-[9px] p-2 mt-1"
                    >
                      تم حفظ الطرف في دليل الأطراف واختياره. إذا ألغيت الربط يظل محفوظاً في دليل الأطراف.
                    </p>
                  )}

                  {searchedParties.length > 0 && (
                    <div className="space-y-2 mt-1">
                      <div className="max-h-36 overflow-y-auto border border-[#E1E5DF] rounded-[9px] divide-y divide-[#E8F2ED] bg-white">
                        {searchedParties.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            data-testid={`select-party-${p.id}`}
                            onClick={() => {
                              // Selection invalidates any in-flight query response.
                              if (partySearchTimerRef.current) clearTimeout(partySearchTimerRef.current);
                              partySearchGenRef.current++;
                              setSelectedPartyId(p.id);
                              setInlineCreatedPartyId(null);
                              setPartySearchQuery(p.name);
                              setSearchedParties([]);
                            }}
                            className={`w-full text-right p-2 hover:bg-[#F7F8F5] text-xs font-medium min-h-[44px] flex flex-wrap items-center justify-between gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#15594B] ${
                              selectedPartyId === p.id ? 'bg-[#E8F2ED] font-bold text-[#15594B]' : ''
                            }`}
                          >
                            <span className="min-w-0 [overflow-wrap:anywhere]">{p.name}</span>
                            {p.primaryPhone && (
                              <bdi dir="ltr" className="font-mono text-[#586B65] shrink-0">
                                {p.primaryPhone}
                              </bdi>
                            )}
                          </button>
                        ))}
                      </div>
                      {!isSubmittingParty && !pendingAssocOp && !selectedPartyId && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-[#586B65]">لم تجد الطرف المطلوب؟</span>
                          <button
                            type="button"
                            data-testid="open-inline-create-matter-party-button"
                            onClick={(e) => openInlineMatterPartyDialog(e.currentTarget)}
                            className="px-3.5 py-2 bg-white hover:bg-[#E8F2ED] border border-[#15594B] text-[#15594B] font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                          >
                            {selectedPartyRole === 'CLIENT'
                              ? 'إضافة موكل جديد'
                              : selectedPartyRole === 'OPPONENT'
                                ? 'إضافة خصم جديد'
                                : 'إضافة طرف جديد'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {/* Role */}
                  <div className="space-y-1 min-w-0">
                    <label htmlFor="link-party-role-select" className="block font-bold text-[#182E2A]">
                      صفة الطرف في هذا الملف <span className="text-red-600">*</span>
                    </label>
                    <select
                      id="link-party-role-select"
                      value={selectedPartyRole}
                      disabled={isSubmittingParty || Boolean(pendingAssocOp)}
                      onChange={(e) => {
                        const nextRole = e.target.value as MatterPartyRole;
                        setSelectedPartyRole(nextRole);
                        if (nextRole !== 'CLIENT') {
                          setIsPrimaryContact(false);
                        }
                      }}
                      data-testid="party-role-select"
                      className="w-full px-3 py-2 text-sm border border-[#E1E5DF] rounded-[9px] min-h-[44px] disabled:bg-[#F7F8F5] disabled:opacity-70"
                    >
                      <option value="CLIENT">{MATTER_PARTY_ROLE_LABELS.CLIENT}</option>
                      <option value="OPPONENT">{MATTER_PARTY_ROLE_LABELS.OPPONENT}</option>
                      <option value="OTHER">{MATTER_PARTY_ROLE_LABELS.OTHER}</option>
                    </select>
                  </div>

                  {/* Primary Contact Toggle */}
                  {selectedPartyRole === 'CLIENT' && (
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <label className="inline-flex items-center gap-2 cursor-pointer min-h-[44px]">
                        <input
                          type="checkbox"
                          checked={isPrimaryContact}
                          disabled={isSubmittingParty || Boolean(pendingAssocOp)}
                          onChange={(e) => setIsPrimaryContact(e.target.checked)}
                          data-testid="primary-contact-checkbox"
                          className="w-4 h-4 shrink-0 text-[#15594B] rounded border-[#E1E5DF] disabled:opacity-50"
                        />
                        <span className="font-bold text-[#182E2A]">
                          تعيين كجهة اتصال أساسية لهذا الملف <span aria-hidden="true">⭐</span>
                        </span>
                      </label>
                    </div>
                  )}
                </div>

                {/* Notes */}
                <div className="space-y-1">
                  <label htmlFor="link-party-notes-input" className="block font-bold text-[#182E2A]">
                    ملاحظات الطرف بالملف (اختياري)
                  </label>
                  <input
                    id="link-party-notes-input"
                    type="text"
                    value={partyNotes}
                    disabled={isSubmittingParty || Boolean(pendingAssocOp)}
                    onChange={(e) => setPartyNotes(e.target.value)}
                    placeholder="مثال: يتابع الملف بالنيابة عن باقي الورثة"
                    className="w-full px-3 py-2 text-sm border border-[#E1E5DF] rounded-[9px] min-h-[44px] disabled:bg-[#F7F8F5] disabled:opacity-70"
                  />
                </div>

                {!selectedPartyId && (
                  <p id="link-party-submit-hint" className="text-xs text-[#586B65]">
                    اختر طرفاً من نتائج البحث أو أضف طرفاً جديداً لتفعيل زر الربط.
                  </p>
                )}

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closePartyModal}
                    className="px-4 py-2 bg-[#F7F8F5] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px]"
                  >
                    إلغاء
                  </button>
                  <button
                    ref={partyLinkSubmitRef}
                    type="submit"
                    disabled={isSubmittingParty || !selectedPartyId}
                    aria-describedby={!selectedPartyId ? 'link-party-submit-hint' : undefined}
                    data-testid="submit-link-party"
                    className="px-5 py-2 bg-[#15594B] text-white font-bold rounded-[9px] disabled:opacity-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
                  >
                    {isSubmittingParty ? 'جارٍ الربط...' : 'ربط الطرف'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Clients Section */}
          <div className="space-y-3">
            <h3 className="text-sm font-bold text-emerald-900 bg-emerald-50/70 p-2.5 rounded-[9px] border border-emerald-200 flex items-center justify-between">
              <span>الموكلون وأصحاب الشأن ({clients.length})</span>
              <span className="text-[11px] text-emerald-700 font-normal">
                {matter.status === 'ACTIVE' ? 'الملف نشط ويتطلب موكلاً واحداً على الأقل دائماً' : MATTER_STATUS_LABELS[matter.status]}
              </span>
            </h3>

            {clients.length === 0 ? (
              <p className="text-xs text-[#586B65] italic p-4 bg-white rounded border border-[#E1E5DF]">
                لا يوجد موكلون مرتبطون بهذا الملف. (مسموح به كمسودة فقط).
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {clients.map((c) => (
                  <div
                    key={c.id}
                    data-testid={`client-card-${c.id}`}
                    className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-2 relative"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/parties/${c.partyId}`}
                          className="font-bold text-sm text-[#15594B] hover:underline"
                        >
                          {c.partyName}
                        </Link>
                        {c.isPrimaryContact && (
                          <span
                            data-testid={`primary-badge-${c.id}`}
                            className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-800 bg-amber-50 px-2 py-0.5 rounded border border-amber-200"
                          >
                            <span aria-hidden="true">⭐</span>
                            <span>جهة الاتصال الأساسية</span>
                          </span>
                        )}
                      </div>

                      {!isMatterArchived && canWriteClientData && (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            data-testid={`toggle-primary-${c.id}`}
                            onClick={() => handleTogglePrimary(c)}
                            disabled={isAssocSubmitting || !!pendingAssocOp}
                            title={c.isPrimaryContact ? `إلغاء تعيين ${c.partyName} كجهة اتصال أساسية` : `تعيين ${c.partyName} كجهة اتصال أساسية`}
                            aria-label={c.isPrimaryContact ? `إلغاء تعيين ${c.partyName} كجهة اتصال أساسية` : `تعيين ${c.partyName} كجهة اتصال أساسية`}
                            className={`text-xs text-[#586B65] hover:text-amber-700 p-1 rounded min-h-[44px] min-w-[44px] inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] ${
                              isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                            }`}
                          >
                            <span aria-hidden="true">{c.isPrimaryContact ? '⭐' : '☆'}</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`unlink-party-${c.id}`}
                            onClick={() => handleUnlinkParty(c)}
                            disabled={isAssocSubmitting || !!pendingAssocOp}
                            className={`text-xs text-red-600 hover:text-red-800 p-1 rounded min-h-[44px] min-w-[44px] inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] ${
                              isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                            }`}
                            title={`إزالة ${c.partyName} من الملف`}
                            aria-label={`إزالة ${c.partyName} من الملف`}
                          >
                            <span aria-hidden="true">✕</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {c.notes && (
                      <p className="text-xs text-[#586B65] leading-relaxed pt-1 border-t border-[#E8F2ED]">
                        {c.notes}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Opponents Section */}
          <div className="space-y-3 pt-2">
            <h3 className="text-sm font-bold text-rose-900 bg-rose-50/70 p-2.5 rounded-[9px] border border-rose-200">
              الخصوم في النزاع ({opponents.length})
            </h3>

            {opponents.length === 0 ? (
              <p className="text-xs text-[#586B65] italic p-4 bg-white rounded border border-[#E1E5DF]">
                لم يتم تسجيل خصوم في هذا الملف حتى الآن.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {opponents.map((op) => (
                  <div
                    key={op.id}
                    data-testid={`opponent-card-${op.id}`}
                    className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={`/parties/${op.partyId}`}
                        className="font-bold text-sm text-[#182E2A] hover:text-[#15594B] hover:underline"
                      >
                        {op.partyName}
                      </Link>
                      {!isMatterArchived && canWriteClientData && (
                        <button
                          type="button"
                          data-testid={`unlink-opponent-${op.id}`}
                          onClick={() => handleUnlinkParty(op)}
                          disabled={isAssocSubmitting || !!pendingAssocOp}
                          className={`text-xs text-red-600 hover:text-red-800 p-1 rounded min-h-[44px] min-w-[44px] inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] ${
                            isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                          }`}
                          title={`إزالة الخصم ${op.partyName}`}
                          aria-label={`إزالة الخصم ${op.partyName} من الملف`}
                        >
                          <span aria-hidden="true">✕</span>
                        </button>
                      )}
                    </div>
                    {op.notes && (
                      <p className="text-xs text-[#586B65] leading-relaxed pt-1 border-t border-[#E8F2ED]">
                        {op.notes}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Other Parties */}
          {otherParties.length > 0 && (
            <div className="space-y-3 pt-2">
              <h3 className="text-sm font-bold text-slate-800 bg-slate-50 p-2.5 rounded-[9px] border border-slate-200">
                أطراف أخرى ({otherParties.length})
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {otherParties.map((oth) => (
                  <div
                    key={oth.id}
                    className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-1"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={`/parties/${oth.partyId}`}
                        className="font-bold text-sm text-[#182E2A] hover:text-[#15594B] hover:underline"
                      >
                        {oth.partyName}
                      </Link>
                      {!isMatterArchived && canWriteClientData && (
                        <button
                          type="button"
                          onClick={() => handleUnlinkParty(oth)}
                          disabled={isAssocSubmitting || !!pendingAssocOp}
                          title={`إزالة ${oth.partyName}`}
                          aria-label={`إزالة الطرف ${oth.partyName} من الملف`}
                          className={`text-xs text-red-600 hover:text-red-800 p-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] ${
                            isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                          }`}
                        >
                          <span aria-hidden="true">✕</span>
                        </button>
                      )}
                    </div>
                    {oth.notes && (
                      <p className="text-xs text-[#586B65] [overflow-wrap:anywhere]">{oth.notes}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Court Proceedings */}
      {activeTab === 'proceedings' && (
        <div id="matter-tabpanel-proceedings" role="tabpanel" aria-labelledby="matter-tab-proceedings" className="space-y-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-[#182E2A]">
              القيود والدعاوى القضائية المسجلة
            </h2>
            {!isMatterArchived && canWriteClientData && (
              <Link
                href={`/matters/${matter.id}/proceedings/new`}
                data-testid="add-proceeding-tab-button"
                className="px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] min-h-[44px] flex items-center gap-1.5 transition-colors"
              >
                <span>+ تسجيل قيد قضائي جديد</span>
              </Link>
            )}
          </div>

          {proceedings.length === 0 ? (
            <div
              data-testid="empty-proceedings-container"
              className="bg-white rounded-[9px] border border-[#E1E5DF] p-8 text-center space-y-3 shadow-xs"
            >
              <h3 className="text-base font-bold text-[#182E2A]">لا توجد قيود قضائية مسجلة</h3>
              <p className="text-xs text-[#586B65] max-w-md mx-auto leading-relaxed">
                لم يتم قيد أي دعوى أو استئناف في المحاكم لهذا الملف حتى الآن. يمكنك تسجيل أول قيد قضائي بالمحكمة لتنظيم الجلسات.
              </p>
              {!isMatterArchived && canWriteClientData && (
                <div className="pt-2">
                  <Link
                    href={`/matters/${matter.id}/proceedings/new`}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-[#15594B] text-white text-xs font-bold rounded-[9px] min-h-[44px]"
                  >
                    <span>تسجيل أول قيد قضائي</span>
                  </Link>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {proceedings.map((proc) => {
                const isIncompleteDocket = !hasCompleteProceedingRegistration(proc);
                const isProcArchived = Boolean(proc.archivedAt);

                return (
                  <div
                    key={proc.id}
                    data-testid={`proceeding-card-${proc.id}`}
                    className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 shadow-xs space-y-4 hover:border-[#15594B]/50 transition-colors"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-base text-[#182E2A]">
                            {proc.courtName}
                          </span>
                          <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#E8F2ED] text-[#15594B]">
                            {PROCEEDING_INSTANCE_LABELS[proc.instance]}
                          </span>
                          {isProcArchived ? (
                            <span
                              data-testid="proceeding-archived-badge"
                              className="text-xs font-bold px-2 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-300 inline-flex items-center gap-1"
                            >
                              <span>مؤرشف</span>
                            </span>
                          ) : isIncompleteDocket ? (
                            <span
                              data-testid="proceeding-draft-badge"
                              className="text-xs font-bold px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-300 inline-flex items-center gap-1"
                            >
                              <span>الرقم غير مستكمل (مسودة قيد)</span>
                            </span>
                          ) : (
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                              {PROCEEDING_STATUS_LABELS[proc.status]}
                            </span>
                          )}
                        </div>

                        {/* Docket identification */}
                        <div className="text-xs text-[#586B65] flex flex-wrap items-center gap-2 pt-1">
                          {proc.numberText && proc.yearLabel ? (
                            <div className="flex items-center gap-1">
                              <span className="font-semibold text-[#182E2A]">رقم الدعوى:</span>
                              <span className="font-mono text-sm font-bold text-[#15594B] bg-slate-50 px-2 py-0.5 rounded border border-slate-200 inline-flex items-center gap-1">
                                <bdi dir="ltr">{proc.numberText}</bdi> لسنة <bdi dir="ltr">{proc.yearLabel}</bdi>
                              </span>
                              {proc.registerType && <span>({proc.registerType})</span>}
                            </div>
                          ) : (
                            <span className="text-amber-800 font-semibold italic">
                              لم يقيد برقم رسمي بعد بالمحكمة
                            </span>
                          )}

                          {proc.circuit && (
                            <span className="text-slate-700 bg-slate-100 px-2 py-0.5 rounded text-[11px]">
                              {proc.circuit}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {canWriteClientData && !isMatterArchived && !proc.archivedAt && proc.status==="DRAFT" && <RecoveryControl kind="Proceeding" id={proc.id} title={proc.courtName} version={proc.version} />}
                        <Link
                          href={`/matters/${matter.id}/proceedings/${proc.id}`}
                          data-testid={`view-proceeding-${proc.id}`}
                          className="px-3 py-1.5 bg-white hover:bg-[#F7F8F5] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#15594B]/30 transition-colors min-h-[44px] flex items-center"
                        >
                          عرض تفاصيل القيد
                        </Link>
                        {!isMatterArchived && !isProcArchived && canWriteClientData && (
                          <Link
                            href={`/matters/${matter.id}/proceedings/${proc.id}/edit`}
                            data-testid={`edit-proceeding-${proc.id}`}
                            className="px-3 py-1.5 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#15594B] text-xs font-bold rounded-[9px] border border-[#E1E5DF] transition-colors min-h-[44px] flex items-center"
                          >
                            تعديل القيد
                          </Link>
                        )}
                        {!isMatterArchived && canWriteClientData && (
                          !isProcArchived ? (
                            <button
                              type="button"
                              data-testid={`archive-proceeding-${proc.id}`}
                              disabled={Boolean(
                                pendingLifecycleOp &&
                                  !(
                                    pendingLifecycleOp.kind === 'archiveProceeding' &&
                                    pendingLifecycleOp.proceedingId === proc.id
                                  )
                              )}
                              onClick={() => {
                                openProceedingLifecycleModal(proc, 'archive');
                              }}
                              className="px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-medium rounded-[9px] border border-amber-300 transition-colors min-h-[44px] flex items-center disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              أرشفة القيد
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-testid={`reopen-proceeding-${proc.id}`}
                              disabled={Boolean(
                                pendingLifecycleOp &&
                                  !(
                                    pendingLifecycleOp.kind === 'reopenProceeding' &&
                                    pendingLifecycleOp.proceedingId === proc.id
                                  )
                              )}
                              onClick={() => {
                                openProceedingLifecycleModal(proc, 'reopen');
                              }}
                              className="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-xs font-medium rounded-[9px] border border-emerald-300 transition-colors min-h-[44px] flex items-center disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              إعادة فتح القيد
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {/* Parent Proceeding linkage (Appeal -> First instance) */}
                    {proc.parentProceedingSummary && (
                      <div
                        data-testid="parent-proceeding-link"
                        className="p-2.5 bg-blue-50/60 border border-blue-200 rounded-[9px] text-xs text-blue-900 flex items-center gap-2"
                      >
                        <span className="font-semibold">مرتبط بالدعوى السابقة:</span>
                        <span>{proc.parentProceedingSummary}</span>
                      </div>
                    )}

                    {/* Parties Legal Capacities in this proceeding */}
                    <div className="space-y-2 pt-1">
                      <span className="text-xs font-bold text-[#586B65] block">
                        الصفات القانونية لأطراف النزاع في هذا القيد:
                      </span>
                      {proc.parties && proc.parties.length > 0 ? (
                        <div className="flex flex-wrap gap-2">
                          {proc.parties.map((pp) => (
                            <span
                              key={pp.id}
                              data-testid={`proceeding-party-capacity-${pp.id}`}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#F7F8F5] text-xs border border-[#E1E5DF]"
                            >
                              <span className="font-bold text-[#182E2A]">{pp.partyName}:</span>
                              <span className="font-semibold text-[#15594B]">
                                {pp.capacityText || (pp.legalCapacity ? PROCEEDING_LEGAL_CAPACITY_LABELS[pp.legalCapacity] : '')}
                              </span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-[#586B65] italic">
                          لم يتم تحديد صفات قانونية مخصصة لهذا القيد بعد (يمكن إضافتها عند تعديل القيد).
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Authorizations / POAs */}
      {activeTab === 'authorizations' && (
        <div id="matter-tabpanel-authorizations" role="tabpanel" aria-labelledby="matter-tab-authorizations" className="space-y-6">
          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <h2 className="text-base font-bold text-[#182E2A]">
                سندات الوكالة والتوكيلات المرتبطة بالملف
              </h2>
              <p className="text-xs text-[#586B65]">
                يجب أن يكون صاحب التوكيل موكلاً حالياً في هذا الملف لإثبات الصفة القانونية للتقاضي.
              </p>
            </div>

            {!isMatterArchived && canWriteClientData && (
              <button
                type="button"
                data-testid="open-add-poa-modal"
                onClick={handleOpenPoaModal}
                disabled={isAssocSubmitting || !!pendingAssocOp}
                className={`px-3.5 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] min-h-[44px] flex items-center gap-1.5 transition-colors ${
                  isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                }`}
              >
                <span>+</span>
                <span>ربط توكيل بالملف</span>
              </button>
            )}
          </div>

          {/* Add POA Modal */}
          {showAddPoaModal && (
            <div
              data-testid="add-poa-panel"
              className="bg-white rounded-[9px] border-2 border-[#15594B] p-5 shadow-md space-y-4"
            >
              <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
                <h3 className="text-sm font-bold text-[#182E2A]">
                  ربط سند وكالة من توكيلات الموكلين المسجلين
                </h3>
                <button
                  type="button"
                  onClick={closePoaModal}
                  className="text-xs text-[#586B65] hover:text-[#182E2A] px-2 py-1 min-h-[44px] flex items-center"
                >
                  <span aria-hidden="true">✕</span> إغلاق
                </button>
              </div>

              {poaActionError && availablePoas.length > 0 && (
                <p
                  role="alert"
                  data-testid="poa-load-error"
                  className="text-xs text-[#A4262C] font-bold bg-red-50 p-2 rounded"
                >
                  {poaActionError}
                </p>
              )}

              <form onSubmit={handleLinkPoa} noValidate className="space-y-4 text-xs">
                {isLoadingPoas ? (
                  <p className="text-[#586B65]">جارٍ تحميل التوكيلات المتاحة للموكلين...</p>
                ) : availablePoas.length === 0 ? (
                  poaActionError ? (
                    <div
                      role="alert"
                      data-testid="poa-load-failure"
                      className="p-3 bg-red-50 rounded border border-red-200 text-red-900 space-y-2"
                    >
                      <p data-testid="poa-load-error" className="font-bold">{poaActionError}</p>
                      <p>تعذر قراءة قائمة التوكيلات بالكامل؛ أعد المحاولة للتحقق.</p>
                      <button
                        type="button"
                        onClick={handleOpenPoaModal}
                        data-testid="retry-load-poas"
                        className="px-3 py-1.5 bg-white border border-red-300 text-red-900 font-semibold rounded-[9px] min-h-[44px]"
                      >
                        إعادة محاولة تحميل التوكيلات
                      </button>
                    </div>
                  ) : (
                    <div className="p-3 bg-amber-50 rounded border border-amber-200 text-amber-900 space-y-1">
                      <p className="font-bold">لا توجد توكيلات متاحة لربطها حالياً.</p>
                      <p>
                        تأكد من إضافة موكل للملف أولاً، ثم تسجيل سند وكالة في صفحة ملف الموكل بدليل الأطراف.
                      </p>
                    </div>
                  )
                ) : (
                  <div className="space-y-1">
                    <label htmlFor="poa-select-input" className="block font-bold text-[#182E2A]">
                      اختر التوكيل <span className="text-red-600">*</span>
                    </label>
                    <select
                      id="poa-select-input"
                      value={selectedPoaId}
                      disabled={isSubmittingPoa || Boolean(pendingAssocOp)}
                      onChange={(e) => setSelectedPoaId(e.target.value)}
                      data-testid="poa-select"
                      className="w-full px-3 py-2 text-sm border border-[#E1E5DF] rounded-[9px] min-h-[44px] disabled:bg-[#F7F8F5] disabled:opacity-70"
                    >
                      <option value="">— اختر التوكيل —</option>
                      {availablePoas.map((poa) => (
                        <option key={poa.id} value={poa.id}>
                          {poa.partyName} — رقم {poa.poaNumberText} لسنة {poa.poaYearLabel} ({poa.notarizationOffice})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={closePoaModal}
                    className="px-4 py-2 bg-[#F7F8F5] text-[#182E2A] font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingPoa || !selectedPoaId}
                    data-testid="submit-link-poa"
                    className="px-5 py-2 bg-[#15594B] text-white font-bold rounded-[9px] disabled:opacity-50 min-h-[44px]"
                  >
                    {isSubmittingPoa ? 'جارٍ الربط...' : 'ربط التوكيل'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {authorizations.length === 0 ? (
            <div
              data-testid="empty-authorizations-container"
              className="bg-white rounded-[9px] border border-[#E1E5DF] p-8 text-center space-y-3 shadow-xs"
            >
              <h3 className="text-base font-bold text-[#182E2A]">لا توجد توكيلات مرتبطة بهذا الملف</h3>
              <p className="text-xs text-[#586B65] max-w-md mx-auto leading-relaxed">
                لم يتم إسناد أي توكيل رسمي لهذا الملف بعد. يمكنك ربط توكيل موثق صادر من أحد الموكلين بالملف.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {authorizations.map((auth) => (
                <div
                  key={auth.id}
                  data-testid={`authorization-card-${auth.id}`}
                  className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 shadow-xs space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1">
                      <span className="font-bold text-sm text-[#182E2A] block">
                        الموكل: {auth.partyName}
                      </span>
                      <div className="flex items-center gap-1 text-xs text-[#586B65]">
                        <span>رقم التوكيل:</span>
                        <span className="font-mono font-bold text-[#15594B]">
                          <bdi dir="ltr">{auth.poaNumberText}</bdi> لسنة <bdi dir="ltr">{auth.poaYearLabel}</bdi>
                        </span>
                      </div>
                    </div>

                    {!isMatterArchived && canWriteClientData && (
                      <button
                        type="button"
                        data-testid={`unlink-poa-${auth.id}`}
                        onClick={() => handleUnlinkPoa(auth)}
                        disabled={isAssocSubmitting || !!pendingAssocOp}
                        className={`text-xs text-red-600 hover:text-red-800 px-2 py-1 min-h-[44px] flex items-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] ${
                          isAssocSubmitting || !!pendingAssocOp ? 'opacity-50 cursor-not-allowed' : ''
                        }`}
                        title={`إلغاء ربط التوكيل ${auth.poaNumberText}`}
                        aria-label={`إلغاء ربط التوكيل رقم ${auth.poaNumberText} الخاص بالموكل ${auth.partyName}`}
                      >
                        <span aria-hidden="true">✕</span> إلغاء الربط
                      </button>
                    )}
                  </div>

                  <div className="pt-2 border-t border-[#E8F2ED] flex items-center justify-between text-xs">
                    <span className="text-[#586B65]">مكتب التوثيق: {auth.notarizationOffice}</span>
                    <span
                      data-testid="poa-review-badge"
                      className={`px-2 py-0.5 rounded text-[11px] font-bold border ${
                        POA_REVIEW_STATUS_CLASSES[auth.humanReviewStatus] || 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {POA_REVIEW_STATUS_LABELS[auth.humanReviewStatus] || auth.humanReviewStatus}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Linked Documents Section inside Documents & Authorizations tab */}
          <div className="pt-6 border-t border-[#DFE6DF] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold text-[#162E2A]">المستندات المرتبطة بالملف</h3>
              {canReadDocuments && !isMatterArchived && (
                <div className="flex flex-wrap items-center gap-2">
                  {scannerUiConfig?.enabled && canWriteDocuments && (
                    <button
                      type="button"
                      data-testid="matter-scan-document-button"
                      aria-expanded={isScannerOpen}
                      onClick={() => {
                        if (isScannerOpen && !canLeavePage()) return;
                        setIsScannerOpen((prev) => !prev);
                      }}
                      className="inline-flex items-center gap-1.5 min-h-[44px] px-3.5 rounded-[10px] bg-white hover:bg-[#F5F9F6] text-[#15594B] border border-[#15594B] text-xs font-bold diwan-pressable focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      <IconDocument className="w-4 h-4" />
                      <span>{isScannerOpen ? 'إخفاء لوحة المسح' : 'مسح ضوئي من الاسكانر'}</span>
                    </button>
                  )}
                  <Link
                    href={`/documents?upload=1&matterId=${encodeURIComponent(matter.id)}`}
                    className="inline-flex items-center gap-1.5 min-h-[44px] px-3.5 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-xs font-bold diwan-pressable"
                  >
                    <IconDocument className="w-4 h-4" />
                    <span>رفع مستند للملف</span>
                  </Link>
                </div>
              )}
            </div>
            {canReadDocuments && !isMatterArchived && !scannerUiConfig?.enabled && (
              <p
                data-testid="matter-scan-disabled-notice"
                role="note"
                className="text-xs text-[#586E68] bg-[#F7F8F5] border border-[#DFE6DF] rounded-[10px] px-3.5 py-2.5 leading-relaxed"
              >
                المسح الضوئي من الاسكانر غير متاح حالياً لحين التحقق الفعلي من الجهاز — يمكنك استخدام رفع المستند العادي.
              </p>
            )}
            {canReadDocuments &&
              !isMatterArchived &&
              scannerUiConfig?.enabled &&
              canWriteDocuments &&
              isScannerOpen && (
                <ScannerCapturePanel
                  key={matter.id}
                  matterId={matter.id}
                  matterFileCode={matter.fileCode}
                  matterTitle={matter.title}
                  proceedings={(matter.proceedings || [])
                    .filter((p) => !p.archivedAt)
                    .map((p) => ({
                      id: p.id,
                      label: `${p.courtName}${p.numberText ? ` — ${p.numberText}${p.yearLabel ? `/${p.yearLabel}` : ''}` : ' (مسودة قيد)'}`,
                    }))}
                  scannerUiConfig={scannerUiConfig}
                  canWriteDocuments={canWriteDocuments}
                  onDocumentFinalized={handleScannerDocumentFinalized}
                  onClose={() => setIsScannerOpen(false)}
                />
              )}
            {!canReadDocuments ? (
              <p className="text-sm text-[#586E68]">ليس لديك صلاحية استعراض مستندات الملف.</p>
            ) : documentsError ? (
              <p role="alert" className="text-sm text-[#A83828]">{documentsError}</p>
            ) : !matterDocuments || matterDocuments.length === 0 ? (
              <div className="bg-white border border-[#DFE6DF] rounded-[16px] p-6 text-center text-sm text-[#586E68]">
                لا توجد مستندات مرتبطة بهذا الملف حتى الآن.
              </div>
            ) : (
              <div className="bg-white border border-[#DFE6DF] rounded-[16px] divide-y divide-[#E8EDE8]">
                {matterDocuments.map((doc) => (
                  <Link
                    key={doc.id}
                    href={`/documents/${doc.id}`}
                    className="flex items-center justify-between gap-3 px-4 py-3.5 hover:bg-[#F5F9F6] transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold text-[#162E2A] truncate">{doc.title}</div>
                      {shouldShowEverydayScanAlert(doc.scanStatus) && (
                        <div className="text-xs text-[#586E68]">{doc.scanStatusLabel}</div>
                      )}
                    </div>
                    <IconChevronLeft className="w-4 h-4 text-[#586E68] shrink-0" />
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 4: Tasks & Legal Deadlines */}
      {activeTab === 'tasksDeadlines' && (
        <div id="matter-tabpanel-tasksDeadlines" aria-labelledby="matter-tab-tasksDeadlines" className="space-y-8" role="tabpanel" data-testid="matter-tasks-deadlines-panel">
          <DeadlinesView
            actorId={ownerId}
            initialDeadlines={initialDeadlines}
            initialDeadlinesMeta={initialDeadlinesMeta}
            initialTodayDate={initialTodayDate}
            canReadDocuments={canReadDocuments}
            matterDocuments={matterDocuments}
            documentsLoadError={documentsError}
            initialError={deadlinesError}
            selectableMatters={[]}
            lockedMatterId={matter.id}
            lockedMatterProceedings={(matter.proceedings || [])
              .filter((p) => !p.archivedAt)
              .map((p) => ({
                id: p.id,
                courtId: p.courtId,
                courtName: p.courtName,
                label: `${p.courtName}${p.numberText ? ` — ${p.numberText}${p.yearLabel ? `/${p.yearLabel}` : ''}` : ' (مسودة قيد)'}`,
              }))}
            isReadOnly={isMatterArchived || !canWriteClientData}
            onDataChanged={() => router.refresh()}
          />

          <TasksView
            actorId={ownerId}
            initialTasks={initialTasks}
            initialTasksMeta={initialTasksMeta}
            initialError={tasksError}
            selectableMatters={[]}
            lockedMatterId={matter.id}
            lockedMatterProceedings={(matter.proceedings || [])
              .filter((p) => !p.archivedAt)
              .map((p) => ({
                id: p.id,
                courtId: p.courtId,
                courtName: p.courtName,
                label: `${p.courtName}${p.numberText ? ` — ${p.numberText}${p.yearLabel ? `/${p.yearLabel}` : ''}` : ' (مسودة قيد)'}`,
              }))}
            isReadOnly={isMatterArchived || !canWriteClientData}
            onDataChanged={() => router.refresh()}
          />
        </div>
      )}

      {/* Tab: Finance */}
      {activeTab === 'finance' && canReadFinance && (
        <div id="matter-tabpanel-finance" role="tabpanel" aria-labelledby="matter-tab-finance" className="space-y-4">
          {financeError ? (
            <div
              role="alert"
              className="p-4 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-sm font-semibold flex flex-wrap items-center justify-between gap-3"
            >
              <span>{financeError}</span>
              <button
                type="button"
                data-testid="retry-finance-summary-button"
                onClick={() => router.refresh()}
                className="px-3 py-2 bg-white hover:bg-red-100 border border-red-300 text-[#A4262C] text-sm font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
              >
                إعادة المحاولة
              </button>
            </div>
          ) : financeInitialOverview ? (
            <FinanceWorkspace
              initialOverview={financeInitialOverview}
              initialTodayDate={initialTodayDate}
              lockedMatterId={matter.id}
              isReadOnly={isMatterArchived}
              canWriteFinance={canWriteFinance}
              headingLevel="h2"
              onDataChanged={() => router.refresh()}
            />
          ) : null}
        </div>
      )}

      {/* Tab 5: Activity Log + Summary & Notes */}
      {activeTab === 'summary' && (
        <div id="matter-tabpanel-summary" aria-labelledby="matter-tab-summary" className="space-y-5 diwan-appear" role="tabpanel">
          <div className="bg-white rounded-[16px] border border-[#DFE6DF] p-5 space-y-3">
            <h2 className="text-[1.08rem] font-bold text-[#162E2A] pb-2 border-b border-[#E9EDE7]">
              سجل النشاط على الملف
            </h2>
            {extrasError ? (
              <p role="alert" className="text-sm text-[#A83828]">{extrasError}</p>
            ) : !initialExtras || initialExtras.activity.length === 0 ? (
              <p className="text-sm text-[#586E68]">لا توجد نشاطات مسجّلة على هذا الملف بعد.</p>
            ) : (
              <div className="divide-y divide-[#E8EDE8]">
                {initialExtras.activity.map((act) => (
                  <div
                    key={act.id}
                    className={`flex items-start gap-2.5 py-3 ${
                      newActivityIds.has(act.id) ? 'diwan-list-insert' : ''
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full bg-[#3EA585] shrink-0 mt-2" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="text-[0.92rem] font-medium text-[#162E2A]">{act.label}</div>
                      <div className="text-[0.8rem] text-[#586E68]">
                        {act.actorName ? `${act.actorName} • ` : ''}
                        {formatCairoInstantArabic(act.createdAtIso)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white rounded-[16px] border border-[#DFE6DF] p-6 space-y-6">
          <div>
            <h2 className="text-sm font-bold text-[#182E2A] mb-2 pb-1 border-b border-[#E8F2ED]">
              ملخص وقائع وموضوع الملف
            </h2>
            {matter.summary ? (
              <p className="text-xs text-[#182E2A] whitespace-pre-wrap leading-relaxed">
                {matter.summary}
              </p>
            ) : (
              <p className="text-xs text-[#586B65] italic">لا يوجد ملخص مسجل لهذا الملف.</p>
            )}
          </div>

          <div>
            <h2 className="text-sm font-bold text-[#182E2A] mb-2 pb-1 border-b border-[#E8F2ED]">
              ملاحظات وتوجيهات داخلية للمكتب
            </h2>
            {matter.notes ? (
              <p className="text-xs text-[#182E2A] whitespace-pre-wrap leading-relaxed bg-[#F9FBFC] p-3 rounded border border-[#E8F2ED]">
                {matter.notes}
              </p>
            ) : (
              <p className="text-xs text-[#586B65] italic">لا توجد ملاحظات داخلية مدونة.</p>
            )}
            {Boolean(matter.noteRevisions?.length) && (
              <DiwanDetailsDisclosure summary="سجل تعديل الملاحظات" className="mt-3 text-xs">
                <ol className="space-y-2">
                  {matter.noteRevisions?.map((revision) => (
                    <li key={revision.version} className="rounded border border-[#E8F2ED] p-2">
                      <time dateTime={revision.createdAt}>{formatCairoDateOnly(revision.createdAt)}</time>
                      <p className="whitespace-pre-wrap">{revision.notes ?? 'تم حذف الملاحظة.'}</p>
                    </li>
                  ))}
                </ol>
              </DiwanDetailsDisclosure>
            )}
          </div>
          </div>
        </div>
      )}

      {/* Archive Matter Modal */}
      {showArchiveMatterModal && (
        <AccessibleDialog
          isOpen
          onClose={closeArchiveMatterModal}
          isSubmitting={isLifecycleSubmitting}
          hasPending={pendingLifecycleOp?.kind === 'archiveMatter'}
          dataTestId="archive-matter-modal"
          ariaLabelledBy="archive-matter-title"
          initialFocusRef={archiveMatterReasonInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-md p-6 shadow-xl space-y-4 text-right"
        >
            <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
              <AccessibleDialogTitle id="archive-matter-title" className="text-base font-bold text-[#182E2A]">
                أرشفة ملف القضية
              </AccessibleDialogTitle>
              <button
                type="button"
                data-testid="cancel-archive-matter-button"
                disabled={isLifecycleSubmitting}
                onClick={closeArchiveMatterModal}
                className="text-xs text-[#586B65] hover:text-[#182E2A] px-2 py-1 min-h-[44px] flex items-center rounded disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true">✕</span> إغلاق
              </button>
            </div>

            <AccessibleDialogDescription className="text-xs text-[#586B65] leading-relaxed">
              عند أرشفة الملف، سيتحول إلى وضع القراءة فقط ولن تتمكن من تعديل بياناته أو إضافة قيود جديدة أو ربط أطراف إلا بعد إلغاء الأرشفة. لا يمكن الأرشفة مع وجود جلسات مجدولة أو مواعيد قانونية مؤكدة مفتوحة.
            </AccessibleDialogDescription>

            {lifecycleError && (
              <div id="archive-matter-error" role="alert" className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs">
                {lifecycleError}
              </div>
            )}

            {!isLifecycleSubmitting && pendingLifecycleOp?.kind === 'archiveMatter' && (
              <div
                data-testid="frozen-reason-notice"
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 font-medium"
              >
                <span>الطلب معلق بنفس البيانات والسبب الأصلي لضمان عدم التكرار. لا يمكن تعديل السبب أثناء إعادة المحاولة.</span>
                <div className="flex flex-wrap items-center gap-2">
                  {lifecycleSessionExpired && (
                    <NextLink
                      href="/login"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] inline-flex items-center"
                    >
                      فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                    </NextLink>
                  )}
                  <button
                    type="button"
                    data-testid="retry-archive-matter-button"
                    disabled={isLifecycleSubmitting}
                    onClick={() => executeArchiveMatter(pendingLifecycleOp)}
                    className="px-3 py-1.5 bg-amber-700 hover:bg-amber-800 text-white font-bold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                  >
                    {isLifecycleSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة'}
                  </button>
                  <button
                    type="button"
                    data-testid="reset-archive-matter-button"
                    disabled={isLifecycleSubmitting}
                    onClick={() => {
                      updatePendingLifecycleOp(null);
                      setLifecycleSessionExpired(false);
                      setLifecycleError(null);
                    }}
                    className="px-3 py-1.5 bg-white border border-amber-400 text-amber-900 font-semibold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                  >
                    بدء طلب جديد
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleArchiveMatter} noValidate className="space-y-4">
              <div className="space-y-1">
                <label htmlFor="archive-matter-reason" className="block text-xs font-bold text-[#182E2A]">
                  سبب الأرشفة (مطلوب — 3 أحرف على الأقل) <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="archive-matter-reason"
                  ref={archiveMatterReasonInputRef}
                  data-testid="archive-matter-reason-input"
                  value={pendingLifecycleOp?.kind === 'archiveMatter' ? pendingLifecycleOp.payload.reason : matterLifecycleReason}
                  onChange={(e) => {
                    if (pendingLifecycleOp?.kind === 'archiveMatter') return;
                    setMatterLifecycleReason(e.target.value);
                  }}
                  readOnly={!isLifecycleSubmitting && pendingLifecycleOp?.kind === 'archiveMatter'}
                  placeholder="اكتب سبب أرشفة هذا الملف (مثال: انتهاء الإجراءات وحفظ الأوراق)..."
                  rows={3}
                  minLength={3}
                  required
                  disabled={isLifecycleSubmitting}
                  aria-invalid={Boolean(lifecycleError)}
                  aria-describedby={lifecycleError ? 'archive-matter-error' : undefined}
                  className={`w-full p-2 text-xs border rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60 ${
                    !isLifecycleSubmitting && pendingLifecycleOp?.kind === 'archiveMatter' ? 'bg-[#F7F8F5] text-[#586B65] border-amber-300 cursor-not-allowed' : 'border-[#E1E5DF]'
                  }`}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={isLifecycleSubmitting}
                  onClick={closeArchiveMatterModal}
                  className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isLifecycleSubmitting || (pendingLifecycleOp?.kind === 'archiveMatter' ? false : matterLifecycleReason.trim().length < 3)}
                  data-testid="confirm-archive-matter-button"
                  className="px-4 py-2 bg-amber-700 hover:bg-amber-800 text-white text-xs font-bold rounded-[9px] disabled:opacity-50 min-h-[44px]"
                >
                  {isLifecycleSubmitting
                    ? 'جارٍ الأرشفة...'
                    : pendingLifecycleOp?.kind === 'archiveMatter'
                    ? 'إعادة المحاولة'
                    : 'تأكيد الأرشفة'}
                </button>
              </div>
            </form>
        </AccessibleDialog>
      )}

      {/* Reopen Matter Modal */}
      {showReopenMatterModal && (
        <AccessibleDialog
          isOpen
          onClose={closeReopenMatterModal}
          isSubmitting={isLifecycleSubmitting}
          hasPending={pendingLifecycleOp?.kind === 'reopenMatter'}
          dataTestId="reopen-matter-modal"
          ariaLabelledBy="reopen-matter-title"
          initialFocusRef={reopenMatterReasonInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-md p-6 shadow-xl space-y-4 text-right"
        >
            <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
              <AccessibleDialogTitle id="reopen-matter-title" className="text-base font-bold text-[#182E2A]">
                إعادة فتح ملف القضية
              </AccessibleDialogTitle>
              <button
                type="button"
                data-testid="cancel-reopen-matter-button"
                disabled={isLifecycleSubmitting}
                onClick={closeReopenMatterModal}
                className="text-xs text-[#586B65] hover:text-[#182E2A] px-2 py-1 min-h-[44px] flex items-center rounded disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true">✕</span> إغلاق
              </button>
            </div>

            <AccessibleDialogDescription className="text-xs text-[#586B65] leading-relaxed">
              بعد إلغاء الأرشفة، يعود الملف إلى الحالة النشطة إذا كان مرتبطًا بموكل، وإلا يعود إلى حالة مسودة. يمكنك بعدها استئناف التعديل.
            </AccessibleDialogDescription>

            {lifecycleError && (
              <div id="reopen-matter-error" role="alert" className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs">
                {lifecycleError}
              </div>
            )}

            {!isLifecycleSubmitting && pendingLifecycleOp?.kind === 'reopenMatter' && (
              <div
                data-testid="frozen-reason-notice"
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-sky-50 border border-sky-300 rounded-[9px] text-xs text-sky-900 font-medium"
              >
                <span>الطلب معلق بنفس البيانات والسبب الأصلي لضمان عدم التكرار. لا يمكن تعديل السبب أثناء إعادة المحاولة.</span>
                <div className="flex flex-wrap items-center gap-2">
                  {lifecycleSessionExpired && (
                    <NextLink
                      href="/login"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] inline-flex items-center"
                    >
                      فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                    </NextLink>
                  )}
                  <button
                    type="button"
                    data-testid="retry-reopen-matter-button"
                    disabled={isLifecycleSubmitting}
                    onClick={() => executeReopenMatter(pendingLifecycleOp)}
                    className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                  >
                    {isLifecycleSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة'}
                  </button>
                  <button
                    type="button"
                    data-testid="reset-reopen-matter-button"
                    disabled={isLifecycleSubmitting}
                    onClick={() => {
                      updatePendingLifecycleOp(null);
                      setLifecycleSessionExpired(false);
                      setLifecycleError(null);
                    }}
                    className="px-3 py-1.5 bg-white border border-sky-400 text-sky-900 font-semibold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                  >
                    بدء طلب جديد
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleReopenMatter} noValidate className="space-y-4">
              <div className="space-y-1">
                <label htmlFor="reopen-matter-reason" className="block text-xs font-bold text-[#182E2A]">
                  سبب إعادة الفتح (مطلوب — 3 أحرف على الأقل) <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="reopen-matter-reason"
                  ref={reopenMatterReasonInputRef}
                  data-testid="reopen-matter-reason-input"
                  value={pendingLifecycleOp?.kind === 'reopenMatter' ? pendingLifecycleOp.payload.reason : matterLifecycleReason}
                  onChange={(e) => {
                    if (pendingLifecycleOp?.kind === 'reopenMatter') return;
                    setMatterLifecycleReason(e.target.value);
                  }}
                  readOnly={!isLifecycleSubmitting && pendingLifecycleOp?.kind === 'reopenMatter'}
                  placeholder="اكتب سبب إعادة فتح الملف (مثال: ظهور مستندات جديدة أو استئناف النزاع)..."
                  rows={3}
                  minLength={3}
                  required
                  disabled={isLifecycleSubmitting}
                  aria-invalid={Boolean(lifecycleError)}
                  aria-describedby={lifecycleError ? 'reopen-matter-error' : undefined}
                  className={`w-full p-2 text-xs border rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60 ${
                    !isLifecycleSubmitting && pendingLifecycleOp?.kind === 'reopenMatter' ? 'bg-[#F7F8F5] text-[#586B65] border-sky-300 cursor-not-allowed' : 'border-[#E1E5DF]'
                  }`}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={isLifecycleSubmitting}
                  onClick={closeReopenMatterModal}
                  className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isLifecycleSubmitting || (pendingLifecycleOp?.kind === 'reopenMatter' ? false : matterLifecycleReason.trim().length < 3)}
                  data-testid="confirm-reopen-matter-button"
                  className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] disabled:opacity-50 min-h-[44px]"
                >
                  {isLifecycleSubmitting
                    ? 'جارٍ إعادة الفتح...'
                    : pendingLifecycleOp?.kind === 'reopenMatter'
                    ? 'إعادة المحاولة'
                    : 'تأكيد إعادة الفتح'}
                </button>
              </div>
            </form>
        </AccessibleDialog>
      )}

      {/* Proceeding Lifecycle Modal (Archive or Reopen) */}
      {selectedProceedingForLifecycle && proceedingLifecycleAction && (
        <AccessibleDialog
          isOpen
          onClose={closeProceedingLifecycleModal}
          isSubmitting={isProceedingLifecycleSubmitting}
          hasPending={Boolean(
            (pendingLifecycleOp?.kind === 'archiveProceeding' || pendingLifecycleOp?.kind === 'reopenProceeding') &&
              pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
          )}
          dataTestId="proceeding-lifecycle-modal"
          ariaLabelledBy="proceeding-lifecycle-title"
          initialFocusRef={procLifecycleReasonInputRef}
          contentClassName="bg-white rounded-[9px] border border-[#E1E5DF] max-w-md p-6 shadow-xl space-y-4 text-right"
        >
            <div className="flex items-center justify-between pb-2 border-b border-[#E8F2ED]">
              <AccessibleDialogTitle id="proceeding-lifecycle-title" className="text-base font-bold text-[#182E2A]">
                {proceedingLifecycleAction === 'archive' ? 'أرشفة القيد القضائي' : 'إعادة فتح القيد القضائي'}
              </AccessibleDialogTitle>
              <button
                type="button"
                data-testid="close-proceeding-lifecycle-modal-button"
                disabled={isProceedingLifecycleSubmitting}
                onClick={closeProceedingLifecycleModal}
                className="text-xs text-[#586B65] hover:text-[#182E2A] px-2 py-1 min-h-[44px] flex items-center rounded disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span aria-hidden="true">✕</span> إغلاق
              </button>
            </div>

            <AccessibleDialogDescription className="text-xs text-[#586B65] leading-relaxed">
              {proceedingLifecycleAction === 'archive'
                ? `هل ترغب في أرشفة القيد القضائي (${selectedProceedingForLifecycle.courtName})؟ سيتحول إلى قراءة فقط.`
                : `إلغاء أرشفة القيد القضائي (${selectedProceedingForLifecycle.courtName}) يبقي حالته «${PROCEEDING_STATUS_LABELS[selectedProceedingForLifecycle.status]}» ويتيح التعديل وفق هذه الحالة.`}
            </AccessibleDialogDescription>

            {proceedingLifecycleError && (
              <div id="proceeding-lifecycle-error" role="alert" className="p-3 bg-red-50 border border-red-200 text-[#A4262C] rounded-[9px] text-xs">
                {proceedingLifecycleError}
              </div>
            )}

            {!isProceedingLifecycleSubmitting &&
              pendingLifecycleOp &&
              (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
              pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id && (
                <div
                  data-testid="frozen-reason-notice"
                  className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 font-medium"
                >
                  <span>الطلب معلق بنفس البيانات والسبب الأصلي لضمان عدم التكرار. لا يمكن تعديل السبب أثناء إعادة المحاولة.</span>
                  <div className="flex flex-wrap items-center gap-2">
                    {lifecycleSessionExpired && (
                      <NextLink
                        href="/login"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 bg-[#15594B] text-white font-semibold rounded-[9px] min-h-[44px] inline-flex items-center"
                      >
                        فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                      </NextLink>
                    )}
                    <button
                      type="button"
                      data-testid="retry-proceeding-lifecycle-button"
                      disabled={isProceedingLifecycleSubmitting}
                      onClick={() => {
                        if (!pendingLifecycleOp) return;
                        if (pendingLifecycleOp.kind === 'archiveProceeding') {
                          executeArchiveProceeding(pendingLifecycleOp);
                        } else if (pendingLifecycleOp.kind === 'reopenProceeding') {
                          executeReopenProceeding(pendingLifecycleOp);
                        }
                      }}
                      className="px-3 py-1.5 bg-amber-700 hover:bg-amber-800 text-white font-bold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                    >
                      {isProceedingLifecycleSubmitting ? 'جارٍ إعادة المحاولة...' : 'إعادة المحاولة'}
                    </button>
                    <button
                      type="button"
                      data-testid="reset-proceeding-lifecycle-button"
                      disabled={isProceedingLifecycleSubmitting}
                      onClick={() => {
                        updatePendingLifecycleOp(null);
                        setLifecycleSessionExpired(false);
                        setProceedingLifecycleError(null);
                      }}
                      className="px-3 py-1.5 bg-white border border-amber-400 text-amber-900 font-semibold rounded min-h-[44px] disabled:opacity-50 whitespace-nowrap"
                    >
                      بدء طلب جديد
                    </button>
                  </div>
                </div>
              )}

            <form
              noValidate
              onSubmit={proceedingLifecycleAction === 'archive' ? handleArchiveProceeding : handleReopenProceeding}
              className="space-y-4"
            >
              <div className="space-y-1">
                <label htmlFor="proceeding-lifecycle-reason" className="block text-xs font-bold text-[#182E2A]">
                  السبب (مطلوب — 3 أحرف على الأقل) <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="proceeding-lifecycle-reason"
                  ref={procLifecycleReasonInputRef}
                  data-testid="proceeding-lifecycle-reason-input"
                  value={
                    pendingLifecycleOp &&
                    (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                    pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                      ? pendingLifecycleOp.payload.reason
                      : proceedingLifecycleReason
                  }
                  onChange={(e) => {
                    if (
                      pendingLifecycleOp &&
                      (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                      pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                    ) {
                      return;
                    }
                    setProceedingLifecycleReason(e.target.value);
                  }}
                  readOnly={Boolean(
                    !isProceedingLifecycleSubmitting &&
                    pendingLifecycleOp &&
                    (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                    pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                  )}
                  placeholder="اكتب سبب هذا الإجراء..."
                  rows={3}
                  minLength={3}
                  required
                  disabled={isProceedingLifecycleSubmitting}
                  aria-invalid={Boolean(proceedingLifecycleError)}
                  aria-describedby={proceedingLifecycleError ? 'proceeding-lifecycle-error' : undefined}
                  className={`w-full p-2 text-xs border rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B] disabled:opacity-60 ${
                    !isProceedingLifecycleSubmitting &&
                    pendingLifecycleOp &&
                    (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                    pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                      ? 'bg-[#F7F8F5] text-[#586B65] border-amber-300 cursor-not-allowed'
                      : 'border-[#E1E5DF]'
                  }`}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  data-testid="cancel-proceeding-lifecycle-button"
                  disabled={isProceedingLifecycleSubmitting}
                  onClick={closeProceedingLifecycleModal}
                  className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#182E2A] text-xs font-semibold rounded-[9px] border border-[#E1E5DF] min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={
                    isProceedingLifecycleSubmitting ||
                    (pendingLifecycleOp &&
                    (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                    pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                      ? false
                      : proceedingLifecycleReason.trim().length < 3)
                  }
                  data-testid="confirm-proceeding-lifecycle-button"
                  className={`px-4 py-2 text-white text-xs font-bold rounded-[9px] disabled:opacity-50 min-h-[44px] ${
                    proceedingLifecycleAction === 'archive'
                      ? 'bg-amber-700 hover:bg-amber-800'
                      : 'bg-[#15594B] hover:bg-[#0E4338]'
                  }`}
                >
                  {isProceedingLifecycleSubmitting
                    ? 'جارٍ التنفيذ...'
                    : pendingLifecycleOp &&
                      (pendingLifecycleOp.kind === 'archiveProceeding' || pendingLifecycleOp.kind === 'reopenProceeding') &&
                      pendingLifecycleOp.proceedingId === selectedProceedingForLifecycle.id
                    ? 'إعادة المحاولة'
                    : proceedingLifecycleAction === 'archive'
                    ? 'تأكيد الأرشفة'
                    : 'تأكيد إعادة الفتح'}
                </button>
              </div>
            </form>
        </AccessibleDialog>
      )}

      <Suspense fallback={null}>
        <MatterSearchParamSync onParamsChange={handleMatterSearchParams} />
      </Suspense>

      {chosenScheduleProceeding && (
        <ScheduleHearingModal
          key={`${ownerId}:${matter.id}:${chosenScheduleProceeding.id}:${scheduleDialogEpoch}`}
          actorId={ownerId}
          isOpen={Boolean(scheduleProceedingId)}
          onClose={closeScheduleModalAndRestoreFocus}
          proceedingId={chosenScheduleProceeding.id}
          matterId={matter.id}
          formContext="matter"
          instanceToken={scheduleDialogEpoch}
          defaultCourtName={chosenScheduleProceeding.courtName}
          defaultCircuit={chosenScheduleProceeding.circuit}
          onSuccess={handleScheduleHearingSuccess}
        />
      )}

      <AccessibleDialog
        isOpen={showProceedingPicker}
        onClose={() => {
          proceedingPickerShouldRestoreFocusRef.current = true;
          setShowProceedingPicker(false);
        }}
        ariaLabelledBy="matter-proceeding-picker-title"
        returnFocusRef={scheduleHearingTriggerRef}
        shouldRestoreFocusRef={proceedingPickerShouldRestoreFocusRef}
        contentClassName="bg-white rounded-[12px] border border-[#DFE6DF] shadow-xl max-w-md p-5 space-y-4 text-right"
      >
        <div className="space-y-1 border-b border-[#E8EDE8] pb-3">
          <AccessibleDialogTitle id="matter-proceeding-picker-title" className="text-base font-bold text-[#162E2A]">
            اختر القيد القضائي لجدولة الجلسة
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-xs text-[#586E68]">
            يحتوي هذا الملف على أكثر من قيد قضائي نشط. اختر القيد المقصود قبل جدولة الجلسة.
          </AccessibleDialogDescription>
        </div>
        <div className="space-y-2">
          {activeProceedings.map((proc) => (
            <button
              key={proc.id}
              type="button"
              data-testid={`pick-proceeding-${proc.id}`}
              onClick={() => {
                proceedingPickerShouldRestoreFocusRef.current = false;
                setShowProceedingPicker(false);
                setScheduleDialogEpoch((ep) => ep + 1);
                setScheduleProceedingId(proc.id);
              }}
              className="w-full text-right p-3 rounded-[10px] border border-[#DFE6DF] hover:bg-[#E9F3ED] hover:border-[#15594B] transition-colors min-h-[44px] space-y-0.5"
            >
              <div className="text-sm font-bold text-[#162E2A]">
                {proc.courtName} {proc.circuit ? `• ${proc.circuit}` : ''}
              </div>
              <div className="text-xs text-[#586E68]">
                رقم القيد:{' '}
                <bdi dir="ltr" className="font-mono">
                  {proc.numberText || '—'}/{proc.yearLabel || '—'}
                </bdi>
              </div>
            </button>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              proceedingPickerShouldRestoreFocusRef.current = true;
              setShowProceedingPicker(false);
            }}
            className="px-4 py-2 rounded-[9px] border border-[#DFE6DF] text-xs font-semibold text-[#586E68] min-h-[44px]"
          >
            إلغاء
          </button>
        </div>
      </AccessibleDialog>

      <AccessibleDialog
        isOpen={showResultHearingPicker}
        onClose={() => setShowResultHearingPicker(false)}
        ariaLabelledBy="matter-result-hearing-picker-title"
        returnFocusRef={scheduleHearingTriggerRef}
        contentClassName="bg-white rounded-[12px] border border-[#DFE6DF] shadow-xl max-w-md p-5 space-y-4 text-right"
      >
        <div className="space-y-1 border-b border-[#E8EDE8] pb-3">
          <AccessibleDialogTitle id="matter-result-hearing-picker-title" className="text-base font-bold text-[#162E2A]">
            اختر الجلسة لتسجيل نتيجتها
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="text-xs text-[#586E68]">
            توجد أكثر من جلسة مجدولة في هذا الملف. اختر الجلسة المقصودة لتسجيل النتيجة.
          </AccessibleDialogDescription>
        </div>
        <div className="space-y-2">
          {scheduledHearings.map((h) => (
            <Link
              key={h.id}
              href={`/hearings/${h.id}/result?returnTo=${encodeURIComponent(`/matters/${matter.id}?tab=hearings`)}`}
              data-testid={`pick-result-hearing-${h.id}`}
              onClick={() => setShowResultHearingPicker(false)}
              className="block w-full text-right p-3 rounded-[10px] border border-[#DFE6DF] hover:bg-[#E9F3ED] hover:border-[#15594B] transition-colors min-h-[44px] space-y-0.5"
            >
              <div className="text-sm font-bold text-[#162E2A]">
                {formatCairoDateArabic(h.hearingDate)} — {h.hearingTime ? renderArabicTimeLabel(h.timeLabel) : 'بدون ساعة'}
              </div>
              <div className="text-xs text-[#586E68]">
                {h.courtName} • {h.proceedingLabel}
              </div>
            </Link>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setShowResultHearingPicker(false)}
            className="px-4 py-2 rounded-[9px] border border-[#DFE6DF] text-xs font-semibold text-[#586E68] min-h-[44px]"
          >
            إلغاء
          </button>
        </div>
      </AccessibleDialog>

      <ConfirmModal
        isOpen={Boolean(confirmUnlinkTarget)}
        title={
          confirmUnlinkTarget?.kind === 'party'
            ? 'تأكيد إزالة الطرف من الملف'
            : 'تأكيد إلغاء ربط التوكيل'
        }
        message={
          confirmUnlinkTarget?.kind === 'party'
            ? `هل أنت متأكد من إزالة الطرف "${confirmUnlinkTarget.partyLink.partyName}" من هذا الملف؟`
            : 'هل ترغب في إلغاء ربط هذا التوكيل من هذا الملف؟'
        }
        confirmLabel={confirmUnlinkTarget?.kind === 'party' ? 'إزالة الطرف' : 'إلغاء الربط'}
        isSubmitting={isAssocSubmitting}
        onCancel={() => setConfirmUnlinkTarget(null)}
        onConfirm={() => {
          const target = confirmUnlinkTarget;
          setConfirmUnlinkTarget(null);
          if (!target) return;
          if (target.kind === 'party') void startConfirmedUnlinkParty(target.partyLink);
          else void startConfirmedUnlinkPoa(target.auth);
        }}
      />

      {showInlineCreateParty && (
        <InlinePartyCreateDialog
          key={`${ownerId}:matter-inline-party:${matter.id}:${selectedPartyRole}:${inlineCreatePartyEpoch}`}
          isOpen={showInlineCreateParty}
          ownerId={ownerId}
          matterId={matter.id}
          roleContext={selectedPartyRole}
          formContext="matter-detail"
          initialName={partySearchQuery.trim()}
          instanceToken={inlineCreatePartyEpoch}
          returnFocusRef={inlinePartyTriggerRef}
          shouldRestoreFocusRef={shouldRestoreInlinePartyFocusRef}
          onClose={() => {
            setShowInlineCreateParty(false);
            if (shouldRestoreInlinePartyFocusRef.current) {
              const trigger = inlinePartyTriggerRef.current;
              requestAnimationFrame(() => {
                if (trigger?.isConnected) {
                  trigger.focus();
                } else {
                  document.getElementById('link-party-search-input')?.focus();
                }
              });
            }
          }}
          onPartySelected={handleInlineMatterPartySelected}
        />
      )}
    </div>
  );
}

