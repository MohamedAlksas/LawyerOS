'use client';

import React, { useState, useRef, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { twoFactor } from '@/lib/auth-client';
import { normalizeOtpDigits, parseAndValidateOtp } from '@/modules/identity/otp-input';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { DiwanAuthStage } from '@/components/diwan-launch-stage';

function formatVerifyError(error: { status?: number; code?: string }, fallback: string): string {
  if (error.code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE') {
    return 'تم استنفاد عدد المحاولات المسموح به لهذا الرمز. برجاء العودة إلى شاشة تسجيل الدخول وطلب جلسة تحقق جديدة.';
  }
  if (error.status === 429 || error.code === 'ACCOUNT_TEMPORARILY_LOCKED') {
    return 'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.';
  }
  if (error.status === 403) {
    return 'تعذر التحقق من أمان الحساب حالياً. برجاء العودة لتسجيل الدخول أو التواصل مع المسؤول.';
  }
  if (typeof error.status === 'number' && error.status >= 500) {
    return 'حدث خطأ مؤقت في الخادم أثناء التحقق. برجاء المحاولة مجدداً.';
  }
  if (error.code === 'INVALID_TWO_FACTOR_COOKIE' || (error.status === 401 && !error.code)) {
    return 'انتهت صلاحية جلسة التحقق الثنائي. برجاء العودة لتسجيل الدخول مجدداً.';
  }
  return fallback;
}

function VerifyForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = sanitizeReturnTo(searchParams.get('returnTo'));

  const [method, setMethod] = useState<'totp' | 'backup'>('totp');
  const [totpCode, setTotpCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const submittingRef = useRef(false);
  const totpTabRef = useRef<HTMLButtonElement>(null);
  const backupTabRef = useRef<HTMLButtonElement>(null);
  const totpInputRef = useRef<HTMLInputElement>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);
  const navResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    totpInputRef.current?.focus();
    return () => {
      if (navResetTimerRef.current) {
        clearTimeout(navResetTimerRef.current);
      }
    };
  }, []);

  const handleMethodTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    let nextMethod: 'totp' | 'backup' | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      nextMethod = method === 'totp' ? 'backup' : 'totp';
    } else if (e.key === 'Home') {
      nextMethod = 'totp';
    } else if (e.key === 'End') {
      nextMethod = 'backup';
    }
    if (!nextMethod) return;
    e.preventDefault();
    setMethod(nextMethod);
    setError(null);
    if (nextMethod === 'totp') totpTabRef.current?.focus();
    else backupTabRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);

    if (method === 'totp') {
      const validation = parseAndValidateOtp(totpCode);
      if (!validation.valid) {
        setError(validation.message);
        totpInputRef.current?.focus();
        return;
      }

      submittingRef.current = true;
      setIsLoading(true);
      try {
        const res = await twoFactor.verifyTotp({
          code: validation.normalizedCode,
        });

        if (res.error) {
          setError(formatVerifyError(res.error, 'رمز التحقق غير صحيح أو انتهت صلاحيته.'));
          submittingRef.current = false;
          setIsLoading(false);
          requestAnimationFrame(() => {
            totpInputRef.current?.focus();
          });
          return;
        }

        router.push(returnTo);
        router.refresh();
        if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
        navResetTimerRef.current = setTimeout(() => {
          submittingRef.current = false;
          setIsLoading(false);
        }, 3000);
      } catch {
        setError('حدث خطأ أثناء الاتصال بالخادم للتحقق من الرمز. برجاء المحاولة مجدداً.');
        submittingRef.current = false;
        setIsLoading(false);
        requestAnimationFrame(() => {
          totpInputRef.current?.focus();
        });
      }
    } else {
      const trimmed = normalizeOtpDigits(backupCode).trim();
      if (!trimmed) {
        setError('يرجى إدخال رمز الاسترداد.');
        backupInputRef.current?.focus();
        return;
      }

      submittingRef.current = true;
      setIsLoading(true);
      try {
        const res = await twoFactor.verifyBackupCode({
          code: trimmed,
        });

        if (res.error) {
          setError(formatVerifyError(res.error, 'رمز الاسترداد غير صحيح أو تم استخدامه مسبقاً.'));
          submittingRef.current = false;
          setIsLoading(false);
          requestAnimationFrame(() => {
            backupInputRef.current?.focus();
          });
          return;
        }

        router.push(returnTo);
        router.refresh();
        if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
        navResetTimerRef.current = setTimeout(() => {
          submittingRef.current = false;
          setIsLoading(false);
        }, 3000);
      } catch {
        setError('حدث خطأ أثناء الاتصال بالخادم للتحقق من الرمز. برجاء المحاولة مجدداً.');
        submittingRef.current = false;
        setIsLoading(false);
        requestAnimationFrame(() => {
          backupInputRef.current?.focus();
        });
      }
    }
  };

  return (
    <main className="min-h-dvh" dir="rtl" lang="ar-EG">
      <DiwanAuthStage playIntro={false}>
        <div>
          <div className="text-center mb-5 space-y-1.5">
            <h1 className="text-[1.45rem] font-bold text-[#102F2B]">التحقق الثنائي</h1>
            <p className="text-sm text-[#586E68]">تأكيد الهوية عبر خطوة أمان إضافية</p>
          </div>

          {error && (
            <div
              id="verify-error-alert"
              role="alert"
              className="mb-4 p-3 bg-[#FFF4F4] border border-[#A4262C]/30 text-[#A4262C] text-sm rounded-[9px] flex items-center gap-2"
            >
              <span>{error}</span>
            </div>
          )}

          <div className="flex border-b border-[#E1E5DF] mb-5" role="tablist" aria-label="طريقة التحقق">
            <button
              ref={totpTabRef}
              id="verify-tab-totp"
              type="button"
              role="tab"
              aria-selected={method === 'totp'}
              aria-controls={method === 'totp' ? 'verify-panel-totp' : undefined}
              tabIndex={method === 'totp' ? 0 : -1}
              onClick={() => {
                setMethod('totp');
                setError(null);
              }}
              onKeyDown={handleMethodTabKeyDown}
              className={`flex-1 py-2 text-sm font-medium border-b-2 text-center transition-colors min-h-[44px] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 ${
                method === 'totp'
                  ? 'border-[#11574B] text-[#11574B] font-semibold'
                  : 'border-transparent text-[#586E68] hover:text-[#102F2B]'
              }`}
            >
              رمز تطبيق المصادقة (<bdi dir="ltr">TOTP</bdi>)
            </button>
            <button
              ref={backupTabRef}
              id="verify-tab-backup"
              type="button"
              role="tab"
              aria-selected={method === 'backup'}
              aria-controls={method === 'backup' ? 'verify-panel-backup' : undefined}
              tabIndex={method === 'backup' ? 0 : -1}
              onClick={() => {
                setMethod('backup');
                setError(null);
              }}
              onKeyDown={handleMethodTabKeyDown}
              className={`flex-1 py-2 text-sm font-medium border-b-2 text-center transition-colors min-h-[44px] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 ${
                method === 'backup'
                  ? 'border-[#11574B] text-[#11574B] font-semibold'
                  : 'border-transparent text-[#586E68] hover:text-[#102F2B]'
              }`}
            >
              رمز استرداد للطوارئ
            </button>
          </div>

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {method === 'totp' ? (
              <div id="verify-panel-totp" role="tabpanel" aria-labelledby="verify-tab-totp">
                <label htmlFor="totpCode" className="block text-sm font-semibold text-[#102F2B] mb-1.5">
                  رمز التحقق المكوّن من 6 أرقام
                </label>
                <input
                  ref={totpInputRef}
                  id="totpCode"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  dir="ltr"
                  value={totpCode}
                  onChange={(e) => {
                    setTotpCode(e.target.value);
                    if (error) setError(null);
                  }}
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? 'verify-error-alert' : undefined}
                  className="w-full px-[12px] py-2 border border-[#74877E] rounded-[9px] text-[#102F2B] text-center tracking-widest text-xl font-mono bg-white focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 focus:border-[#11574B] min-h-[44px]"
                  placeholder="123456"
                />
                <div className="flex flex-wrap justify-between items-center gap-2 text-sm text-[#586E68] mt-1.5">
                  <span>أدخل الرمز من تطبيق المصادقة (يدعم الأرقام العربية والإنجليزية).</span>
                  {totpCode.length > 0 && (() => {
                    const normalizedTotp = normalizeOtpDigits(totpCode).trim();
                    const digitCount = normalizedTotp.replace(/\D/g, '').length;
                    const hasInvalidChars = /[^\d\s-]/.test(normalizedTotp);
                    return (
                      <span
                        className={`font-mono font-medium ${hasInvalidChars ? 'text-[#A4262C]' : 'text-[#11574B]'}`}
                        dir="ltr"
                      >
                        <bdi dir="ltr">{hasInvalidChars ? `${digitCount}/6 (!)` : `${digitCount}/6`}</bdi>
                      </span>
                    );
                  })()}
                </div>
              </div>
            ) : (
              <div id="verify-panel-backup" role="tabpanel" aria-labelledby="verify-tab-backup">
                <label htmlFor="backupCode" className="block text-sm font-semibold text-[#102F2B] mb-1.5">
                  رمز الاسترداد المطبوع
                </label>
                <input
                  ref={backupInputRef}
                  id="backupCode"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  dir="ltr"
                  value={backupCode}
                  onChange={(e) => {
                    setBackupCode(e.target.value);
                    if (error) setError(null);
                  }}
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? 'verify-error-alert' : undefined}
                  className="w-full px-[12px] py-2 border border-[#74877E] rounded-[9px] text-[#102F2B] text-center font-mono text-base bg-white focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 focus:border-[#11574B] min-h-[44px]"
                  placeholder="xxxxx-xxxxx"
                />
                <p className="text-sm text-[#586E68] mt-1.5">
                  تنبيه: رموز الاسترداد صالحة للاستخدام مرة واحدة فقط للطوارئ.
                </p>
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-2.5 px-4 bg-[#11574B] hover:bg-[#0C4339] disabled:opacity-50 text-white font-semibold rounded-[9px] transition-colors focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px]"
            >
              {isLoading ? 'جارٍ التحقق...' : 'تأكيد ومتابعة'}
            </button>
          </form>

          <div className="mt-5 text-center">
            <button
              type="button"
              onClick={() =>
                router.push(returnTo !== '/' ? `/login?returnTo=${encodeURIComponent(returnTo)}` : '/login')
              }
              className="text-sm text-[#11574B] font-medium hover:underline min-h-[44px] inline-flex items-center justify-center px-3 py-2 rounded-[8px] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
            >
              العودة إلى شاشة تسجيل الدخول
            </button>
          </div>
        </div>
      </DiwanAuthStage>
    </main>
  );
}

export default function VerifyPage() {
  return (
    <Suspense fallback={null}>
      <VerifyForm />
    </Suspense>
  );
}