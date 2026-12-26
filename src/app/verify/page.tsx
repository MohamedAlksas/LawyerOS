'use client';

import React, { useState, useRef, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { twoFactor } from '@/lib/auth-client';
import { normalizeOtpDigits, parseAndValidateOtp } from '@/modules/identity/otp-input';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { DiwanMark } from '@/components/diwan-artwork';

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
    <main className="min-h-screen bg-[#F7F8F5] flex items-center justify-center p-4" dir="rtl" lang="ar-EG">
      <div className="w-full max-w-md bg-white rounded-[15px] shadow-xs border border-[#E1E5DF] p-6 sm:p-8 diwan-login-enter">
        <div className="text-center mb-6 space-y-2">
          <div
            className="w-12 h-12 mx-auto rounded-[9px] bg-[#102F2B] flex items-center justify-center select-none diwan-logo-enter"
            aria-hidden="true"
          >
            <DiwanMark className="w-7 h-7 text-[#EACA88]" />
          </div>
          <h1 className="text-2xl font-bold text-[#182E2A]">التحقق الثنائي</h1>
          <p className="text-sm text-[#586B65]">تأكيد الهوية عبر خطوة أمان إضافية</p>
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
            className={`flex-1 py-2 text-sm font-medium border-b-2 text-center transition-colors min-h-[44px] ${
              method === 'totp'
                ? 'border-[#15594B] text-[#15594B]'
                : 'border-transparent text-[#586B65] hover:text-[#182E2A]'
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
            className={`flex-1 py-2 text-sm font-medium border-b-2 text-center transition-colors min-h-[44px] ${
              method === 'backup'
                ? 'border-[#15594B] text-[#15594B]'
                : 'border-transparent text-[#586B65] hover:text-[#182E2A]'
            }`}
          >
            رمز استرداد للطوارئ
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          {method === 'totp' ? (
            <div id="verify-panel-totp" role="tabpanel" aria-labelledby="verify-tab-totp">
              <label htmlFor="totpCode" className="block text-sm font-medium text-[#182E2A] mb-1">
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
                className="w-full px-3 py-2 border border-[#74877E] rounded-[9px] text-[#182E2A] text-center tracking-widest text-xl font-mono bg-white focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent min-h-[44px]"
                placeholder="123456"
              />
              <div className="flex justify-between items-center text-xs text-[#586B65] mt-1.5">
                <span>أدخل الرمز من تطبيق المصادقة (يدعم الأرقام العربية والإنجليزية).</span>
                {totpCode.length > 0 && (() => {
                  const normalizedTotp = normalizeOtpDigits(totpCode).trim();
                  const digitCount = normalizedTotp.replace(/\D/g, '').length;
                  const hasInvalidChars = /[^\d\s-]/.test(normalizedTotp);
                  return (
                    <span
                      className={`font-mono font-medium ${hasInvalidChars ? 'text-[#A4262C]' : 'text-[#15594B]'}`}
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
              <label htmlFor="backupCode" className="block text-sm font-medium text-[#182E2A] mb-1">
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
                className="w-full px-3 py-2 border border-[#74877E] rounded-[9px] text-[#182E2A] text-center font-mono text-base bg-white focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent min-h-[44px]"
                placeholder="xxxxx-xxxxx"
              />
              <p className="text-xs text-[#586B65] mt-1.5">
                تنبيه: رموز الاسترداد صالحة للاستخدام مرة واحدة فقط للطوارئ.
              </p>
            </div>
          )}

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-2.5 px-4 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white font-semibold rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
          >
            {isLoading ? 'جارٍ التحقق...' : 'تأكيد ومتابعة'}
          </button>
        </form>

        <div className="mt-6 text-center">
          <button
            type="button"
            onClick={() =>
              router.push(returnTo !== '/' ? `/login?returnTo=${encodeURIComponent(returnTo)}` : '/login')
            }
            className="text-xs text-[#15594B] hover:underline min-h-[44px] inline-flex items-center justify-center p-2"
          >
            العودة إلى شاشة تسجيل الدخول
          </button>
        </div>
      </div>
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