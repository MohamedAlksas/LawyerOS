'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import { ConfirmModal } from '@/components/confirm-modal';
import { useFormDraft, useLeaveGuard } from '@/components/navigation-guard';
import { generateClientRequestId, isAuthRecoveryCode } from '@/components/matters/matter-ui-types';
import { isUncertainMutationOutcome } from '@/components/productivity/productivity-ui-types';
import { checkPartyDuplicatesAction, savePartyAction } from '@/modules/parties/actions';
import type {
  DuplicateWarningDTO,
  IdentificationType,
  PartyKind,
  SavePartyInput,
} from '@/modules/parties/types';
import { IDENTIFICATION_TYPE_LABELS } from './party-types';
import { inlinePartyDraftScope, validatePartyFormFields } from './party-form-validation';

export type InlinePartyRoleContext = 'CLIENT' | 'OPPONENT' | 'OTHER';
export type InlinePartyFormContext = 'matter-new' | 'matter-detail';

export interface InlinePartySelectedValue {
  id: string;
  name: string;
  primaryPhone: string | null;
}

export interface InlinePartyCreateDialogProps {
  isOpen: boolean;
  ownerId: string;
  matterId?: string | null;
  roleContext: InlinePartyRoleContext;
  formContext: InlinePartyFormContext;
  initialName?: string;
  instanceToken: string | number;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  shouldRestoreFocusRef?: React.RefObject<boolean>;
  onClose: () => void;
  onPartySelected: (party: InlinePartySelectedValue, source: 'created' | 'existing') => void;
}

const ROLE_COPY: Record<
  InlinePartyRoleContext,
  { title: string; submitLabel: string; description: string }
> = {
  CLIENT: {
    title: 'إضافة موكل جديد',
    submitLabel: 'حفظ واختيار الموكل',
    description:
      'يُحفظ الطرف في دليل الأطراف وتُربط صفته بهذا الملف فقط. لو ألغيت فتح الملف يظل الطرف محفوظاً في دليل الأطراف.',
  },
  OPPONENT: {
    title: 'إضافة خصم جديد',
    submitLabel: 'حفظ واختيار الخصم',
    description:
      'يُحفظ الطرف في دليل الأطراف وتُربط صفته بهذا الملف فقط. لو ألغيت فتح الملف يظل الطرف محفوظاً في دليل الأطراف.',
  },
  OTHER: {
    title: 'إضافة طرف جديد',
    submitLabel: 'حفظ واختيار الطرف',
    description:
      'يُحفظ الطرف في دليل الأطراف وتُربط صفته بهذا الملف فقط. لو ألغيت فتح الملف يظل الطرف محفوظاً في دليل الأطراف.',
  },
};

const MATCH_TYPE_LABELS: Record<DuplicateWarningDTO['matchType'], string> = {
  BOTH: 'تطابق بالاسم والهاتف',
  NAME: 'تطابق بالاسم',
  PHONE: 'تطابق برقم الهاتف',
};

const OPTIONAL_FIELD_KEYS = new Set([
  'additionalPhones',
  'email',
  'address',
  'notes',
  'identity',
  'identityNumber',
  'identity.number',
  'identity.identificationType',
]);

function blankIdentityForDraft(payload: SavePartyInput): SavePartyInput {
  if (!payload.identity) return payload;
  return {
    ...payload,
    identity: {
      identificationType: payload.identity.identificationType,
      number: '',
    },
  };
}

