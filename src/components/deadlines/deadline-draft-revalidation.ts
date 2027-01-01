import type { SelectableMatterOptionDTO } from '@/modules/productivity/productivity-types';
import type { DeadlineDTO, DeadlineTab } from '@/modules/scheduling/deadline-types';

export const EDITABLE_DRAFT_TTL_MS = 15 * 60_000;

export type EditableDeadlineDraft = {
  deadlineId: string | null;
  baseVersion: number | null;
  tab: DeadlineTab;
  title: string;
  matterId: string;
  proceedingId: string;
  dueDate: string;
  dueTime: string;
  source: string;
  basisNotes: string;
  sourceDocumentId: string;
  savedAt: number;
};

export type RevalidatedReviewDraftResult =
  | { status: 'none' }
  | { status: 'matched'; draft: EditableDeadlineDraft; baseVersion: number }
  | {
      status: 'conflict';
      reason: 'version_mismatch' | 'missing_base_version' | 'not_editable';
      draft: EditableDeadlineDraft;
      baseVersion: number | null;
    };

export type RevalidateCreateDraftOptions = {
  tab: DeadlineTab;
  lockedMatterId?: string;
  lockedMatterProceedings?: Array<{ id: string }>;
  selectableMatters: SelectableMatterOptionDTO[];
  /** The caller must resolve unlisted IDs before allowing submission. */
  deferUnlistedMatter?: boolean;
  canReadDocuments: boolean;
  isReadOnly?: boolean;
  now?: number;
};

export type RevalidateReviewDraftOptions = {
  targetDeadline?: DeadlineDTO | null;
  expectedDeadlineId?: string | null;
  lockedMatterId?: string;
  lockedMatterProceedings?: Array<{ id: string }>;
  selectableMatters: SelectableMatterOptionDTO[];
  /** The caller must resolve unlisted IDs before allowing submission. */
  deferUnlistedMatter?: boolean;
  canReadDocuments: boolean;
  isReadOnly?: boolean;
  now?: number;
};

function isExpiredOrInvalid(
  draft: EditableDeadlineDraft | undefined,
  now: number
): draft is EditableDeadlineDraft {
  if (!draft || typeof draft.savedAt !== 'number' || !Number.isFinite(draft.savedAt)) {
    return false;
  }
  return now - draft.savedAt < EDITABLE_DRAFT_TTL_MS;
}

export function revalidateCreateDraft(
  draft: EditableDeadlineDraft | undefined,
  opts: RevalidateCreateDraftOptions
): EditableDeadlineDraft | null {
  if (opts.isReadOnly) return null;
  const now = opts.now ?? Date.now();
  if (!isExpiredOrInvalid(draft, now)) return null;
  if (draft.deadlineId !== null || draft.tab !== opts.tab) {
    return null;
  }

  const listedMatter = opts.selectableMatters.find((m) => m.id === draft.matterId);
  if (opts.deferUnlistedMatter && !opts.lockedMatterId && draft.matterId && !listedMatter) {
    // A paginated list cannot invalidate the draft while its exact lookup is pending.
    return {
      ...draft,
      baseVersion: null,
      sourceDocumentId: opts.canReadDocuments ? draft.sourceDocumentId : '',
    };
  }
  const validMatterId = opts.lockedMatterId
    ? opts.lockedMatterId
    : listedMatter
    ? draft.matterId
    : '';
  const proceedings = opts.lockedMatterId
    ? (opts.lockedMatterProceedings ?? [])
    : validMatterId
    ? (opts.selectableMatters.find((m) => m.id === validMatterId)?.proceedings ?? [])
    : [];
  const validProceedingId =
    validMatterId && draft.proceedingId && proceedings.some((p) => p.id === draft.proceedingId)
      ? draft.proceedingId
      : '';
  const validSourceDocumentId =
    opts.canReadDocuments && validMatterId ? draft.sourceDocumentId : '';

  return {
    ...draft,
    baseVersion: null,
    matterId: validMatterId,
    proceedingId: validProceedingId,
    sourceDocumentId: validSourceDocumentId,
  };
}

export function revalidateReviewDraft(
  draft: EditableDeadlineDraft | undefined,
  opts: RevalidateReviewDraftOptions
): RevalidatedReviewDraftResult {
  if (opts.isReadOnly) return { status: 'none' };
  const now = opts.now ?? Date.now();
  if (!isExpiredOrInvalid(draft, now)) return { status: 'none' };
  if (!draft.deadlineId) return { status: 'none' };
  if (opts.expectedDeadlineId && draft.deadlineId !== opts.expectedDeadlineId) {
    return { status: 'none' };
  }

  const listedMatter = opts.selectableMatters.find((m) => m.id === draft.matterId);
  const validMatterId = opts.targetDeadline
    ? opts.targetDeadline.matterId
    : opts.lockedMatterId
    ? opts.lockedMatterId
    : listedMatter
    ? draft.matterId
    : '';
  const proceedings = opts.lockedMatterId
    ? (opts.lockedMatterProceedings ?? [])
    : validMatterId
    ? (opts.selectableMatters.find((m) => m.id === validMatterId)?.proceedings ?? [])
    : [];
  const pendingMatter = opts.deferUnlistedMatter && !opts.lockedMatterId &&
    !listedMatter && validMatterId === draft.matterId;
  const validProceedingId =
    validMatterId && draft.proceedingId &&
    (pendingMatter || proceedings.some((p) => p.id === draft.proceedingId))
      ? draft.proceedingId
      : '';
  const validSourceDocumentId =
    opts.canReadDocuments && validMatterId && validMatterId === draft.matterId
      ? draft.sourceDocumentId : '';
  const normalizedBaseVersion =
    typeof draft.baseVersion === 'number' &&
    Number.isInteger(draft.baseVersion) &&
    draft.baseVersion > 0
      ? draft.baseVersion
      : null;

  const sanitizedDraft: EditableDeadlineDraft = {
    ...draft,
    baseVersion: normalizedBaseVersion,
    matterId: validMatterId,
    proceedingId: validProceedingId,
    sourceDocumentId: validSourceDocumentId,
  };

  if (!opts.targetDeadline || opts.targetDeadline.status !== 'DRAFT') {
    return {
      status: 'conflict',
      reason: 'not_editable',
      draft: sanitizedDraft,
      baseVersion: normalizedBaseVersion,
    };
  }

  if (normalizedBaseVersion === null) {
    return {
      status: 'conflict',
      reason: 'missing_base_version',
      draft: sanitizedDraft,
      baseVersion: null,
    };
  }

  if (normalizedBaseVersion !== opts.targetDeadline.version) {
    return {
      status: 'conflict',
      reason: 'version_mismatch',
      draft: sanitizedDraft,
      baseVersion: normalizedBaseVersion,
    };
  }

  return {
    status: 'matched',
    draft: sanitizedDraft,
    baseVersion: normalizedBaseVersion,
  };
}
