'use client';

import React, { useEffect, useState, useRef } from 'react';
import { useIsomorphicLayoutEffect } from '@/lib/use-isomorphic-layout-effect';
import { useRouter } from 'next/navigation';
import { savePowerOfAttorneyAction } from '@/modules/parties/actions';
import { GuardedLink as Link, useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { isUncertainMutationOutcome } from '@/components/productivity/productivity-ui-types';
import { ConfirmModal } from '@/components/confirm-modal';
import { DOCUMENT_TYPE_LABELS_AR } from '@/modules/documents/document-types';
import {
  getLinkableDocumentScanBadgeClass,
  shouldShowEverydayScanAlert,
} from '@/components/documents/document-ui-helpers';
import {
  LinkableDocumentSummary,
  PoAType,
  PoAReviewStatus,
  PoASummaryDTO,
  SavePowerOfAttorneyInput,
} from '@/modules/parties/types';
import {
  POA_TYPE_LABELS,
  POA_REVIEW_STATUS_CONFIG,
  formatCairoDateOnly,
} from './party-types';

interface PoaSectionProps {
  ownerId: string;
  partyId: string;
  initialPoas: PoASummaryDTO[];
  canReadDocuments?: boolean;
  availableDocuments?: LinkableDocumentSummary[];
  documentsLoadError?: string;
  readOnly?: boolean;
}

interface PoaDraft {
  editing: Pick<PoASummaryDTO, 'id' | 'version' | 'linkedDocument'> | null;
  poaNumberText: string;
  poaYearLabel: string;
  notarizationOffice: string;
  poaType: PoAType;
  issueDate: string;
  documentId: string;
  humanReviewStatus: PoAReviewStatus;
  notes: string;
  pending: SavePowerOfAttorneyInput | null;
}

export function PoaSection({
  ownerId,
  partyId,
  initialPoas,
  canReadDocuments = false,
  availableDocuments = [],
  documentsLoadError,
  readOnly = false,
}: PoaSectionProps) {
  const router = useRouter();
  const draft = useFormDraft<PoaDraft>(ownerId, `/parties/${partyId}`);
  const restored = readOnly ? undefined : draft.restored;
  const [poas, setPoas] = useState<PoASummaryDTO[]>(initialPoas);
  const prevInitialPoasRef = useRef(initialPoas);
  useEffect(() => {
    if (prevInitialPoasRef.current !== initialPoas) {
      prevInitialPoasRef.current = initialPoas;
      setPoas(initialPoas);
    }
  }, [initialPoas]);
  const [isFormOpen, setIsFormOpen] = useState(Boolean(restored));
  const [isDirty, setIsDirty] = useState(Boolean(restored));
  const [editing, setEditing] = useState<PoaDraft['editing']>(restored?.editing ?? null);

  // Form inputs
  const [poaNumberText, setPoaNumberText] = useState(restored?.poaNumberText ?? '');
  const [poaYearLabel, setPoaYearLabel] = useState(restored?.poaYearLabel ?? '');
  const [notarizationOffice, setNotarizationOffice] = useState(restored?.notarizationOffice ?? '');
  const [poaType, setPoaType] = useState<PoAType>(restored?.poaType ?? 'LITIGATION');
  const [issueDate, setIssueDate] = useState(restored?.issueDate ?? '');
  const [documentId, setDocumentId] = useState(restored?.documentId ?? '');
  const [humanReviewStatus, setHumanReviewStatus] = useState<PoAReviewStatus>(restored?.humanReviewStatus ?? 'UNREVIEWED');
  const [notes, setNotes] = useState(restored?.notes ?? '');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<'poaNumberText' | 'poaYearLabel' | 'notarizationOffice' | null>(null);
  const [hasConcurrencyConflict, setHasConcurrencyConflict] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  const savingRef = useRef(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const [pending, setPending] = useState<SavePowerOfAttorneyInput | null>(restored?.pending ?? null);
  const fields = { editing, poaNumberText, poaYearLabel, notarizationOffice, poaType, issueDate, documentId, humanReviewStatus, notes };
  useIsomorphicLayoutEffect(() => {
    if (readOnly || !draft.isCurrent()) return;
    if (isFormOpen && (isDirty || pending)) draft.keep({ ...fields, pending });
    else draft.clear();
  });
  useLeaveGuard(!readOnly && isFormOpen && (isDirty || Boolean(pending)), !readOnly && isSubmitting);

  const getIdempotencyKey = (): string => {
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `poa-idemp-${Date.now()}`;
    }
    return idempotencyKeyRef.current;
  };

  const openForm = (record: PoASummaryDTO | null) => {
    setEditing(record ? { id: record.id, version: record.version, linkedDocument: record.linkedDocument } : null);
    setIsDirty(false);
    setPoaNumberText(record?.poaNumberText ?? '');
    setPoaYearLabel(
      record?.poaYearLabel ??
        new Intl.DateTimeFormat('en', {
          year: 'numeric',
          timeZone: 'Africa/Cairo',
          calendar: 'gregory',
          numberingSystem: 'latn',
        }).format()
    );
    setNotarizationOffice(record?.notarizationOffice ?? '');
    setPoaType(record?.poaType ?? 'LITIGATION');
    setIssueDate(record?.issueDate ?? '');
    setDocumentId(record?.documentId ?? '');
    setHumanReviewStatus(record?.humanReviewStatus ?? 'UNREVIEWED');
    setNotes(record?.notes ?? '');
    setError(null);
    setErrorField(null);
    setHasConcurrencyConflict(false);
    setSessionExpired(false);
    idempotencyKeyRef.current = null;
    setPending(null);
    setIsFormOpen(true);
  };

  const resetAndCloseForm = () => {
    setEditing(null);
    setIsDirty(false);
    setPoaNumberText('');
    setPoaYearLabel('');
    setNotarizationOffice('');
    setPoaType('LITIGATION');
    setIssueDate('');
    setDocumentId('');
    setHumanReviewStatus('UNREVIEWED');
    setNotes('');
    setError(null);
    setErrorField(null);
    setHasConcurrencyConflict(false);
    setSessionExpired(false);
    setShowDiscardConfirm(false);
    idempotencyKeyRef.current = null;
    setPending(null);
    setIsFormOpen(false);
    draft.clear();
  };

  const closeForm = () => {
    if (isSubmitting || pending) return;
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    resetAndCloseForm();
  };

  const handleStartNewRequest = () => {
    if (isSubmitting) return;
    idempotencyKeyRef.current = null;
    setPending(null);
    draft.clear();
    setError(null);
    setErrorField(null);
    setHasConcurrencyConflict(false);
    setSessionExpired(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current || isSubmitting || !draft.isCurrent()) return;
    setError(null);
    setErrorField(null);
    setHasConcurrencyConflict(false);
    setSessionExpired(false);

    if (!poaNumberText.trim()) {
      setError('رقم التوكيل مطلوب.');
      setErrorField('poaNumberText');
      document.getElementById('poaNumberText')?.focus();
      return;
    }

    if (!poaYearLabel.trim()) {
      setError('سنة التوكيل مطلوبة.');
      setErrorField('poaYearLabel');
      document.getElementById('poaYearLabel')?.focus();
      return;
    }

    if (!notarizationOffice.trim()) {
      setError('مكتب التوثيق (الشهر العقاري) مطلوب.');
      setErrorField('notarizationOffice');
      document.getElementById('notarizationOffice')?.focus();
      return;
    }

    savingRef.current = true;
    setIsSubmitting(true);

    const payload: SavePowerOfAttorneyInput = pending ?? {
      partyId,
      ...(editing ? { id: editing.id, expectedVersion: editing.version } : {}),
      ...(canReadDocuments ? { documentId: documentId || null } : {}),
      poaNumberText: poaNumberText.trim(),
      poaYearLabel: poaYearLabel.trim(),
      notarizationOffice: notarizationOffice.trim(),
      poaType,
      issueDate: issueDate ? issueDate : null,
      humanReviewStatus,
      notes: notes.trim() || null,
      idempotencyKey: getIdempotencyKey(),
    };
    setPending(payload);
    draft.keep({ ...fields, pending: payload });

    try {
      const result = await savePowerOfAttorneyAction(payload);

      if (result.success || (!isAuthRecoveryCode(result.code) && !isUncertainMutationOutcome(result.code))) {
        draft.clear();
      }

      if (!draft.isCurrent()) {
        return;
      }

      if (!result.success) {
        if (isAuthRecoveryCode(result.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setPending(payload);
          setSessionExpired(true);
          setError('انتهت صلاحية الجلسة أو يلزم استكمال التحقق. يرجى تسجيل الدخول في نافذة جديدة ثم إعادة محاولة الحفظ الأصلي.');
        } else if (result.code === 'CONCURRENCY_CONFLICT') {
          setHasConcurrencyConflict(true);
          setError(result.error || 'تم تعديل بيانات التوكيل من جلسة أخرى. يرجى تحديث الصفحة.');
          setPending(null);
          idempotencyKeyRef.current = null;
        } else {
          setError(result.error || 'تعذر حفظ التوكيل.');
          if (isUncertainMutationOutcome(result.code)) {
            setPending(payload);
          } else {
            setPending(null);
            idempotencyKeyRef.current = null;
          }
        }
        return;
      }

      setSessionExpired(false);

      setPoas((prev) => {
        if (prev.some((record) => record.id === result.data.id)) {
          return prev.map((record) => record.id === result.data.id ? result.data : record);
        }
        return [result.data, ...prev];
      });
      setPending(null);
      draft.clear();

      // Reset form and clear idempotency key
      setEditing(null);
      setIsDirty(false);
      setPoaNumberText('');
      setNotarizationOffice('');
      setPoaType('LITIGATION');
      setNotes('');
      setIssueDate('');
      setDocumentId('');
      setHumanReviewStatus('UNREVIEWED');
      setIsFormOpen(false);
      idempotencyKeyRef.current = null;
      router.refresh();
    } catch {
      setPending(payload);
      setError('تعذر تأكيد الحفظ. أعد المحاولة بنفس البيانات.');
    } finally {
      savingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const isPreservedDocExcluded =
    Boolean(editing?.linkedDocument) &&
    !documentsLoadError &&
    !availableDocuments.some((doc) => doc.id === editing?.linkedDocument?.id);

  const selectableDocuments =
    editing?.linkedDocument && !availableDocuments.some((doc) => doc.id === editing.linkedDocument?.id)
      ? [editing.linkedDocument, ...availableDocuments]
      : availableDocuments;

  return (
    <section
      aria-labelledby="poa-heading"
      data-testid="poa-section"
      className="bg-white rounded-[9px] border border-[#E1E5DF] p-5 sm:p-6 space-y-4 shadow-xs"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-[#E8F2ED]">
        <div>
          <h2 id="poa-heading" className="text-lg font-bold text-[#182E2A]">
            سجلات التوكيلات الرسمية
          </h2>
          <p className="text-xs text-[#586B65] mt-0.5">
            توثيق أرقام وسنوات ومكاتب الشهر العقاري وحالات المراجعة البشرية المعتمدة
          </p>
        </div>

        {!readOnly && (
          <button
            type="button"
            data-testid="add-poa-button"
            onClick={() => (isFormOpen ? closeForm() : openForm(null))}
            disabled={isSubmitting || !!pending}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#E8F2ED] hover:bg-[#E1E5DF] text-[#15594B] rounded-[9px] transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
          >
            <span>{isFormOpen ? 'إلغاء' : '＋ إضافة توكيل رسمي'}</span>
          </button>
        )}
      </div>

      {/* Add POA Form */}
      {!readOnly && isFormOpen && (
        <form
          onSubmit={handleSubmit}
          noValidate
          onChange={() => setIsDirty(true)}
          data-testid="add-poa-form"
          className="p-4 bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF] space-y-4"
        >
          <h3 className="text-sm font-bold text-[#182E2A]">{editing ? 'تعديل بيانات التوكيل ومراجعته' : 'تسجيل توكيل رسمي جديد'}</h3>

          <fieldset disabled={isSubmitting || !!pending} className="min-w-0 space-y-4">
          {error && (
            <div
              id="poa-form-error"
              role="alert"
              data-testid="poa-form-error"
              className="p-2.5 bg-red-50 border border-red-200 rounded text-xs text-[#A4262C] space-y-2"
            >
              <div>{error}</div>
              {hasConcurrencyConflict && (
                <button
                  type="button"
                  onClick={() => {
                    resetAndCloseForm();
                    router.refresh();
                  }}
                  className="px-3 py-1.5 bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold rounded min-h-[44px]"
                >
                  تحديث القائمة لأحدث نسخة
                </button>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="poaNumberText" className="block text-xs font-semibold text-[#182E2A] mb-1">
                رقم التوكيل (مع الأصفار) <span className="text-red-600">*</span>
              </label>
              <input
                id="poaNumberText"
                data-testid="poa-number-input"
                type="text"
                required
                value={poaNumberText}
                onChange={(e) => {
                  setPoaNumberText(e.target.value);
                  if (errorField === 'poaNumberText') setErrorField(null);
                }}
                aria-invalid={errorField === 'poaNumberText'}
                aria-describedby={errorField === 'poaNumberText' ? 'poa-form-error' : undefined}
                placeholder="0045"
                dir="ltr"
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px] text-right font-mono"
              />
            </div>

            <div>
              <label htmlFor="poaYearLabel" className="block text-xs font-semibold text-[#182E2A] mb-1">
                سنة التوكيل <span className="text-red-600">*</span>
              </label>
              <input
                id="poaYearLabel"
                data-testid="poa-year-input"
                type="text"
                required
                value={poaYearLabel}
                onChange={(e) => {
                  setPoaYearLabel(e.target.value);
                  if (errorField === 'poaYearLabel') setErrorField(null);
                }}
                aria-invalid={errorField === 'poaYearLabel'}
                aria-describedby={errorField === 'poaYearLabel' ? 'poa-form-error' : undefined}
                placeholder="2026"
                dir="ltr"
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px] text-right font-mono"
              />
            </div>

            <div>
              <label htmlFor="poaType" className="block text-xs font-semibold text-[#182E2A] mb-1">
                نوع التوكيل <span className="text-red-600">*</span>
              </label>
              <select
                id="poaType"
                data-testid="poa-type-select"
                value={poaType}
                onChange={(e) => setPoaType(e.target.value as PoAType)}
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                <option value="GENERAL">{POA_TYPE_LABELS.GENERAL}</option>
                <option value="SPECIAL">{POA_TYPE_LABELS.SPECIAL}</option>
                <option value="LITIGATION">{POA_TYPE_LABELS.LITIGATION}</option>
                <option value="COMMERCIAL">{POA_TYPE_LABELS.COMMERCIAL}</option>
                <option value="OTHER">{POA_TYPE_LABELS.OTHER}</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label htmlFor="notarizationOffice" className="block text-xs font-semibold text-[#182E2A] mb-1">
                مكتب التوثيق (الشهر العقاري) <span className="text-red-600">*</span>
              </label>
              <input
                id="notarizationOffice"
                data-testid="poa-office-input"
                type="text"
                required
                value={notarizationOffice}
                onChange={(e) => {
                  setNotarizationOffice(e.target.value);
                  if (errorField === 'notarizationOffice') setErrorField(null);
                }}
                aria-invalid={errorField === 'notarizationOffice'}
                aria-describedby={errorField === 'notarizationOffice' ? 'poa-form-error' : undefined}
                placeholder="مثال: مكتب توثيق الأهرام النموذجي"
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
            </div>

            <div>
              <label htmlFor="issueDate" className="block text-xs font-semibold text-[#182E2A] mb-1">
                تاريخ الإصدار (اختياري)
              </label>
              <input
                id="issueDate"
                data-testid="poa-date-input"
                type="date"
                dir="ltr"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="humanReviewStatus" className="block text-xs font-semibold text-[#182E2A] mb-1">
                حالة الفحص والمراجعة البشرية <span className="text-red-600">*</span>
              </label>
              <select
                id="humanReviewStatus"
                data-testid="poa-status-select"
                value={humanReviewStatus}
                onChange={(e) => setHumanReviewStatus(e.target.value as PoAReviewStatus)}
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                <option value="UNREVIEWED">{POA_REVIEW_STATUS_CONFIG.UNREVIEWED.label}</option>
                <option value="VALID">{POA_REVIEW_STATUS_CONFIG.VALID.label}</option>
                <option value="EXPIRED">{POA_REVIEW_STATUS_CONFIG.EXPIRED.label}</option>
                <option value="REVOKED">{POA_REVIEW_STATUS_CONFIG.REVOKED.label}</option>
                <option value="DEFECTIVE">{POA_REVIEW_STATUS_CONFIG.DEFECTIVE.label}</option>
              </select>
              <p className="text-[11px] text-[#586B65] mt-1">
                {POA_REVIEW_STATUS_CONFIG[humanReviewStatus].description}
              </p>
            </div>

            <div>
              <label htmlFor="poaNotes" className="block text-xs font-semibold text-[#182E2A] mb-1">
                ملاحظات حول التوكيل (اختياري)
              </label>
              <input
                id="poaNotes"
                data-testid="poa-notes-input"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="حدود الوكالة، أية شروط خاصة، رقم الحفظ..."
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              />
            </div>
          </div>

          {canReadDocuments && (
            <div>
              <label htmlFor="poaDocumentId" className="block text-xs font-semibold text-[#182E2A] mb-1">
                مستند التوكيل المرفوع (اختياري)
              </label>
              <select
                id="poaDocumentId"
                data-testid="poa-document-select"
                value={documentId}
                onChange={(e) => setDocumentId(e.target.value)}
                className="w-full px-3 py-2 rounded-[9px] border border-[#A7B9C1] text-base sm:text-sm bg-white text-[#182E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
              >
                <option value="">بدون ربط بمستند مرفوع (اختياري)</option>
                {selectableDocuments.map((doc) => {
                  const isArchivedPreserved =
                    isPreservedDocExcluded && doc.id === editing?.linkedDocument?.id;
                  return (
                    <option key={doc.id} value={doc.id}>
                      {doc.title} — {DOCUMENT_TYPE_LABELS_AR[doc.documentType]}
                      {isArchivedPreserved ? ' (مؤرشف)' : ''}
                    </option>
                  );
                })}
              </select>
              {documentsLoadError && (
                <div
                  role="alert"
                  data-testid="poa-documents-load-error"
                  className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-red-200 bg-red-50 px-3 py-2 text-xs text-[#A4262C]"
                >
                  <span>{documentsLoadError}</span>
                  <button
                    type="button"
                    onClick={() => router.refresh()}
                    className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-semibold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    إعادة المحاولة
                  </button>
                </div>
              )}
              <p className="text-[11px] text-[#586B65] mt-1">
                يرفق المستند الجاهز كمرجع للتوكيل فقط؛ وتظل حالة الفحص والمراجعة البشرية مستقلة ولا تتغير تلقائياً.
              </p>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-[#E1E5DF]">
            <button
              type="button"
              disabled={isSubmitting || !!pending}
              onClick={closeForm}
              className="px-4 py-2 text-xs font-medium text-[#586B65] hover:bg-slate-200 rounded min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              data-testid="save-poa-button"
              disabled={isSubmitting || hasConcurrencyConflict}
              className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white text-xs font-bold rounded min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
            >
              {isSubmitting ? 'جارٍ الحفظ...' : editing ? 'حفظ التعديلات' : 'حفظ بيانات التوكيل'}
            </button>
          </div>
          </fieldset>
          {pending && !isSubmitting && (
            <div className="flex flex-wrap items-center gap-3">
              {sessionExpired && (
                <a
                  href="/login"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="poa-session-login-link"
                  className="min-h-[44px] inline-flex items-center px-3 py-2 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] hover:bg-[#114252] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                >
                  فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
                </a>
              )}
              <button
                type="submit"
                className="min-h-[44px] px-3 font-semibold text-[#15594B] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                إعادة محاولة الحفظ
              </button>
              <button
                type="button"
                onClick={handleStartNewRequest}
                data-testid="poa-start-new-button"
                className="min-h-[44px] px-3 bg-white border border-[#E1E5DF] text-[#182E2A] text-xs font-semibold rounded-[9px] hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                بدء طلب جديد
              </button>
            </div>
          )}
        </form>
      )}

      {/* POAs List */}
      <div data-testid="poa-list" className="space-y-3 pt-1">
        {poas.length === 0 ? (
          <p className="text-xs text-[#586B65] text-center py-6 bg-[#F9FBFC] rounded border border-dashed border-[#E1E5DF]">
            لا توجد توكيلات رسمية مسجلة لهذا الطرف حتى الآن.
          </p>
        ) : (
          poas.map((poa) => {
            const statusConfig = POA_REVIEW_STATUS_CONFIG[poa.humanReviewStatus];
            return (
              <article
                key={poa.id}
                data-testid="poa-item"
                className="p-4 bg-[#F9FBFC] hover:bg-[#F7F8F5] rounded-[9px] border border-[#E1E5DF] space-y-2 transition-colors"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-sm text-[#182E2A]">
                        توكيل رقم <bdi dir="ltr" className="font-mono">{poa.poaNumberText}</bdi> لسنة{' '}
                        <bdi dir="ltr" className="font-mono">{poa.poaYearLabel}</bdi>
                      </span>
                      <span className="text-xs text-[#586B65]">({POA_TYPE_LABELS[poa.poaType]})</span>
                    </div>

                    <div className="text-xs text-[#586B65] mt-1">
                      <span>مكتب التوثيق: </span>
                      <span className="font-medium text-[#182E2A]">{poa.notarizationOffice}</span>
                      {poa.issueDate && (
                        <span className="ms-3">
                          تاريخ الإصدار: {formatCairoDateOnly(poa.issueDate)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div>
                    <span
                      data-testid="poa-review-status-badge"
                      className={`inline-block px-2.5 py-1 rounded text-xs font-bold border ${statusConfig.badgeClass}`}
                    >
                      {statusConfig.label}
                    </span>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => openForm(poa)}
                        disabled={isFormOpen}
                        className="ms-2 min-h-[44px] px-2 text-sm font-semibold text-[#15594B] rounded-[9px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                      >
                        تعديل التوكيل
                      </button>
                    )}
                  </div>
                </div>

                {canReadDocuments && poa.documentId && (
                  <div className="pt-1 border-t border-[#E8F2ED] flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-[#586B65]">مستند التوكيل:</span>
                    <Link
                      href={`/documents/${poa.documentId}`}
                      data-testid={`poa-linked-document-${poa.id}`}
                      className="inline-flex flex-wrap items-center gap-2 px-2.5 py-1.5 rounded-[9px] bg-white border border-[#E1E5DF] text-[#15594B] hover:bg-[#E8F2ED] font-semibold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                    >
                      <bdi className="[overflow-wrap:anywhere]">
                        {poa.linkedDocument?.title ?? 'عرض المستند المرتبط'}
                      </bdi>
                      {poa.linkedDocument?.scanStatusLabel &&
                        shouldShowEverydayScanAlert(poa.linkedDocument.scanStatus) && (
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-[9px] text-[11px] font-semibold border ${getLinkableDocumentScanBadgeClass(poa.linkedDocument)}`}
                          >
                            {poa.linkedDocument.scanStatusLabel}
                          </span>
                        )}
                    </Link>
                  </div>
                )}

                {poa.notes && (
                  <p className="text-xs text-[#586B65] pt-1 border-t border-[#E8F2ED] leading-relaxed">
                    ملاحظات: {poa.notes}
                  </p>
                )}
              </article>
            );
          })
        )}
      </div>

      <ConfirmModal
        isOpen={showDiscardConfirm}
        title="تجاهل تغييرات التوكيل"
        message="لديك تغييرات غير محفوظة على التوكيل. هل تريد الإغلاق وفقدانها؟"
        confirmLabel="تجاهل وإغلاق"
        cancelLabel="متابعة التحرير"
        tone="danger"
        onConfirm={resetAndCloseForm}
        onCancel={() => setShowDiscardConfirm(false)}
      />
    </section>
  );
}