export function InlinePartyCreateDialog({
  isOpen,
  ownerId,
  matterId,
  roleContext,
  formContext,
  initialName = '',
  instanceToken,
  returnFocusRef,
  shouldRestoreFocusRef,
  onClose,
  onPartySelected,
}: InlinePartyCreateDialogProps) {
  const pathname = usePathname();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descId = `${baseId}-desc`;
  const optionalSectionId = `${baseId}-optional`;
  const nameInputId = `${baseId}-name`;
  const primaryPhoneId = `${baseId}-primary-phone`;
  const additionalPhonesId = `${baseId}-additional-phones`;
  const emailId = `${baseId}-email`;
  const addressId = `${baseId}-address`;
  const notesId = `${baseId}-notes`;
  const identityTypeId = `${baseId}-identity-type`;
  const identityNumberId = `${baseId}-identity-number`;
  const pendingIdentityNumberId = `${baseId}-pending-identity-number`;

  const draftScope = inlinePartyDraftScope(formContext, roleContext, matterId);
  const activePathname = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : draftScope);
  const draft = useFormDraft<SavePartyInput>(`${ownerId}:inline-party-create`, draftScope, {
    activePathname,
    instanceToken,
  });

  const restored = draft.restored;
  const trimmedInitialName = initialName.trim();

  const [pending, setPending] = useState<SavePartyInput | null>(() => restored ?? null);
  const [kind, setKind] = useState<PartyKind>(() => restored?.kind ?? 'PERSON');
  const [name, setName] = useState(() => restored?.name ?? trimmedInitialName);
  const [primaryPhone, setPrimaryPhone] = useState(() => restored?.primaryPhone ?? '');
  const [additionalPhonesText, setAdditionalPhonesText] = useState(
    () => restored?.additionalPhones?.join(', ') ?? ''
  );
  const [email, setEmail] = useState(() => restored?.email ?? '');
  const [address, setAddress] = useState(() => restored?.address ?? '');
  const [notes, setNotes] = useState(() => restored?.notes ?? '');
  const [hasIdentity, setHasIdentity] = useState(() => Boolean(restored?.identity));
  const [identificationType, setIdentificationType] = useState<IdentificationType>(
    () => restored?.identity?.identificationType ?? 'NATIONAL_ID'
  );
  const [identityNumber, setIdentityNumber] = useState('');
  const [showOptional, setShowOptional] = useState(() =>
    Boolean(
      restored?.additionalPhones?.length ||
        restored?.email ||
        restored?.address ||
        restored?.notes ||
        restored?.identity
    )
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [duplicateCheckError, setDuplicateCheckError] = useState<string | null>(null);
  const [duplicateWarnings, setDuplicateWarnings] = useState<DuplicateWarningDTO[]>([]);
  const [acknowledgedDuplicates, setAcknowledgedDuplicates] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'discard' | 'reset-pending' | null>(null);
  const [alertFocusSeq, setAlertFocusSeq] = useState(0);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const duplicateBannerRef = useRef<HTMLDivElement>(null);
  const savingRef = useRef(false);
  const closedOnceRef = useRef(false);
  const dupGenRef = useRef(0);
  const confirmDiscardShouldRestoreRef = useRef(true);

  useEffect(() => {
    if (alertFocusSeq === 0) return;
    const frameId = requestAnimationFrame(() => {
      errorSummaryRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [alertFocusSeq]);

  useEffect(() => {
    return () => {
      dupGenRef.current += 1;
    };
  }, []);

  const roleCopy = ROLE_COPY[roleContext];
  const needsIdentityReentry = Boolean(pending?.identity && !pending.identity.number.trim());
  const identityNumberError = fieldErrors.identityNumber ?? fieldErrors['identity.number'];
  const additionalPhonesError =
    fieldErrors.additionalPhones ??
    Object.entries(fieldErrors).find(([key]) => key.startsWith('additionalPhones.'))?.[1];

  const hasUserEdits = Boolean(
    kind !== 'PERSON' ||
      name.trim() !== trimmedInitialName ||
      primaryPhone.trim() ||
      additionalPhonesText.trim() ||
      email.trim() ||
      address.trim() ||
      notes.trim() ||
      hasIdentity ||
      pending
  );

  useLeaveGuard(isOpen && (hasUserEdits || Boolean(pending)), isSubmitting);

  const closeOnce = () => {
    if (closedOnceRef.current) return;
    closedOnceRef.current = true;
    dupGenRef.current += 1;
    onClose();
  };

  const clearMatchingDraft = (keyToMatch: string | undefined, targetKey?: string) => {
    if (!keyToMatch) return;
    draft.clearIfMatch((saved) => saved?.idempotencyKey === keyToMatch, targetKey);
  };

  const handleRequestClose = () => {
    if (isSubmitting) return;
    if (hasUserEdits) {
      confirmDiscardShouldRestoreRef.current = true;
      setConfirmAction('discard');
      return;
    }
    closeOnce();
  };

  const focusFieldOrSummary = (errors: Record<string, string>) => {
    const keys = Object.keys(errors);
    const needsExpand = keys.some((k) => OPTIONAL_FIELD_KEYS.has(k) || k.startsWith('additionalPhones.'));
    if (needsExpand) {
      setShowOptional(true);
    }
    const idMap: Record<string, string> = {
      name: nameInputId,
      primaryPhone: primaryPhoneId,
      additionalPhones: additionalPhonesId,
      email: emailId,
      address: addressId,
      notes: notesId,
      identityNumber: pending ? pendingIdentityNumberId : identityNumberId,
      'identity.number': pending ? pendingIdentityNumberId : identityNumberId,
    };
    const focusTarget = () => {
      const firstKey = keys[0];
      const resolvedId =
        firstKey && firstKey.startsWith('additionalPhones.')
          ? additionalPhonesId
          : firstKey
            ? idMap[firstKey]
            : undefined;
      const target = (resolvedId ? document.getElementById(resolvedId) : null) ?? errorSummaryRef.current;
      target?.focus();
    };
    if (needsExpand) {
      requestAnimationFrame(() => requestAnimationFrame(focusTarget));
    } else {
      requestAnimationFrame(focusTarget);
    }
  };

  const clearFieldError = (...keys: string[]) => {
    setFieldErrors((prev) => {
      if (!keys.some((k) => k in prev || (k === 'additionalPhones' && Object.keys(prev).some((pk) => pk.startsWith('additionalPhones.'))))) {
        return prev;
      }
      const next = { ...prev };
      for (const k of keys) {
        delete next[k];
        if (k === 'additionalPhones') {
          for (const pk of Object.keys(next)) {
            if (pk.startsWith('additionalPhones.')) delete next[pk];
          }
        }
      }
      return next;
    });
  };

  const handleStartNewRequest = () => {
    if (isSubmitting) return;
    if (pending) {
      confirmDiscardShouldRestoreRef.current = true;
      setConfirmAction('reset-pending');
      return;
    }
    clearMatchingDraft(undefined, draft.key);
    setSessionExpired(false);
    setGeneralError(null);
    setDuplicateCheckError(null);
    setFieldErrors({});
  };

  const runDuplicateCheck = async (): Promise<'none' | 'warnings' | 'error'> => {
    const gen = ++dupGenRef.current;
    const guard = draft.captureGuard();
    setDuplicateCheckError(null);
    setGeneralError(null);
    setSessionExpired(false);
    savingRef.current = true;
    setIsSubmitting(true);
    try {
      const dupRes = await checkPartyDuplicatesAction(name.trim(), primaryPhone.trim() || null);
      if (gen !== dupGenRef.current || !draft.isGuardCurrent(guard)) {
        return 'error';
      }
      if (!dupRes.success) {
        if (isAuthRecoveryCode(dupRes.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setSessionExpired(true);
          setDuplicateCheckError(
            'انتهت صلاحية الجلسة أو يلزم استكمال التحقق قبل فحص الأطراف المشابهة. سجّل الدخول في نافذة جديدة ثم أعد المحاولة.'
          );
        } else if (dupRes.code === 'FORBIDDEN') {
          setDuplicateCheckError('ليس لديك صلاحية البحث أو فحص التكرار في دليل الأطراف.');
        } else {
          setDuplicateCheckError(
            dupRes.error || 'تعذر التحقق من وجود أطراف مشابهة حالياً. أعد المحاولة قبل الحفظ.'
          );
        }
        requestAnimationFrame(() => errorSummaryRef.current?.focus());
        return 'error';
      }
      if (dupRes.data.length > 0) {
        setDuplicateWarnings(dupRes.data);
        requestAnimationFrame(() => duplicateBannerRef.current?.focus());
        return 'warnings';
      }
      return 'none';
    } catch {
      if (gen !== dupGenRef.current || !draft.isGuardCurrent(guard)) {
        return 'error';
      }
      setDuplicateCheckError(
        'تعذر الاتصال بالخادم لفحص الأطراف المشابهة. لم يتم الحفظ بعد — اضغط «إعادة فحص التكرار».'
      );
      requestAnimationFrame(() => errorSummaryRef.current?.focus());
      return 'error';
    } finally {
      if (draft.isGuardCurrent(guard)) {
        savingRef.current = false;
        setIsSubmitting(false);
      }
    }
  };

  const doSaveParty = async () => {
    if (savingRef.current) return;

    if (pending?.identity && !pending.identity.number.trim() && !identityNumber.trim()) {
      const nextErrors = {
        identityNumber: 'يرجى إعادة إدخال رقم الوثيقة لإتمام إعادة المحاولة بنفس الطلب.',
      };
      setFieldErrors(nextErrors);
      setGeneralError('يرجى إعادة إدخال رقم الوثيقة لإتمام إعادة المحاولة.');
      focusFieldOrSummary(nextErrors);
      return;
    }

    const { normalizedAdditionalPhones } = validatePartyFormFields({
      name,
      primaryPhone,
      additionalPhonesText,
      email,
      address,
      notes,
      hasIdentity,
      identificationType,
      identityNumber,
    });

    const payload: SavePartyInput = pending
      ? pending.identity && !pending.identity.number.trim()
        ? {
            ...pending,
            identity: { ...pending.identity, number: identityNumber.trim() },
          }
        : pending
      : {
          kind,
          name: name.trim(),
          primaryPhone: primaryPhone.trim() || null,
          additionalPhones: normalizedAdditionalPhones,
          email: email.trim() || null,
          address: address.trim() || null,
          notes: notes.trim() || null,
          idempotencyKey: generateClientRequestId('inline-party'),
          ...(hasIdentity && identityNumber.trim()
            ? { identity: { identificationType, number: identityNumber.trim() } }
            : {}),
        };

    dupGenRef.current += 1;
    savingRef.current = true;
    setIsSubmitting(true);
    setGeneralError(null);
    setDuplicateCheckError(null);
    setSessionExpired(false);
    setFieldErrors({});

    const guard = draft.captureGuard();
    // Never retain plaintext identity numbers inside in-memory draft snapshots.
    draft.keep(blankIdentityForDraft(payload));

    try {
      const result = await savePartyAction(payload);
      if (result.success) {
        clearMatchingDraft(payload.idempotencyKey, guard.key);
      } else if (
        !isAuthRecoveryCode(result.code) &&
        !isUncertainMutationOutcome(result.code) &&
        result.code !== 'IDEMPOTENCY_PAYLOAD_MISMATCH'
      ) {
        clearMatchingDraft(payload.idempotencyKey, guard.key);
      }
      if (!draft.isGuardCurrent(guard)) return;

      if (!result.success) {
        if (isAuthRecoveryCode(result.code)) {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
          setPending(blankIdentityForDraft(payload));
          setSessionExpired(true);
          setGeneralError(
            'انتهت صلاحية الجلسة أو يلزم استكمال التحقق. أُبقيت بيانات الطرف ومفتاح الطلب مجمّدة؛ سجّل الدخول في نافذة جديدة ثم أعد المحاولة.'
          );
          return;
        }
        if (isUncertainMutationOutcome(result.code)) {
          setPending(blankIdentityForDraft(payload));
          setGeneralError(
            result.error || 'تعذر تأكيد حفظ الطرف على الخادم. يمكنك إعادة المحاولة بنفس الطلب.'
          );
          return;
        }
        if (result.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH') {
          setPending(blankIdentityForDraft(payload));
          setGeneralError(
            result.error || 'بيانات إعادة المحاولة لا تطابق الطلب الأصلي. تحقق من رقم الوثيقة أو ابدأ طلباً جديداً.'
          );
          setAlertFocusSeq((seq) => seq + 1);
          return;
        }
        if (result.code === 'FORBIDDEN') {
          setPending(null);
          setGeneralError('ليس لديك صلاحية إضافة أطراف جديدة إلى دليل الأطراف.');
          requestAnimationFrame(() => errorSummaryRef.current?.focus());
          return;
        }
        setPending(null);
        if (result.code === 'VALIDATION_ERROR' && result.fieldErrors) {
          setFieldErrors(result.fieldErrors);
          setGeneralError(result.error || 'يرجى مراجعة الأخطاء الموضحة أدناه.');
          focusFieldOrSummary(result.fieldErrors);
          return;
        }
        setGeneralError(result.error || 'تعذر حفظ بيانات الطرف.');
        requestAnimationFrame(() => errorSummaryRef.current?.focus());
        return;
      }

      setPending(null);
      const saved = result.data.party;
      onPartySelected(
        { id: saved.id, name: saved.name, primaryPhone: saved.primaryPhone },
        'created'
      );
      closeOnce();
    } catch {
      if (!draft.isGuardCurrent(guard)) return;
      setPending(blankIdentityForDraft(payload));
      setGeneralError('تعذر تأكيد الحفظ. يمكنك إعادة محاولة نفس الطلب دون تكرار السجل.');
    } finally {
      if (draft.isGuardCurrent(guard)) {
        savingRef.current = false;
        setIsSubmitting(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (savingRef.current || isSubmitting) return;

    if (pending) {
      await doSaveParty();
      return;
    }

    setGeneralError(null);
    setDuplicateCheckError(null);
    setSessionExpired(false);

    const { fieldErrors: clientErrors } = validatePartyFormFields({
      name,
      primaryPhone,
      additionalPhonesText,
      email,
      address,
      notes,
      hasIdentity,
      identificationType,
      identityNumber,
    });

    if (Object.keys(clientErrors).length > 0) {
      setFieldErrors(clientErrors);
      setGeneralError('يرجى مراجعة الأخطاء الموضحة أدناه.');
      focusFieldOrSummary(clientErrors);
      return;
    }

    setFieldErrors({});
    if (!acknowledgedDuplicates) {
      const checkOutcome = await runDuplicateCheck();
      if (checkOutcome !== 'none') return;
    }

    await doSaveParty();
  };

  const handleConfirmDistinct = async () => {
    if (savingRef.current || isSubmitting) return;
    setAcknowledgedDuplicates(true);
    setDuplicateWarnings([]);
    await doSaveParty();
  };

  const handleSelectExistingDuplicate = (dup: DuplicateWarningDTO) => {
    if (savingRef.current || isSubmitting) return;
    clearMatchingDraft(pending?.idempotencyKey, draft.key);
    onPartySelected(
      { id: dup.id, name: dup.name, primaryPhone: dup.primaryPhone },
      'existing'
    );
    closeOnce();
  };
  return (
    <>
      <AccessibleDialog
        isOpen={isOpen}
        onClose={handleRequestClose}
        isSubmitting={isSubmitting}
        hasPending={Boolean(pending)}
        allowBackdropDismiss={false}
        layerLevel={1}
        dataTestId="inline-party-create-dialog"
        ariaLabelledBy={titleId}
        ariaDescribedBy={descId}
        initialFocusRef={nameInputRef}
        returnFocusRef={returnFocusRef}
        shouldRestoreFocusRef={shouldRestoreFocusRef}
        contentClassName="bg-white rounded-[12px] border border-[#DFE6DF] shadow-xl max-w-xl p-4 sm:p-6 space-y-4 text-right"
      >
        <div className="space-y-1.5 pb-3 border-b border-[#E8EDE8]">
          <div className="flex items-start justify-between gap-2">
            <AccessibleDialogTitle
              id={titleId}
              className="min-w-0 flex-1 text-base sm:text-lg font-bold text-[#162E2A] [overflow-wrap:anywhere]"
            >
              {roleCopy.title}
            </AccessibleDialogTitle>
            <button
              type="button"
              onClick={handleRequestClose}
              disabled={isSubmitting}
              aria-label="إغلاق النافذة"
              data-testid="inline-party-close-button"
              className="min-h-[44px] min-w-[44px] shrink-0 flex items-center justify-center rounded-[9px] text-[#586E68] hover:text-[#162E2A] hover:bg-[#F5F6F2] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
          <AccessibleDialogDescription
            id={descId}
            className="text-xs text-[#586E68] leading-relaxed [overflow-wrap:anywhere]"
          >
            {roleCopy.description}
          </AccessibleDialogDescription>
        </div>

        {/* Session expiry recovery */}
        {sessionExpired && (
          <div
            role="alert"
            tabIndex={-1}
            ref={errorSummaryRef}
            data-testid="inline-party-session-alert"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-950 space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
          >
            <p className="font-bold [overflow-wrap:anywhere]">
              {generalError || duplicateCheckError || 'انتهت صلاحية الجلسة أو يلزم استكمال التحقق.'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="/login"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center px-3 py-1.5 bg-[#15594B] text-white font-semibold rounded-[9px] hover:bg-[#0E4338] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                فتح شاشة تسجيل الدخول في نافذة جديدة <span aria-hidden="true">↖</span>
              </a>
              {pending && (
                <button
                  type="button"
                  onClick={handleStartNewRequest}
                  disabled={isSubmitting}
                  data-testid="inline-party-start-new-button"
                  className="px-3 py-1.5 bg-white border border-[#DFE6DF] text-[#162E2A] font-semibold rounded-[9px] hover:bg-[#F5F6F2] min-h-[44px]"
                >
                  بدء طلب جديد
                </button>
              )}
            </div>
          </div>
        )}

        {/* Duplicate check failure (never silently bypassed) */}
        {duplicateCheckError && !sessionExpired && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="inline-party-duplicate-check-error"
            className="p-3 bg-red-50 border border-red-300 rounded-[9px] text-xs text-[#A4262C] space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            <p className="font-bold [overflow-wrap:anywhere]">{duplicateCheckError}</p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                data-testid="inline-party-retry-duplicate-check"
                onClick={async () => {
                  const outcome = await runDuplicateCheck();
                  if (outcome === 'none') {
                    await doSaveParty();
                  }
                }}
                className="px-3 py-1.5 bg-white border border-red-300 text-[#A4262C] font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
              >
                إعادة فحص التكرار
              </button>
            </div>
          </div>
        )}

        {/* Duplicate warning matches */}
        {duplicateWarnings.length > 0 && (
          <div
            ref={duplicateBannerRef}
            tabIndex={-1}
            role="alert"
            data-testid="inline-party-duplicate-banner"
            className="p-3.5 bg-amber-50 border-2 border-amber-300 rounded-[9px] text-xs text-amber-950 space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
          >
            <div className="space-y-1">
              <h3 className="font-bold text-sm">يوجد أطراف مسجلة مسبقاً ببيانات مشابهة</h3>
              <p className="leading-relaxed">
                يمكنك اختيار طرف مسجل مسبقاً دون إنشاء تكرار، أو تأكيد الحفظ كطرف مستقل.
              </p>
            </div>
            <ul className="space-y-2">
              {duplicateWarnings.map((dup) => (
                <li
                  key={dup.id}
                  data-testid={`inline-party-duplicate-item-${dup.id}`}
                  className="bg-white/90 border border-amber-200 rounded-[9px] p-2.5 flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex-1 space-y-0.5 [overflow-wrap:anywhere]">
                    <div className="font-bold text-[#162E2A]">{dup.name}</div>
                    <div className="flex flex-wrap items-center gap-2 text-[#586E68]">
                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-semibold">
                        {MATCH_TYPE_LABELS[dup.matchType]}
                      </span>
                      {dup.primaryPhone && (
                        <bdi dir="ltr" className="font-mono">
                          {dup.primaryPhone}
                        </bdi>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    data-testid={`inline-party-select-existing-${dup.id}`}
                    onClick={() => handleSelectExistingDuplicate(dup)}
                    className="px-3 py-1.5 bg-[#15594B] hover:bg-[#0E4338] text-white font-bold rounded-[9px] min-h-[44px] shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
                  >
                    اختيار هذا الطرف
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={isSubmitting}
                data-testid="inline-party-confirm-distinct"
                onClick={() => void handleConfirmDistinct()}
                className="px-3.5 py-2 bg-amber-700 hover:bg-amber-800 text-white font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
              >
                {isSubmitting ? 'جارٍ الحفظ...' : 'حفظ كطرف مستقل'}
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={handleRequestClose}
                className="px-3.5 py-2 bg-white border border-amber-300 text-amber-950 font-semibold rounded-[9px] min-h-[44px]"
              >
                إلغاء
              </button>
            </div>
          </div>
        )}

        {/* Frozen retry / general error */}
        {pending && !sessionExpired && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="inline-party-retry-banner"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-950 space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B67A21]"
          >
            <p className="font-bold [overflow-wrap:anywhere]">
              {generalError || 'تعذر تأكيد حفظ الطرف. يمكنك إعادة المحاولة بنفس الطلب.'}
            </p>
            <p>أُبقيت بيانات الطرف ومفتاح الطلب مجمّدة لتفادي إنشاء سجل مكرر.</p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                data-testid="inline-party-start-new-button"
                onClick={handleStartNewRequest}
                className="px-3 py-1.5 bg-white border border-amber-400 text-amber-950 font-semibold rounded-[9px] min-h-[44px]"
              >
                بدء طلب جديد
              </button>
            </div>
          </div>
        )}

        {generalError && !pending && !sessionExpired && !duplicateCheckError && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            data-testid="inline-party-error-banner"
            className="p-3 bg-red-50 border border-red-200 rounded-[9px] text-xs text-[#A4262C] space-y-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C]"
          >
            <p className="font-bold [overflow-wrap:anywhere]">{generalError}</p>
            {Object.keys(fieldErrors).length > 1 && (
              <ul className="list-disc list-inside space-y-0.5">
                {Object.entries(fieldErrors).map(([k, msg]) => (
                  <li key={k}>{msg}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate data-testid="inline-party-form" className="@container space-y-4 text-xs">
          <fieldset
            disabled={isSubmitting || Boolean(pending)}
            className="space-y-4 border-0 p-0 m-0 min-w-0"
          >
            {/* Kind */}
            <fieldset className="space-y-1.5">
              <legend className="font-bold text-[#162E2A] text-xs">
                نوع الطرف <span className="text-red-600">*</span>
              </legend>
              <div className="flex flex-wrap gap-2">
                <label
                  className={`flex-1 min-w-[130px] flex items-center gap-2 px-3 py-2 rounded-[9px] border cursor-pointer min-h-[44px] ${
                    kind === 'PERSON'
                      ? 'border-[#15594B] bg-[#E8F2ED] text-[#15594B] font-bold'
                      : 'border-[#DFE6DF] bg-white text-[#162E2A]'
                  }`}
                >
                  <input
                    type="radio"
                    name={`${baseId}-kind`}
                    value="PERSON"
                    checked={kind === 'PERSON'}
                    data-testid="inline-party-kind-person"
                    onChange={() => setKind('PERSON')}
                    className="w-4 h-4 shrink-0 text-[#15594B] focus:ring-[#15594B]"
                  />
                  <span>فرد</span>
                </label>
                <label
                  className={`flex-1 min-w-[130px] flex items-center gap-2 px-3 py-2 rounded-[9px] border cursor-pointer min-h-[44px] ${
                    kind === 'ORGANIZATION'
                      ? 'border-[#15594B] bg-[#E8F2ED] text-[#15594B] font-bold'
                      : 'border-[#DFE6DF] bg-white text-[#162E2A]'
                  }`}
                >
                  <input
                    type="radio"
                    name={`${baseId}-kind`}
                    value="ORGANIZATION"
                    checked={kind === 'ORGANIZATION'}
                    data-testid="inline-party-kind-organization"
                    onChange={() => setKind('ORGANIZATION')}
                    className="w-4 h-4 shrink-0 text-[#15594B] focus:ring-[#15594B]"
                  />
                  <span>منشأة / شركة</span>
                </label>
              </div>
            </fieldset>

            {/* Name */}
            <div className="space-y-1">
              <label htmlFor={nameInputId} className="block font-bold text-[#162E2A]">
                الاسم الكامل / اسم المنشأة <span className="text-red-600">*</span>
              </label>
              <input
                ref={nameInputRef}
                id={nameInputId}
                type="text"
                required
                maxLength={200}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setAcknowledgedDuplicates(false);
                  setDuplicateWarnings([]);
                  clearFieldError('name');
                }}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? `${nameInputId}-error` : undefined}
                placeholder={
                  kind === 'PERSON'
                    ? 'مثال: محمد أحمد إبراهيم السيد'
                    : 'مثال: شركة النيل للتجارة والمقاولات'
                }
                data-testid="inline-party-name-input"
                className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] placeholder-[#586E68] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                  fieldErrors.name ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                }`}
              />
              {fieldErrors.name && (
                <p id={`${nameInputId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                  {fieldErrors.name}
                </p>
              )}
            </div>

            {/* Primary Phone */}
            <div className="space-y-1">
              <label htmlFor={primaryPhoneId} className="block font-semibold text-[#162E2A]">
                رقم الهاتف الأساسي (اختياري)
              </label>
              <input
                id={primaryPhoneId}
                type="tel"
                dir="ltr"
                value={primaryPhone}
                onChange={(e) => {
                  setPrimaryPhone(e.target.value);
                  setAcknowledgedDuplicates(false);
                  setDuplicateWarnings([]);
                  clearFieldError('primaryPhone');
                }}
                aria-invalid={Boolean(fieldErrors.primaryPhone)}
                aria-describedby={fieldErrors.primaryPhone ? `${primaryPhoneId}-error` : undefined}
                placeholder="01012345678"
                data-testid="inline-party-phone-input"
                className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] placeholder-[#586E68] min-h-[44px] text-right focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                  fieldErrors.primaryPhone ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                }`}
              />
              {fieldErrors.primaryPhone && (
                <p id={`${primaryPhoneId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                  {fieldErrors.primaryPhone}
                </p>
              )}
            </div>
            {/* Expandable optional details */}
            <div className="border-t border-[#E8EDE8] pt-2">
              <button
                type="button"
                aria-expanded={showOptional}
                aria-controls={optionalSectionId}
                data-testid="inline-party-optional-toggle"
                onClick={() => setShowOptional((prev) => !prev)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-[9px] bg-[#F5F6F2] hover:bg-[#E8F2ED] text-[#15594B] font-bold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <span>بيانات إضافية اختيارية (هواتف، بريد، عنوان، هوية، ملاحظات)</span>
                <span aria-hidden="true">{showOptional ? '−' : '+'}</span>
              </button>

              {showOptional && (
                <div id={optionalSectionId} className="space-y-3 pt-3">
                  <div className="space-y-1">
                    <label htmlFor={additionalPhonesId} className="block font-semibold text-[#162E2A]">
                      أرقام هواتف إضافية (حتى 20 رقم هاتف إضافي، مفصولة بفاصلة)
                    </label>
                    <input
                      id={additionalPhonesId}
                      type="text"
                      dir="ltr"
                      value={additionalPhonesText}
                      onChange={(e) => {
                        setAdditionalPhonesText(e.target.value);
                        clearFieldError('additionalPhones');
                      }}
                      aria-invalid={Boolean(additionalPhonesError)}
                      aria-describedby={additionalPhonesError ? `${additionalPhonesId}-error` : undefined}
                      placeholder="0123456789, 0233445566"
                      data-testid="inline-party-additional-phones-input"
                      className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] min-h-[44px] text-right focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                        additionalPhonesError ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                      }`}
                    />
                    {additionalPhonesError && (
                      <p id={`${additionalPhonesId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                        {additionalPhonesError}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 @[28rem]:grid-cols-2 gap-3">
                    <div className="space-y-1 min-w-0">
                      <label htmlFor={emailId} className="block font-semibold text-[#162E2A]">
                        البريد الإلكتروني (اختياري)
                      </label>
                      <input
                        id={emailId}
                        type="email"
                        dir="ltr"
                        value={email}
                        onChange={(e) => {
                          setEmail(e.target.value);
                          clearFieldError('email');
                        }}
                        aria-invalid={Boolean(fieldErrors.email)}
                        aria-describedby={fieldErrors.email ? `${emailId}-error` : undefined}
                        placeholder="client@example.com"
                        data-testid="inline-party-email-input"
                        className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] min-h-[44px] text-right focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                          fieldErrors.email ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                        }`}
                      />
                      {fieldErrors.email && (
                        <p id={`${emailId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                          {fieldErrors.email}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1 min-w-0">
                      <label htmlFor={addressId} className="block font-semibold text-[#162E2A]">
                        العنوان / الموطن المختار (اختياري)
                      </label>
                      <input
                        id={addressId}
                        type="text"
                        value={address}
                        onChange={(e) => {
                          setAddress(e.target.value);
                          clearFieldError('address');
                        }}
                        aria-invalid={Boolean(fieldErrors.address)}
                        aria-describedby={fieldErrors.address ? `${addressId}-error` : undefined}
                        placeholder="مثال: 15 شارع قصر النيل، القاهرة"
                        data-testid="inline-party-address-input"
                        className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                          fieldErrors.address ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                        }`}
                      />
                      {fieldErrors.address && (
                        <p id={`${addressId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                          {fieldErrors.address}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Optional identity */}
                  <div className="p-3 bg-[#F7F8F5] rounded-[9px] border border-[#DFE6DF] space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-bold text-[#162E2A]">وثيقة إثبات الهوية (اختياري)</span>
                        <p className="text-xs text-[#586E68]">
                          تُحفظ بيانات الهوية مشفرة على الخادم ولا تُخزن كنص صريح في مسودة الجلسة.
                        </p>
                      </div>
                      <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-[#15594B] min-h-[44px]">
                        <input
                          type="checkbox"
                          checked={hasIdentity}
                          data-testid="inline-party-identity-toggle"
                          onChange={(e) => {
                            const next = e.target.checked;
                            setHasIdentity(next);
                            if (!next) {
                              setIdentityNumber('');
                              clearFieldError(
                                'identityNumber',
                                'identity.number',
                                'identity',
                                'identity.identificationType'
                              );
                            }
                          }}
                          className="w-4 h-4 shrink-0 rounded text-[#15594B] focus:ring-[#15594B]"
                        />
                        <span>إضافة وثيقة هوية</span>
                      </label>
                    </div>

                    {hasIdentity && (
                      <div className="grid grid-cols-1 @[28rem]:grid-cols-2 gap-3 pt-1">
                        <div className="space-y-1 min-w-0">
                          <label htmlFor={identityTypeId} className="block font-semibold text-[#162E2A]">
                            نوع الوثيقة
                          </label>
                          <select
                            id={identityTypeId}
                            value={identificationType}
                            data-testid="inline-party-identity-type"
                            onChange={(e) => setIdentificationType(e.target.value as IdentificationType)}
                            className="w-full px-3 py-2 rounded-[9px] border border-[#B6C7BF] bg-white text-sm text-[#162E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                          >
                            <option value="NATIONAL_ID">{IDENTIFICATION_TYPE_LABELS.NATIONAL_ID}</option>
                            <option value="PASSPORT">{IDENTIFICATION_TYPE_LABELS.PASSPORT}</option>
                            <option value="COMMERCIAL_REG">{IDENTIFICATION_TYPE_LABELS.COMMERCIAL_REG}</option>
                            <option value="TAX_CARD">{IDENTIFICATION_TYPE_LABELS.TAX_CARD}</option>
                            <option value="OTHER">{IDENTIFICATION_TYPE_LABELS.OTHER}</option>
                          </select>
                        </div>

                        <div className="space-y-1 min-w-0">
                          <label htmlFor={identityNumberId} className="block font-semibold text-[#162E2A]">
                            رقم الوثيقة
                          </label>
                          <input
                            id={identityNumberId}
                            type="text"
                            dir="ltr"
                            value={identityNumber}
                            data-testid="inline-party-identity-number"
                            onChange={(e) => {
                              setIdentityNumber(e.target.value);
                              clearFieldError('identityNumber', 'identity.number');
                            }}
                            aria-invalid={Boolean(identityNumberError)}
                            aria-describedby={identityNumberError ? `${identityNumberId}-error` : undefined}
                            placeholder="29001011234567"
                            className={`w-full px-3 py-2 rounded-[9px] border bg-white text-sm font-mono text-[#162E2A] min-h-[44px] text-right focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                              identityNumberError ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                            }`}
                          />
                          {identityNumberError && (
                            <p id={`${identityNumberId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                              {identityNumberError}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Notes */}
                  <div className="space-y-1">
                    <label htmlFor={notesId} className="block font-semibold text-[#162E2A]">
                      ملاحظات عامة (اختياري)
                    </label>
                    <textarea
                      id={notesId}
                      rows={2}
                      maxLength={2000}
                      value={notes}
                      data-testid="inline-party-notes-input"
                      onChange={(e) => {
                        setNotes(e.target.value);
                        clearFieldError('notes');
                      }}
                      aria-invalid={Boolean(fieldErrors.notes)}
                      aria-describedby={fieldErrors.notes ? `${notesId}-error` : undefined}
                      placeholder="أية ملاحظات إضافية تخص الطرف..."
                      className={`w-full px-3 py-2 rounded-[9px] border text-sm text-[#162E2A] focus:outline-none focus:ring-2 focus:ring-[#15594B] ${
                        fieldErrors.notes ? 'border-red-500 bg-red-50/20' : 'border-[#B6C7BF]'
                      }`}
                    />
                    {fieldErrors.notes && (
                      <p id={`${notesId}-error`} className="text-xs text-[#A4262C] font-semibold [overflow-wrap:anywhere]">
                        {fieldErrors.notes}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          </fieldset>

          {/* Re-entry prompt when frozen request had an identity document whose number was never stored in draft */}
          {needsIdentityReentry && (
            <div className="p-3 bg-sky-50 border border-sky-300 rounded-[9px] space-y-1.5">
              <label htmlFor={pendingIdentityNumberId} className="block font-bold text-[#162E2A]">
                أعد إدخال رقم الوثيقة لإتمام الحفظ بنفس الطلب (لا يُخزن الرقم في مسودة الجلسة)
              </label>
              <input
                id={pendingIdentityNumberId}
                type="text"
                dir="ltr"
                value={identityNumber}
                onChange={(e) => {
                  setIdentityNumber(e.target.value);
                  clearFieldError('identityNumber', 'identity.number');
                }}
                aria-invalid={Boolean(identityNumberError)}
                aria-describedby={identityNumberError ? `${pendingIdentityNumberId}-error` : undefined}
                placeholder="29001011234567"
                className="w-full px-3 py-2 rounded-[9px] border border-[#B6C7BF] bg-white text-sm font-mono min-h-[44px] text-right focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              />
              {identityNumberError && (
                <p id={`${pendingIdentityNumberId}-error`} className="text-xs text-[#A4262C] font-semibold">
                  {identityNumberError}
                </p>
              )}
            </div>
          )}

          {/* Footer actions */}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-[#E8EDE8]">
            <button
              type="button"
              onClick={handleRequestClose}
              disabled={isSubmitting}
              data-testid="inline-party-cancel-button"
              className="px-4 py-2 bg-[#F7F8F5] hover:bg-[#E8F2ED] text-[#162E2A] font-semibold rounded-[9px] border border-[#DFE6DF] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="inline-party-submit-button"
              className="px-5 py-2 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white font-bold rounded-[9px] min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1"
            >
              {isSubmitting
                ? 'جارٍ الحفظ...'
                : pending
                  ? 'إعادة المحاولة'
                  : roleCopy.submitLabel}
            </button>
          </div>
        </form>
      </AccessibleDialog>

      <ConfirmModal
        isOpen={confirmAction !== null}
        tone="danger"
        title={
          confirmAction === 'reset-pending'
            ? 'بدء طلب جديد والتخلي عن مفتاح إعادة المحاولة؟'
            : pending
              ? 'إغلاق النافذة ومراجعة الدليل؟'
              : 'تجاهل البيانات المدخلة؟'
        }
        message={
          confirmAction === 'reset-pending'
            ? 'قد يكون الطلب السابق قد حُفظ بالفعل على الخادم. التخلي عن مفتاح إعادة المحاولة قد يؤدي إلى إنشاء طرف مكرر إذا أعدت الحفظ. يُنصح بمراجعة دليل الأطراف أولاً قبل بدء طلب جديد.'
            : pending
              ? 'قد يكون الطرف قد حُفظ بالفعل على الخادم لكن لم يتأكد الرد. إذا أغلقت النافذة الآن فستفقد مفتاح إعادة المحاولة لنفس الطلب. راجع دليل الأطراف قبل إعادة إضافة الطرف لتفادي التكرار.'
              : 'لديك بيانات غير محفوظة للطرف الجديد. إذا أغلقت النافذة الآن فلن يُضاف الطرف إلى دليل الأطراف.'
        }
        confirmLabel={
          confirmAction === 'reset-pending'
            ? 'التخلي وبدء طلب جديد'
            : pending
              ? 'إغلاق ومراجعة الدليل'
              : 'تجاهل وإغلاق'
        }
        cancelLabel={
          confirmAction === 'reset-pending'
            ? 'إلغاء والإبقاء على الطلب'
            : pending
              ? 'البقاء وإعادة المحاولة'
              : 'متابعة الإدخال'
        }
        shouldRestoreFocusRef={confirmDiscardShouldRestoreRef}
        onCancel={() => {
          confirmDiscardShouldRestoreRef.current = true;
          setConfirmAction(null);
        }}
        onConfirm={() => {
          if (confirmAction === 'reset-pending') {
            confirmDiscardShouldRestoreRef.current = true;
            clearMatchingDraft(pending?.idempotencyKey, draft.key);
            setPending(null);
            setSessionExpired(false);
            setGeneralError(null);
            setDuplicateCheckError(null);
            setFieldErrors({});
            setConfirmAction(null);
            requestAnimationFrame(() => nameInputRef.current?.focus());
            return;
          }
          confirmDiscardShouldRestoreRef.current = false;
          clearMatchingDraft(pending?.idempotencyKey, draft.key);
          setPending(null);
          setConfirmAction(null);
          closeOnce();
        }}
      />
    </>
  );
}