'use client';

import React, { useState, useRef, useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { signOutAndReset } from '@/lib/auth-client';
import { ConfirmModal } from '@/components/confirm-modal';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import { formatCairoInstantArabic } from '@/lib/cairo-date';
import {
  revokeSessionAction,
  revokeOtherSessionsAction,
  regenerateBackupCodesAction,
} from './actions';

interface SessionItem {
  id: string;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
  isCurrent: boolean;
}

interface SecurityClientProps {
  initialSessions: SessionItem[];
  actor: {
    name: string;
    email: string;
    role: string;
    twoFactorVerified: boolean;
  };
}

export default function SecurityClient({ initialSessions, actor }: SecurityClientProps) {
  const router = useRouter();
  const [sessions, setSessions] = useState<SessionItem[]>(initialSessions);
  const [prevInitialSessions, setPrevInitialSessions] = useState<SessionItem[]>(initialSessions);
  if (prevInitialSessions !== initialSessions) {
    setPrevInitialSessions(initialSessions);
    setSessions(initialSessions);
  }
  const [passwordForCodes, setPasswordForCodes] = useState('');
  const [showRegenModal, setShowRegenModal] = useState(false);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [regenError, setRegenError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isMutatingSession, setIsMutatingSession] = useState(false);
  const [isRegeneratingCodes, setIsRegeneratingCodes] = useState(false);
  const [confirmSessionAction, setConfirmSessionAction] = useState<
    | { kind: 'logoutCurrent' }
    | { kind: 'revokeOne'; sessionId: string }
    | { kind: 'revokeOthers' }
    | null
  >(null);

  // Focus and accessibility refs
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const dismissCodesButtonRef = useRef<HTMLButtonElement | null>(null);
  const generationRef = useRef<number>(0);
  const sessionMutationRef = useRef(false);
  const regeneratingRef = useRef(false);

  const closeRegenModal = useCallback(() => {
    generationRef.current += 1;
    regeneratingRef.current = false;
    setIsRegeneratingCodes(false);
    setShowRegenModal(false);
    setPasswordForCodes('');
    setNewCodes(null);
    setRegenError(null);
  }, []);

  const executeLogoutCurrentSession = async () => {
    if (sessionMutationRef.current) return;

    sessionMutationRef.current = true;
    setIsMutatingSession(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const res = await signOutAndReset();
      if (res?.error) {
        setActionError(
          'فشل تسجيل الخروج من الخادم. جلستك الحالية ما زالت نشطة، يرجى التحقق من الاتصال والمحاولة مجدداً.'
        );
        sessionMutationRef.current = false;
        setIsMutatingSession(false);
        return;
      }

    } catch {
      setActionError(
        'تعذر الاتصال بالخادم لإتمام تسجيل الخروج. جلستك الحالية ما زالت نشطة، يرجى المحاولة مجدداً.'
      );
      sessionMutationRef.current = false;
      setIsMutatingSession(false);
    }
  };

  const executeRevoke = async (sessionId: string) => {
    if (sessionMutationRef.current) return;

    sessionMutationRef.current = true;
    setIsMutatingSession(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await revokeSessionAction(sessionId);
      if (!res.success) {
        if (res.code === 'UNAUTHENTICATED') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setActionError(res.message || 'فشل إنهاء الجلسة.');
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setActionSuccess('تم إنهاء الجلسة بنجاح.');
      router.refresh();
    } catch {
      setActionError('تعذر الاتصال بالخادم لإنهاء الجلسة. يرجى المحاولة لاحقاً.');
    } finally {
      sessionMutationRef.current = false;
      setIsMutatingSession(false);
    }
  };

  const executeRevokeOthers = async () => {
    if (sessionMutationRef.current) return;

    sessionMutationRef.current = true;
    setIsMutatingSession(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await revokeOtherSessionsAction();
      if (!res.success) {
        if (res.code === 'UNAUTHENTICATED') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setActionError(res.message || 'فشل إنهاء الجلسات.');
        return;
      }
      setSessions((prev) => prev.filter((s) => s.isCurrent));
      setActionSuccess(
        res.count === 0
          ? 'لا توجد جلسات أخرى لإنهائها.'
          : res.count === 1
            ? 'تم إنهاء جلسة واحدة أخرى بنجاح.'
            : res.count === 2
              ? 'تم إنهاء جلستين أخريين بنجاح.'
              : res.count <= 10
                ? `تم إنهاء ${res.count} جلسات أخرى بنجاح.`
                : `تم إنهاء ${res.count} جلسة أخرى بنجاح.`
      );
      router.refresh();
    } catch {
      setActionError('تعذر الاتصال بالخادم لإنهاء الجلسات. يرجى المحاولة لاحقاً.');
    } finally {
      sessionMutationRef.current = false;
      setIsMutatingSession(false);
    }
  };

  const handleLogoutCurrentSession = () => {
    if (sessionMutationRef.current) return;
    setConfirmSessionAction({ kind: 'logoutCurrent' });
  };

  const handleRevoke = (sessionId: string) => {
    if (sessionMutationRef.current) return;
    setConfirmSessionAction({ kind: 'revokeOne', sessionId });
  };

  useEffect(() => {
    if (!showRegenModal || !newCodes) return;
    const frameId = requestAnimationFrame(() => {
      dismissCodesButtonRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [showRegenModal, newCodes]);

  const handleRevokeOthers = () => {
    if (sessionMutationRef.current) return;
    setConfirmSessionAction({ kind: 'revokeOthers' });
  };

  const handleRegenerateCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    if (regeneratingRef.current) return;
    regeneratingRef.current = true;
    setRegenError(null);
    setIsRegeneratingCodes(true);
    const currentGen = ++generationRef.current;

    try {
      const res = await regenerateBackupCodesAction(passwordForCodes);
      if (currentGen !== generationRef.current) {
        // Modal was dismissed or closed while request was in-flight
        return;
      }
      if (!res.success) {
        if (res.code === 'UNAUTHENTICATED') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setRegenError(res.message || 'فشل إعادة توليد الرموز.');
        return;
      }
      setNewCodes(res.backupCodes);
      setPasswordForCodes('');
    } catch {
      if (currentGen !== generationRef.current) {
        return;
      }
      setRegenError('حدث خطأ في الاتصال بالخادم. يرجى المحاولة مجدداً.');
    } finally {
      if (currentGen === generationRef.current) {
        regeneratingRef.current = false;
        setIsRegeneratingCodes(false);
      }
    }
  };

  return (
    <>
      <div
        className={showRegenModal && newCodes ? 'space-y-6 print:hidden' : 'space-y-6'}
        aria-hidden={showRegenModal ? true : undefined}
        inert={showRegenModal ? true : undefined}
      >
        {actionSuccess && (
          <div
            role="status"
            aria-live="polite"
            className="p-3 bg-green-50 border border-green-200 text-[#206452] text-sm rounded flex items-center justify-between"
          >
            <span>{actionSuccess}</span>
            <button
              type="button"
              onClick={() => setActionSuccess(null)}
              className="text-xs text-[#206452] hover:underline focus:outline-none focus:ring-1 focus:ring-[#206452] px-2 min-h-[44px]"
            >
              إغلاق
            </button>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            aria-live="assertive"
            className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded flex items-center justify-between"
          >
            <div className="flex items-center gap-2">
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-xs text-[#A4262C] hover:underline focus:outline-none focus:ring-1 focus:ring-[#A4262C] px-2 min-h-[44px]"
            >
              إغلاق
            </button>
          </div>
        )}

        {/* MFA Management Section */}
        <section className="bg-white rounded-lg border border-[#E1E5DF] p-5 sm:p-6 shadow-sm">
          <h2 className="text-lg font-bold text-[#182E2A] mb-2">
            المصادقة الثنائية (<bdi dir="ltr">MFA / 2FA</bdi>)
          </h2>
          <p className="text-sm text-[#586B65] mb-4">
            حساب المالك محمي بواسطة تطبيق المصادقة الثنائية (<bdi dir="ltr">TOTP</bdi>). يلزم إدخال رمز التحقق عند كل عملية تسجيل دخول جديدة.
          </p>

          <div className="flex flex-wrap items-center justify-between gap-4 p-4 bg-[#F7F8F5] rounded border border-[#E1E5DF]">
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-green-100 text-[#206452]"
              >
                ✓
              </span>
              <div>
                <div className="text-sm font-semibold text-[#182E2A]">
                  {`حالة الحماية: مفعلة ومحمية (${actor.name})`}
                </div>
                <div className="text-xs text-[#586B65]">
                  الحساب: <bdi dir="ltr" className="break-all">{actor.email}</bdi> • تطبيق المصادقة (<bdi dir="ltr">TOTP</bdi>) + رموز الاسترداد
                </div>
              </div>
            </div>

            <button
              ref={triggerButtonRef}
              type="button"
              onClick={() => {
                generationRef.current += 1;
                regeneratingRef.current = false;
                setIsRegeneratingCodes(false);
                setActionError(null);
                setActionSuccess(null);
                setNewCodes(null);
                setRegenError(null);
                setPasswordForCodes('');
                setShowRegenModal(true);
              }}
              className="px-4 py-2 text-sm font-medium text-[#15594B] bg-white border border-[#15594B] hover:bg-slate-50 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            >
              إعادة توليد رموز الاسترداد
            </button>
          </div>
        </section>

        {/* Active Sessions Section */}
        <section className="bg-white rounded-lg border border-[#E1E5DF] p-5 sm:p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="text-lg font-bold text-[#182E2A]">الأجهزة والجلسات النشطة</h2>
              <p className="text-sm text-[#586B65]">
                قائمة بجميع الأجهزة والمتصفحات التي تمتلك جلسة دخول سارية لحسابك.
              </p>
            </div>

            {sessions.filter((s) => !s.isCurrent).length > 0 && (
              <button
                type="button"
                disabled={isMutatingSession}
                onClick={handleRevokeOthers}
                className="px-3.5 py-2 text-sm font-medium text-[#A4262C] bg-red-50 hover:bg-red-100 border border-red-200 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#A4262C] min-h-[44px]"
              >
                إنهاء جميع الجلسات الأخرى
              </button>
            )}
          </div>

          <div className="divide-y divide-[#E1E5DF] border border-[#E1E5DF] rounded overflow-hidden">
            {sessions.map((session) => (
              <div
                key={session.id}
                className={`p-4 flex flex-wrap items-center justify-between gap-4 ${
                  session.isCurrent ? 'bg-blue-50/40' : 'bg-white'
                }`}
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="text-sm font-semibold text-[#182E2A]">
                      {session.isCurrent ? 'الجلسة الحالية' : 'جلسة متصلة'}
                    </span>
                    {session.isCurrent && (
                      <span className="text-xs px-2 py-0.5 bg-[#15594B] text-white rounded font-medium max-w-full">
                        هذا الجهاز
                      </span>
                    )}
                  </div>

                  <div className="text-xs text-[#586B65] flex flex-wrap gap-x-4 gap-y-1">
                    <span className="min-w-0 break-all">
                      المتصفح: <bdi dir="ltr" className="break-all">{session.userAgent}</bdi>
                    </span>
                    <span className="min-w-0 break-all">
                      عنوان <bdi dir="ltr">IP</bdi>: <bdi dir="ltr" className="break-all">{session.ipAddress}</bdi>
                    </span>
                    <span>
                      آخر نشاط (توقيت القاهرة): {formatCairoInstantArabic(session.updatedAt)}
                    </span>
                  </div>
                </div>

                {session.isCurrent ? (
                  <button
                    type="button"
                    disabled={isMutatingSession}
                    onClick={handleLogoutCurrentSession}
                    className="px-3 py-2 text-xs font-medium text-[#A4262C] hover:bg-red-50 border border-[#E1E5DF] hover:border-red-300 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#A4262C] min-h-[44px]"
                  >
                    تسجيل الخروج
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isMutatingSession}
                    onClick={() => handleRevoke(session.id)}
                    className="px-3 py-2 text-xs font-medium text-[#A4262C] hover:bg-red-50 border border-[#E1E5DF] hover:border-red-300 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#A4262C] min-h-[44px]"
                  >
                    إنهاء الجلسة
                  </button>
                )}
              </div>
            ))}

            {sessions.length === 0 && (
              <div className="p-4 text-center text-sm text-[#586B65]">لا توجد جلسات نشطة حالياً.</div>
            )}
          </div>
        </section>
      </div>

      {/* Accessible Dialog for Regenerating Backup Codes with Shell Isolation (R04-02) */}
      <AccessibleDialog
        isOpen={showRegenModal}
        onClose={closeRegenModal}
        isSubmitting={isRegeneratingCodes}
        allowEscapeWhileSubmitting
        printable={Boolean(newCodes)}
        dataTestId="recovery-codes-modal"
        ariaLabelledBy="regen-dialog-title"
        ariaDescribedBy="regen-dialog-desc"
        initialFocusRef={newCodes ? dismissCodesButtonRef : passwordInputRef}
        returnFocusRef={triggerButtonRef}
        contentClassName="w-full max-w-md bg-white rounded-lg shadow-xl border border-[#E1E5DF] p-5 sm:p-6 space-y-4 text-right"
      >
        <div className="flex items-center justify-between pb-2 border-b border-[#E1E5DF]">
          <AccessibleDialogTitle id="regen-dialog-title" className="text-lg font-bold text-[#182E2A]">
            إعادة توليد رموز الاسترداد
          </AccessibleDialogTitle>
          <button
            type="button"
            disabled={isRegeneratingCodes}
            onClick={closeRegenModal}
            aria-label="إغلاق النافذة"
            className="text-[#586B65] hover:text-[#182E2A] disabled:opacity-50 rounded p-1 min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-[#15594B] print:hidden"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        {regenError && (
          <div
            id="regen-codes-error"
            role="alert"
            aria-live="assertive"
            className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded flex items-center gap-2"
          >
            <span>{regenError}</span>
          </div>
        )}

        {!newCodes ? (
          <form onSubmit={handleRegenerateCodes} noValidate className="space-y-4">
            <AccessibleDialogDescription id="regen-dialog-desc" className="text-sm text-[#586B65]">
              لأسباب أمنية، يلزم تأكيد كلمة المرور الحالية قبل إلغاء الرموز السابقة وإصدار رموز جديدة.
            </AccessibleDialogDescription>

            <div>
              <label htmlFor="currentPassword" className="block text-sm font-medium text-[#182E2A] mb-1">
                كلمة المرور الحالية
              </label>
              <input
                ref={passwordInputRef}
                id="currentPassword"
                type="password"
                autoComplete="current-password"
                required
                autoFocus={!newCodes}
                disabled={isRegeneratingCodes}
                value={passwordForCodes}
                onChange={(e) => setPasswordForCodes(e.target.value)}
                aria-invalid={Boolean(regenError)}
                aria-describedby={regenError ? 'regen-codes-error' : undefined}
                className="w-full px-3 py-2 border border-[#E1E5DF] rounded text-[#182E2A] min-h-[44px] disabled:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              />
            </div>

            <div className="flex flex-wrap gap-2 justify-end pt-2">
              <button
                type="button"
                disabled={isRegeneratingCodes}
                onClick={closeRegenModal}
                className="px-4 py-2 text-sm text-[#586B65] hover:bg-slate-100 disabled:opacity-50 rounded min-h-[44px] focus:outline-none focus:ring-2 focus:ring-slate-400"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={isRegeneratingCodes}
                className="px-4 py-2 text-sm text-white bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 font-medium rounded min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              >
                {isRegeneratingCodes ? 'جارٍ التحقق...' : 'توليد رموز جديدة'}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <AccessibleDialogDescription id="regen-dialog-desc" className="text-sm text-[#206452] font-medium">
              تم إلغاء الرموز القديمة وتوليد {newCodes.length} رموز جديدة صالحة للاستخدام مرة واحدة:
            </AccessibleDialogDescription>

            <div
              data-sensitive="true"
              className="p-3 bg-slate-50 border border-[#E1E5DF] rounded font-mono text-xs grid grid-cols-2 gap-2 text-center"
              dir="ltr"
            >
              {newCodes.map((code, idx) => (
                <div
                  key={idx}
                  className="p-1.5 bg-white border border-slate-200 rounded tracking-wider select-all font-semibold"
                >
                  {code}
                </div>
              ))}
            </div>

            <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-[#A4262C] space-y-1">
              <div className="font-bold">تنبيه هام جداً:</div>
              <p>
                لن تظهر هذه الرموز مرة أخرى بعد إغلاق هذه النافذة! اطبعها أو احفظها في مكان آمن ومنفصل خارج هذا الجهاز.
              </p>
            </div>

            <div className="flex flex-wrap gap-2 justify-end pt-2 print:hidden">
              <button
                type="button"
                onClick={() => window.print()}
                className="px-4 py-2 text-sm font-medium text-[#15594B] bg-white border border-[#15594B] hover:bg-slate-50 rounded min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              >
                طباعة الرموز
              </button>
              <button
                ref={dismissCodesButtonRef}
                type="button"
                onClick={closeRegenModal}
                className="px-4 py-2 text-sm text-white bg-[#15594B] hover:bg-[#0E4338] rounded font-medium min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              >
                تم الحفظ والإغلاق
              </button>
            </div>
          </div>
        )}
      </AccessibleDialog>

      <ConfirmModal
        isOpen={Boolean(confirmSessionAction)}
        title={
          confirmSessionAction?.kind === 'logoutCurrent'
            ? 'تأكيد تسجيل الخروج'
            : confirmSessionAction?.kind === 'revokeOthers'
            ? 'إنهاء جميع الجلسات الأخرى'
            : 'تأكيد إنهاء الجلسة'
        }
        message={
          confirmSessionAction?.kind === 'logoutCurrent'
            ? 'هل ترغب في تسجيل الخروج من هذا الجهاز؟'
            : confirmSessionAction?.kind === 'revokeOthers'
            ? 'هل أنت متأكد من رغبتك في إنهاء جميع الجلسات الأخرى؟'
            : 'هل أنت متأكد من رغبتك في إنهاء هذه الجلسة؟ سيتم تسجيل خروج الجهاز فوراً.'
        }
        confirmLabel={confirmSessionAction?.kind === 'logoutCurrent' ? 'تسجيل الخروج' : 'إنهاء'}
        onCancel={() => setConfirmSessionAction(null)}
        onConfirm={() => {
          const pending = confirmSessionAction;
          setConfirmSessionAction(null);
          if (!pending) return;
          if (pending.kind === 'logoutCurrent') void executeLogoutCurrentSession();
          else if (pending.kind === 'revokeOthers') void executeRevokeOthers();
          else void executeRevoke(pending.sessionId);
        }}
      />
    </>
  );
}
