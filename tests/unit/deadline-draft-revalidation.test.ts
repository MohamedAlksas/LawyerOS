import { describe, it, expect } from 'vitest';
import {
  EDITABLE_DRAFT_TTL_MS,
  revalidateCreateDraft,
  revalidateReviewDraft,
  type EditableDeadlineDraft,
} from '@/components/deadlines/deadline-draft-revalidation';
import type { SelectableMatterOptionDTO } from '@/modules/productivity/productivity-types';
import type { DeadlineDTO } from '@/modules/scheduling/deadline-types';

const NOW = 1_797_700_000_000;

const selectableMatters: SelectableMatterOptionDTO[] = [
  {
    id: 'matter-1',
    fileCode: 'LO-2026-001',
    title: 'دعوى مدنية أولى',
    status: 'ACTIVE',
    proceedings: [
      { id: 'proc-1', label: '001/2026', courtId: 'court-1', courtName: 'محكمة أ' },
      { id: 'proc-2', label: '002/2026', courtId: 'court-1', courtName: 'محكمة أ' },
    ],
  },
  {
    id: 'matter-2',
    fileCode: 'LO-2026-002',
    title: 'دعوى تجارية ثانية',
    status: 'ACTIVE',
    proceedings: [{ id: 'proc-3', label: '003/2026', courtId: 'court-2', courtName: 'محكمة ب' }],
  },
];

function makeDeadline(overrides: Partial<DeadlineDTO> = {}): DeadlineDTO {
  return {
    id: 'dl-1',
    matterId: 'matter-1',
    matterFileCode: 'LO-2026-001',
    matterTitle: 'دعوى مدنية أولى',
    proceedingId: 'proc-1',
    proceedingLabel: '001/2026',
    courtId: 'court-1',
    courtName: 'محكمة أ',
    title: 'موعد طعن',
    dueDate: '2027-01-15',
    dueTime: '10:00',
    timeLabel: '10:00',
    source: 'إعلان رسمي',
    basisNotes: 'المادة 227',
    sourceDocumentId: 'doc-1',
    sourceDocument: null,
    status: 'DRAFT',
    isOverdue: false,
    needsReview: true,
    confirmedAt: null,
    confirmedById: null,
    confirmedByName: null,
    reviewedByName: null,
    dateChangeReason: null,
    completionDescription: null,
    completedDate: null,
    completedAt: null,
    completedById: null,
    cancellationReason: null,
    cancelledAt: null,
    pendingReminderCount: 0,
    version: 2,
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
    ...overrides,
  };
}

function makeDraft(overrides: Partial<EditableDeadlineDraft> = {}): EditableDeadlineDraft {
  return {
    deadlineId: 'dl-1',
    baseVersion: 2,
    tab: 'DRAFT',
    title: 'تعديل محلي',
    matterId: 'matter-1',
    proceedingId: 'proc-1',
    dueDate: '2027-01-20',
    dueTime: '11:30',
    source: 'مصدر محلي',
    basisNotes: 'سند محلي',
    sourceDocumentId: 'doc-1',
    savedAt: NOW - 1_000,
    ...overrides,
  };
}

