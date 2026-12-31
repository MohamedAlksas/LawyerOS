'use client';

import { useRef, useState } from 'react';
import { useDiwanPreferences } from '@/components/diwan-preferences';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import { recoveryAction } from '@/modules/recovery/actions';
import type { RecoveryKind, RecoveryInput } from '@/modules/recovery';

const labels: Record<RecoveryKind, string> = {
  Hearing: 'الجلسة',
  Matter: 'ملف القضية',
  Party: 'الطرف',
  Proceeding: 'القيد',
  Task: 'المهمة',
  Deadline: 'مسودة الموعد',
};

type Props = {
  kind: RecoveryKind;
  id: string;
  version: number;
  title: string;
  restore?: boolean;
  returnTo?: string;
  afterSave?: () => void;
  manageHref?: string;
};

const button =
  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl px-3 text-sm font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#15594B] disabled:opacity-60';

export function RecoveryControl({
  kind,
  id,
  version,
  title,
  restore = false,
  returnTo,
  afterSave,
  manageHref,
}: Props) {
  const router = useRouter();
  const { showToast } = useDiwanPreferences();
  const [step, setStep] = useState<'options' | 'confirm' | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef<RecoveryInput | null>(null);
  const sending = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = labels[kind];
  const ref = kind + '-' + id;
  const close = () => {
    if (sending.current) return;
    setStep(null);
    if (!pending.current) {
      setReason('');
      setError('');
      setUncertain(false);
    }
  };
  async function submit() {
    if (sending.current) return;
    if (!restore && !reason.trim()) {
      setError('اكتب سبب النقل أولاً.');
      return;
    }
    sending.current = true;
    setBusy(true);
    setError('');
    pending.current ??= {
      kind,
      id,
      version,
      idempotencyKey: crypto.randomUUID(),
      ...(!restore ? { reason: reason.trim() } : {}),
    };
    try {
      const result = await recoveryAction(pending.current, restore);
      if (!result.success) {
        const unknown = 'uncertain' in result && result.uncertain === true;
        setUncertain(unknown);
        if (!unknown) pending.current = null;
        setError(result.message);
        return;
      }
      pending.current = null;
      setStep(null);
      setReason('');
      setUncertain(false);
      showToast(restore ? 'تمت استعادة السجل' : 'تم النقل إلى سلة المحذوفات');
      if (returnTo) router.replace(returnTo);
      else {
        router.refresh();
        afterSave?.();
      }
    } catch {
      setUncertain(true);
      setError('تعذّر تأكيد الحفظ. راجع السلة أو أعد المحاولة بنفس الطلب.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        data-testid={'recovery-' + (restore ? 'restore-' : 'menu-') + ref}
        aria-haspopup="dialog"
        aria-label={(restore ? 'استعادة ' : 'إجراءات ') + label + ' ' + title}
        className={
          button +
          ' border border-[#CBDAD2] bg-white text-[#15594B] hover:bg-[#EDF6F0] print:hidden'
        }
        onClick={() => setStep(restore || pending.current ? 'confirm' : 'options')}
      >
        {restore ? (
          'استعادة'
        ) : (
          <span aria-hidden="true" className="text-xl leading-none">
            ⋮
          </span>
        )}
      </button>
      {step && (
        <AccessibleDialog
          isOpen
          onClose={close}
          isSubmitting={busy}
          returnFocusRef={trigger}
          allowBackdropDismiss={false}
          contentClassName="max-w-md space-y-4 rounded-2xl border border-[#DFE6DF] bg-white p-5 text-right text-[#162E2A] shadow-xl"
        >
          <AccessibleDialogTitle className="text-lg font-bold">
            {restore
              ? 'استعادة ' + label
              : step === 'options'
                ? 'إجراءات ' + label
                : 'نقل إلى سلة المحذوفات'}
          </AccessibleDialogTitle>
          <AccessibleDialogDescription className="break-words rounded-xl bg-[#F5F7F3] p-3 text-sm">
            {title || label}
          </AccessibleDialogDescription>
          {step === 'options' ? (
            <div className="grid gap-2">
              {manageHref && (
                <Link className={button + ' bg-[#EDF6F0] text-[#15594B]'} href={manageHref}>
                  تعديل الموعد أو إلغاء الجلسة
                </Link>
              )}
              <button
                type="button"
                data-testid={'recovery-mark-' + ref}
                onClick={() => setStep('confirm')}
                className={button + ' bg-[#FFF3EE] text-[#962F24]'}
              >
                نقل إلى المحذوفات
              </button>
              <Link className={button} href="/settings/recovery">
                عرض سلة المحذوفات
              </Link>
            </div>
          ) : (
            <>
              <p className="text-sm leading-7">
                {restore
                  ? 'سيعود السجل إلى مكانه بنفس البيانات.'
                  : 'استخدم النقل فقط إذا أُدخل البند بالخطأ. سيختفي من القوائم ويمكن استعادته من الإعدادات.'}
                {kind === 'Hearing' && !restore && ' لإلغاء جلسة حقيقية، اختر إلغاء الجلسة.'}
                {['Hearing', 'Task'].includes(kind) &&
                  (restore
                    ? ' تُراجع التذكيرات للمواعيد التالية لليوم فقط. راجع الأجندة بعد الاستعادة.'
                    : ' ستتوقف التذكيرات المعلّقة المرتبطة به فقط.')}
                {kind === 'Deadline' && restore && ' ستظل مسودة حتى يراجعها المحامي ويعتمدها.'}
              </p>
              {!restore && (
                <label className="block text-sm font-bold">
                  سبب النقل
                  <textarea
                    maxLength={250}
                    rows={2}
                    required
                    disabled={busy || uncertain}
                    value={reason}
                    placeholder="مثال: أُدخلت بالخطأ"
                    data-testid="recovery-reason"
                    className="mt-2 w-full rounded-xl border border-[#9DB7AA] p-3 font-normal"
                    onChange={(e) => setReason(e.target.value)}
                  />
                </label>
              )}
              {error && (
                <p role="alert" className="text-sm text-[#982E22]">
                  {error}
                </p>
              )}
            </>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={button} disabled={busy} onClick={close}>
              {step === 'options' ? 'إغلاق' : 'رجوع'}
            </button>
            {step === 'confirm' && (
              <button
                type="button"
                className={button + ' bg-[#15594B] text-white'}
                data-testid="recovery-confirm"
                disabled={busy || (!restore && !reason.trim())}
                onClick={submit}
              >
                {busy
                  ? 'جارٍ الحفظ…'
                  : uncertain
                    ? 'إعادة المحاولة'
                    : restore
                      ? 'تأكيد الاستعادة'
                      : 'تأكيد النقل'}
              </button>
            )}
          </div>
        </AccessibleDialog>
      )}
    </>
  );
}
