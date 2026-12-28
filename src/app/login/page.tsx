'use client';

import React, { useEffect, useState, useRef, useSyncExternalStore, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { signIn } from '@/lib/auth-client';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { DiwanAuthStage } from '@/components/diwan-launch-stage';

const noopSubscribe = () => () => {};
function getLoginPasskeySupportSnapshot(): 'supported' | 'unsupported' {
  return window.isSecureContext &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.get)
    ? 'supported'
    : 'unsupported';
}
function getPasskeySupportServerSnapshot(): 'checking' {
  return 'checking';
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = sanitizeReturnTo(searchParams.get('returnTo'));
  const urlErrorCode = searchParams.get('error');
  const sessionBannerMessage =
    urlErrorCode === 'session_inactive'
      ? 'تم قفل الجلسة بسبب عدم النشاط. يرجى تسجيل الدخول مجدداً.'
      : urlErrorCode === 'mfa_required'
        ? 'يلزم تسجيل الدخول وإتمام التحقق الثنائي للمتابعة.'
        : null;

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSource, setErrorSource] = useState<'password' | 'passkey'>('password');
  const passwordError = errorSource === 'password' && error;
  const [errorFocusTick, setErrorFocusTick] = useState(0);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [isLoading, setIsLoading] = useState(false);
  const [isPasskeyLoading, setIsPasskeyLoading] = useState(false);
  const passkeySupport = useSyncExternalStore(
    noopSubscribe,
    getLoginPasskeySupportSnapshot,
    getPasskeySupportServerSnapshot
  );
  const submittingRef = useRef(false);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const errorAlertRef = useRef<HTMLDivElement>(null);
  const pendingErrorFocusRef = useRef(false);
  const navResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (navResetTimerRef.current) {
        clearTimeout(navResetTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (urlErrorCode && submittingRef.current) {
      if (navResetTimerRef.current) {
        clearTimeout(navResetTimerRef.current);
        navResetTimerRef.current = null;
      }
      submittingRef.current = false;
      setIsLoading(false);
      setIsPasskeyLoading(false);
    }
  }, [urlErrorCode]);

  useEffect(() => {
    if (error && pendingErrorFocusRef.current && errorAlertRef.current) {
      pendingErrorFocusRef.current = false;
      errorAlertRef.current.focus();
    }
  }, [error, errorFocusTick]);

  const completeAuthNavigation = (
    data: unknown,
    setBusy: React.Dispatch<React.SetStateAction<boolean>>
  ) => {
    const requiresTwoFactor = Boolean(
      data && typeof data === 'object' && 'twoFactorRedirect' in data && data.twoFactorRedirect
    );
    const targetUrl = requiresTwoFactor
      ? returnTo !== '/'
        ? `/verify?returnTo=${encodeURIComponent(returnTo)}`
        : '/verify'
      : returnTo;
    router.push(targetUrl);
    router.refresh();
    if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
    navResetTimerRef.current = setTimeout(() => {
      submittingRef.current = false;
      setBusy(false);
    }, 3000);
  };

  const resetWithAuthError = (
    message: string,
    setBusy: React.Dispatch<React.SetStateAction<boolean>>
  ) => {
    setError(message);
    submittingRef.current = false;
    setBusy(false);
    pendingErrorFocusRef.current = true;
    setErrorFocusTick((n) => n + 1);
  };

  const handleSubmit = async (e: React.FormEvent, isIntroActive: boolean) => {
    e.preventDefault();
    if (isIntroActive || submittingRef.current) return;
    setErrorSource('password');
    setError(null);

    const trimmedEmail = email.trim().toLowerCase();
    const nextFieldErrors: { email?: string; password?: string } = {};
    if (!trimmedEmail) {
      nextFieldErrors.email = 'البريد الإلكتروني مطلوب.';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      nextFieldErrors.email = 'صيغة البريد الإلكتروني غير صحيحة.';
    }
    if (!password) {
      nextFieldErrors.password = 'كلمة المرور مطلوبة.';
    }

    if (nextFieldErrors.email || nextFieldErrors.password) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.email) emailInputRef.current?.focus();
      else passwordInputRef.current?.focus();
      return;
    }

    setFieldErrors({});
    submittingRef.current = true;
    setIsLoading(true);

    try {
      const res = await signIn.email({
        email: trimmedEmail,
        password,
      });

      if (res.error) {
        if (res.error.status === 429) {
          resetWithAuthError(
            'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.',
            setIsLoading
          );
        } else if (res.error.status === 403) {
          resetWithAuthError(
            'تعذر تسجيل الدخول حالياً. يرجى التحقق من حالة الحساب أو التواصل مع المسؤول.',
            setIsLoading
          );
        } else if (typeof res.error.status === 'number' && res.error.status >= 500) {
          resetWithAuthError(
            'حدث خطأ مؤقت في الخادم أثناء تسجيل الدخول. برجاء المحاولة مجدداً.',
            setIsLoading
          );
        } else {
          // Generic sanitized error message (never reveals whether account exists)
          resetWithAuthError('البريد الإلكتروني أو كلمة المرور غير صحيحة.', setIsLoading);
        }
        return;
      }

      completeAuthNavigation(res.data, setIsLoading);
    } catch {
      resetWithAuthError('حدث خطأ أثناء محاولة تسجيل الدخول. برجاء المحاولة مجدداً.', setIsLoading);
    }
  };

  const handlePasskeySignIn = async (isIntroActive: boolean) => {
    if (isIntroActive || submittingRef.current || passkeySupport !== 'supported') return;
    setErrorSource('passkey');
    setError(null);
    setFieldErrors({});
    submittingRef.current = true;
    setIsPasskeyLoading(true);

    try {
      const res = await signIn.passkey();
      if (res?.error) {
        const code =
          'code' in res.error && typeof res.error.code === 'string' ? res.error.code : '';
        const message =
          'message' in res.error && typeof res.error.message === 'string' ? res.error.message : '';
        const status = res.error.status;
        if (status === 429 || code === 'RATE_LIMITED') {
          resetWithAuthError(
            'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.',
            setIsPasskeyLoading
          );
        } else if (
          code === 'AUTH_CANCELLED' ||
          code === 'ERROR_CEREMONY_ABORTED' ||
          code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' ||
          code === 'NotAllowedError' ||
          message === 'Auth cancelled'
        ) {
          resetWithAuthError(
            'تم إلغاء التحقق بمفتاح المرور. يمكنك المحاولة مرة أخرى أو استخدام البريد الإلكتروني وكلمة المرور.',
            setIsPasskeyLoading
          );
        } else if (status === 403 && code === 'MFA_REQUIRED') {
          resetWithAuthError(
            'المصادقة الثنائية إلزامية لهذا الحساب. يرجى تسجيل الدخول بكلمة المرور وإتمام التحقق الثنائي.',
            setIsPasskeyLoading
          );
        } else if (typeof status === 'number' && status >= 500) {
          resetWithAuthError(
            'حدث خطأ مؤقت في الخادم أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بكلمة المرور.',
            setIsPasskeyLoading
          );
        } else {
          resetWithAuthError(
            'تعذر تسجيل الدخول بمفتاح المرور. تأكد من استخدام مفتاح مسجل لهذا الحساب أو سجّل الدخول بكلمة المرور.',
            setIsPasskeyLoading
          );
        }
        return;
      }

      completeAuthNavigation(res?.data, setIsPasskeyLoading);
    } catch {
      resetWithAuthError(
        'حدث خطأ أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بالبريد الإلكتروني وكلمة المرور.',
        setIsPasskeyLoading
      );
    }
  };

  return (
    <DiwanAuthStage playIntro>
      {({ isIntroActive }) => (
        <div data-diwan-stagger-root="true">
          <h1
            data-diwan-stagger-item="true"
            className="text-[1.45rem] font-bold text-[#102F2B] text-center mb-5"
          >
            تسجيل الدخول
          </h1>

          {!isIntroActive && (error || sessionBannerMessage) && (
            <div
              ref={errorAlertRef}
              id="login-error-alert"
              role="alert"
              tabIndex={-1}
              data-diwan-stagger-item="true"
              className="mb-4 p-3 bg-[#FFF4F4] border border-[#A4262C]/30 text-[#A4262C] text-sm rounded-[9px] flex items-center gap-2 focus:outline-[3px] focus:outline-solid focus:outline-[#A4262C] focus:outline-offset-2"
            >
              <span>{error || sessionBannerMessage}</span>
            </div>
          )}

          <form onSubmit={(e) => handleSubmit(e, isIntroActive)} noValidate>
            <fieldset disabled={isIntroActive} className="space-y-4 border-0 p-0 m-0 min-w-0">
              <div data-diwan-stagger-item="true">
                <label htmlFor="email" className="block text-sm font-semibold text-[#102F2B] mb-1.5">
                  البريد الإلكتروني
                </label>
                <div className="relative overflow-visible">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.65}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    focusable="false"
                    className="w-[20px] h-[20px] text-[#547269] pointer-events-none absolute right-[12px] top-1/2 -translate-y-1/2"
                  >
                    <rect x="2" y="4" width="20" height="16" rx="3" />
                    <path d="m3 6 9 7 9-7" />
                  </svg>
                  <input
                    ref={emailInputRef}
                    id="email"
                    type="email"
                    required
                    autoComplete="email"
                    dir="ltr"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                    }}
                    aria-invalid={Boolean(fieldErrors.email || passwordError)}
                    aria-describedby={fieldErrors.email ? 'login-email-error' : passwordError ? 'login-error-alert' : undefined}
                    className="w-full pr-[40px] pl-[12px] py-2 border border-[#74877E] rounded-[9px] text-[#102F2B] text-base bg-white focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 focus:border-[#11574B] text-left min-h-[44px]"
                    placeholder="lawyer@example.com"
                  />
                </div>
                {fieldErrors.email && (
                  <p id="login-email-error" role="alert" className="mt-1 text-sm font-medium text-[#A4262C]">
                    {fieldErrors.email}
                  </p>
                )}
              </div>

              <div data-diwan-stagger-item="true">
                <label htmlFor="password" className="block text-sm font-semibold text-[#102F2B] mb-1.5">
                  كلمة المرور
                </label>
                <div className="relative overflow-visible">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.65}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    focusable="false"
                    className="w-[20px] h-[20px] text-[#547269] pointer-events-none absolute right-[12px] top-1/2 -translate-y-1/2"
                  >
                    <rect x="4" y="10" width="16" height="12" rx="3" />
                    <path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2" />
                  </svg>
                  <input
                    ref={passwordInputRef}
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    dir="ltr"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                    }}
                    aria-invalid={Boolean(fieldErrors.password || passwordError)}
                    aria-describedby={fieldErrors.password ? 'login-password-error' : passwordError ? 'login-error-alert' : undefined}
                    className="w-full pr-[40px] pl-[48px] py-2 border border-[#74877E] rounded-[9px] text-[#102F2B] text-base bg-white focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 focus:border-[#11574B] text-left min-h-[44px]"
                  />
                  <button
                    type="button"
                    data-testid="password-visibility-toggle"
                    aria-label="إظهار كلمة المرور"
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((prev) => !prev)}
                    className="absolute left-[2px] top-1/2 -translate-y-1/2 inline-flex items-center justify-center min-w-[44px] min-h-[44px] w-[44px] h-[44px] rounded-[8px] text-[#547269] hover:bg-[#EDF3EC] hover:text-[#102F2B] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-0"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.65}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      focusable="false"
                      className="w-[20px] h-[20px]"
                    >
                      <path d="M2 12Q12-4 22 12 12 28 2 12Z" />
                      <circle cx="12" cy="12" r="3" />
                      {showPassword && <path d="M3 3L21 21" />}
                    </svg>
                  </button>
                </div>
                {fieldErrors.password && (
                  <p id="login-password-error" role="alert" className="mt-1 text-sm font-medium text-[#A4262C]">
                    {fieldErrors.password}
                  </p>
                )}
              </div>

              <div data-diwan-stagger-item="true" className="pt-1">
                <button
                  type="submit"
                  disabled={isLoading || isPasskeyLoading}
                  aria-busy={isLoading || undefined}
                  className={`w-full py-2.5 px-[12px] bg-[#11574B] hover:bg-[#0C4339] text-white font-semibold rounded-[9px] transition-colors inline-flex items-center justify-center gap-[8px] text-center focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] ${
                    isLoading ? 'opacity-50 cursor-wait' : isPasskeyLoading ? 'opacity-50 cursor-not-allowed' : ''
                  }`}
                >
                  <span>{isLoading ? 'جارٍ التحقق...' : 'دخول'}</span>
                  {!isLoading && (
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.8}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      focusable="false"
                      className="w-5 h-5 shrink-0"
                    >
                      <path d="M20 12H4m7-7-7 7 7 7" />
                    </svg>
                  )}
                </button>
              </div>

              <div data-diwan-stagger-item="true" className="space-y-4">
                <div className="flex items-center gap-3 pt-0.5" aria-hidden="true">
                  <div className="h-px flex-1 bg-[#E3C88F]/80" />
                  <span className="text-xs font-medium text-[#586E68]">أو</span>
                  <div className="h-px flex-1 bg-[#E3C88F]/80" />
                </div>

                {passkeySupport === 'unsupported' ? (
                  <p
                    data-testid="passkey-unsupported-notice"
                    className="text-xs text-[#586E68] bg-[#F5F6F2] border border-[#DFE6DF] rounded-[9px] p-3 text-center leading-relaxed"
                  >
                    متصفحك الحالي لا يدعم مفاتيح المرور؛ يمكنك تسجيل الدخول بالبريد الإلكتروني وكلمة المرور أعلاه.
                  </p>
                ) : (
                  <div className="space-y-2">
                    <button
                      type="button"
                      data-testid="passkey-signin-btn"
                      disabled={isIntroActive || isLoading || isPasskeyLoading || passkeySupport === 'checking'}
                      aria-busy={isPasskeyLoading || undefined}
                      onClick={() => handlePasskeySignIn(isIntroActive)}
                      className={`w-full py-2.5 px-[12px] bg-white hover:bg-[#F5F9F6] text-[#11574B] border border-[#74877E] font-semibold rounded-[9px] transition-colors inline-flex items-center justify-center gap-[8px] text-center focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] ${
                        isPasskeyLoading
                          ? 'opacity-50 cursor-wait'
                          : isIntroActive || isLoading || passkeySupport === 'checking'
                            ? 'opacity-50 cursor-not-allowed'
                            : ''
                      }`}
                    >
                      <svg
                        aria-hidden="true"
                        focusable="false"
                        className="w-[18px] h-[18px] shrink-0"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="8" cy="12" r="4" />
                        <path d="M12 12h9" />
                        <path d="M18 12v3" />
                        <path d="M21 12v2" />
                      </svg>
                      <span>{isPasskeyLoading ? 'جارٍ التحقق بمفتاح المرور...' : 'الدخول بمفتاح مرور'}</span>
                    </button>
                    <p className="text-xs text-[#586E68] text-center leading-relaxed">
                      يستخدم مفتاح المرور وسيلة التحقق المتاحة في نظام التشغيل دون تخزين أي بيانات حيوية في ديوان.
                    </p>
                  </div>
                )}
              </div>
            </fieldset>
          </form>

          <div
            data-diwan-stagger-item="true"
            className="mt-5 text-center text-sm text-[#586E68] leading-relaxed"
          >
            تسجيل الدخول مخصص للمحامين والمساعدين المصرح لهم بمكتب المحاماة.
          </div>
        </div>
      )}
    </DiwanAuthStage>
  );
}

export default function LoginPage() {
  return (
    <main className="min-h-dvh" dir="rtl" lang="ar-EG">
      <Suspense fallback={null}>
        <LoginForm />
      </Suspense>
    </main>
  );
}