describe('deadline-draft-revalidation', () => {
  describe('revalidateReviewDraft', () => {
    it('returns matched when baseVersion matches DRAFT targetDeadline and sanitizes proceeding/document', () => {
      const target = makeDeadline({ version: 2, matterId: 'matter-1' });
      const draft = makeDraft({
        deadlineId: 'dl-1',
        baseVersion: 2,
        matterId: 'matter-2',
        proceedingId: 'proc-3', // belongs to matter-2, not matter-1
        sourceDocumentId: 'doc-99',
      });

      const res = revalidateReviewDraft(draft, {
        targetDeadline: target,
        expectedDeadlineId: 'dl-1',
        selectableMatters,
        canReadDocuments: false,
        now: NOW,
      });

      expect(res.status).toBe('matched');
      if (res.status === 'matched') {
        expect(res.baseVersion).toBe(2);
        expect(res.draft.matterId).toBe('matter-1');
        expect(res.draft.proceedingId).toBe('');
        expect(res.draft.sourceDocumentId).toBe('');
      }
    });

    it('returns version_mismatch conflict when baseVersion differs from targetDeadline.version', () => {
      const target = makeDeadline({ version: 3 });
      const draft = makeDraft({ baseVersion: 2 });

      const res = revalidateReviewDraft(draft, {
        targetDeadline: target,
        expectedDeadlineId: 'dl-1',
        selectableMatters,
        canReadDocuments: true,
        now: NOW,
      });

      expect(res.status).toBe('conflict');
      if (res.status === 'conflict') {
        expect(res.reason).toBe('version_mismatch');
        expect(res.baseVersion).toBe(2);
        expect(res.draft.basisNotes).toBe('سند محلي');
      }
    });

    it('returns missing_base_version conflict when baseVersion is null, 0, negative, or non-integer', () => {
      const target = makeDeadline({ version: 2 });
      for (const badVersion of [null, 0, -1, 1.5] as Array<number | null>) {
        const res = revalidateReviewDraft(makeDraft({ baseVersion: badVersion }), {
          targetDeadline: target,
          expectedDeadlineId: 'dl-1',
          selectableMatters,
          canReadDocuments: true,
          now: NOW,
        });
        expect(res.status).toBe('conflict');
        if (res.status === 'conflict') {
          expect(res.reason).toBe('missing_base_version');
          expect(res.baseVersion).toBeNull();
        }
      }
    });

    it('returns not_editable conflict for CONFIRMED, COMPLETED, CANCELLED, or null targetDeadline', () => {
      for (const status of ['CONFIRMED', 'COMPLETED', 'CANCELLED'] as const) {
        const res = revalidateReviewDraft(makeDraft({ baseVersion: 2 }), {
          targetDeadline: makeDeadline({ status, version: 2 }),
          expectedDeadlineId: 'dl-1',
          selectableMatters,
          canReadDocuments: true,
          now: NOW,
        });
        expect(res.status).toBe('conflict');
        if (res.status === 'conflict') {
          expect(res.reason).toBe('not_editable');
        }
      }

      const missingTarget = revalidateReviewDraft(makeDraft({ baseVersion: 2 }), {
        targetDeadline: null,
        expectedDeadlineId: 'dl-1',
        selectableMatters,
        canReadDocuments: true,
        now: NOW,
      });
      expect(missingTarget.status).toBe('conflict');
      if (missingTarget.status === 'conflict') {
        expect(missingTarget.reason).toBe('not_editable');
      }
    });

    it('returns none for TTL expiry, isReadOnly, or wrong deadlineId', () => {
      const expired = revalidateReviewDraft(
        makeDraft({ savedAt: NOW - EDITABLE_DRAFT_TTL_MS }),
        {
          targetDeadline: makeDeadline(),
          expectedDeadlineId: 'dl-1',
          selectableMatters,
          canReadDocuments: true,
          now: NOW,
        },
      );
      expect(expired).toEqual({ status: 'none' });

      const readOnly = revalidateReviewDraft(makeDraft(), {
        targetDeadline: makeDeadline(),
        expectedDeadlineId: 'dl-1',
        selectableMatters,
        canReadDocuments: true,
        isReadOnly: true,
        now: NOW,
      });
      expect(readOnly).toEqual({ status: 'none' });

      const wrongId = revalidateReviewDraft(makeDraft({ deadlineId: 'dl-other' }), {
        targetDeadline: makeDeadline({ id: 'dl-1' }),
        expectedDeadlineId: 'dl-1',
        selectableMatters,
        canReadDocuments: true,
        now: NOW,
      });
      expect(wrongId).toEqual({ status: 'none' });
    });
  });

  describe('revalidateCreateDraft', () => {
    it('sanitizes matter/proceeding/sourceDocumentId and resets baseVersion to null', () => {
      const draft = makeDraft({
        deadlineId: null,
        baseVersion: 99,
        tab: 'DRAFT',
        matterId: 'matter-1',
        proceedingId: 'proc-3', // invalid for matter-1
        sourceDocumentId: 'doc-1',
      });

      const res = revalidateCreateDraft(draft, {
        tab: 'DRAFT',
        selectableMatters,
        canReadDocuments: false,
        now: NOW,
      });

      expect(res).not.toBeNull();
      expect(res?.baseVersion).toBeNull();
      expect(res?.matterId).toBe('matter-1');
      expect(res?.proceedingId).toBe('');
      expect(res?.sourceDocumentId).toBe('');
    });

    it('honors lockedMatterId and lockedMatterProceedings and rejects expired/readOnly/tab-mismatch drafts', () => {
      const validLocked = revalidateCreateDraft(
        makeDraft({
          deadlineId: null,
          tab: 'DRAFT',
          matterId: 'matter-2',
          proceedingId: 'proc-locked',
        }),
        {
          tab: 'DRAFT',
          lockedMatterId: 'matter-1',
          lockedMatterProceedings: [{ id: 'proc-locked' }],
          selectableMatters,
          canReadDocuments: true,
          now: NOW,
        },
      );
      expect(validLocked?.matterId).toBe('matter-1');
      expect(validLocked?.proceedingId).toBe('proc-locked');
      expect(validLocked?.sourceDocumentId).toBe('doc-1');

      expect(
        revalidateCreateDraft(makeDraft({ deadlineId: null, tab: 'DRAFT' }), {
          tab: 'CONFIRMED',
          selectableMatters,
          canReadDocuments: true,
          now: NOW,
        }),
      ).toBeNull();

      expect(
        revalidateCreateDraft(
          makeDraft({ deadlineId: null, savedAt: NOW - EDITABLE_DRAFT_TTL_MS - 1 }),
          {
            tab: 'DRAFT',
            selectableMatters,
            canReadDocuments: true,
            now: NOW,
          },
        ),
      ).toBeNull();

      expect(
        revalidateCreateDraft(makeDraft({ deadlineId: null }), {
          tab: 'DRAFT',
          selectableMatters,
          canReadDocuments: true,
          isReadOnly: true,
          now: NOW,
        }),
      ).toBeNull();
    });
  });
});
