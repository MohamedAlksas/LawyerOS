'use client';

import React, { useEffect, useState, useRef, useSyncExternalStore, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { signIn } from '@/lib/auth-client';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { DiwanMark } from '@/components/diwan-artwork';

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
  const [error, setError] = useState<string | null>(null);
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
    }
  }, [urlErrorCode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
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
          setError('تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.');
        } else if (res.error.status === 403) {
          setError('تعذر تسجيل الدخول حالياً. يرجى التحقق من حالة الحساب أو التواصل مع المسؤول.');
        } else if (typeof res.error.status === 'number' && res.error.status >= 500) {
          setError('حدث خطأ مؤقت في الخادم أثناء تسجيل الدخول. برجاء المحاولة مجدداً.');
        } else {
          // Generic sanitized error message (never reveals whether account exists)
          setError('البريد الإلكتروني أو كلمة المرور غير صحيحة.');
        }
        submittingRef.current = false;
        setIsLoading(false);
        requestAnimationFrame(() => {
          errorAlertRef.current?.focus();
        });
        return;
      }

      // Check if two factor redirect is required
      if (res.data && 'twoFactorRedirect' in res.data && res.data.twoFactorRedirect) {
        const verifyUrl = returnTo !== '/' ? `/verify?returnTo=${encodeURIComponent(returnTo)}` : '/verify';
        router.push(verifyUrl);
        router.refresh();
        if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
        navResetTimerRef.current = setTimeout(() => {
          submittingRef.current = false;
          setIsLoading(false);
        }, 3000);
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
      setError('حدث خطأ أثناء محاولة تسجيل الدخول. برجاء المحاولة مجدداً.');
      submittingRef.current = false;
      setIsLoading(false);
      requestAnimationFrame(() => {
        errorAlertRef.current?.focus();
      });
    }
  };

  const handlePasskeySignIn = async () => {
    if (submittingRef.current || passkeySupport !== 'supported') return;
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
          setError('تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.');
        } else if (
          code === 'AUTH_CANCELLED' ||
          code === 'ERROR_CEREMONY_ABORTED' ||
          code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' ||
          code === 'NotAllowedError' ||
          message === 'Auth cancelled'
        ) {
          setError('تم إلغاء التحقق بمفتاح المرور. يمكنك المحاولة مرة أخرى أو استخدام البريد الإلكتروني وكلمة المرور.');
        } else if (status === 403 && code === 'MFA_REQUIRED') {
          setError('المصادقة الثنائية إلزامية لهذا الحساب. يرجى تسجيل الدخول بكلمة المرور وإتمام التحقق الثنائي.');
        } else if (typeof status === 'number' && status >= 500) {
          setError('حدث خطأ مؤقت في الخادم أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بكلمة المرور.');
        } else {
          setError('تعذر تسجيل الدخول بمفتاح المرور. تأكد من استخدام مفتاح مسجل لهذا الحساب أو سجّل الدخول بكلمة المرور.');
        }
        submittingRef.current = false;
        setIsPasskeyLoading(false);
        requestAnimationFrame(() => {
          errorAlertRef.current?.focus();
        });
        return;
      }

      if (res?.data && 'twoFactorRedirect' in res.data && res.data.twoFactorRedirect) {
        const verifyUrl = returnTo !== '/' ? `/verify?returnTo=${encodeURIComponent(returnTo)}` : '/verify';
        router.push(verifyUrl);
        router.refresh();
        if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
        navResetTimerRef.current = setTimeout(() => {
          submittingRef.current = false;
          setIsPasskeyLoading(false);
        }, 3000);
        return;
      }

      router.push(returnTo);
      router.refresh();
      if (navResetTimerRef.current) clearTimeout(navResetTimerRef.current);
      navResetTimerRef.current = setTimeout(() => {
        submittingRef.current = false;
        setIsPasskeyLoading(false);
      }, 3000);
    } catch {
      setError('حدث خطأ أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بالبريد الإلكتروني وكلمة المرور.');
      submittingRef.current = false;
      setIsPasskeyLoading(false);
      requestAnimationFrame(() => {
        errorAlertRef.current?.focus();
      });
    }
  };

  return (
    <div className="w-full max-w-md bg-white rounded-[15px] shadow-xs border border-[#E1E5DF] p-6 sm:p-8 diwan-login-enter">
      <div className="text-center mb-6 space-y-2">
        <div
          className="w-12 h-12 mx-auto rounded-[9px] bg-[#102F2B] flex items-center justify-center select-none diwan-logo-enter"
          aria-hidden="true"
        >
          <DiwanMark className="w-7 h-7 text-[#EACA88]" />
        </div>
        <h1 className="text-2xl font-bold text-[#182E2A]">تسجيل الدخول</h1>
        <p className="text-sm text-[#586B65]">ديوان لإدارة مكتب المحاماة</p>
      </div>

      {(error || sessionBannerMessage) && (
        <div
          ref={errorAlertRef}
          id="login-error-alert"
          role="alert"
          tabIndex={-1}
          className="mb-4 p-3 bg-[#FFF4F4] border border-[#A4262C]/30 text-[#A4262C] text-sm rounded-[9px] flex items-center gap-2 focus:outline-none focus:ring-2 focus:ring-[#A4262C]"
        >
          <span>{error || sessionBannerMessage}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <label htmlFor="email" className="block text-sm font-medium text-[#182E2A] mb-1">
            البريد الإلكتروني
          </label>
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
            aria-invalid={Boolean(fieldErrors.email || error)}
            aria-describedby={fieldErrors.email ? 'login-email-error' : error ? 'login-error-alert' : undefined}
            className="w-full px-3 py-2 border border-[#74877E] rounded-[9px] text-[#182E2A] text-base bg-white focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent text-left min-h-[44px]"
            placeholder="lawyer@example.com"
          />
          {fieldErrors.email && (
            <p id="login-email-error" role="alert" className="mt-1 text-xs font-medium text-[#A4262C]">
              {fieldErrors.email}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="password" className="block text-sm font-medium text-[#182E2A] mb-1">
            كلمة المرور
          </label>
          <input
            ref={passwordInputRef}
            id="password"
            type="password"
            required
            autoComplete="current-password"
            dir="ltr"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
            }}
            aria-invalid={Boolean(fieldErrors.password || error)}
            aria-describedby={fieldErrors.password ? 'login-password-error' : error ? 'login-error-alert' : undefined}
            className="w-full px-3 py-2 border border-[#74877E] rounded-[9px] text-[#182E2A] text-base bg-white focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-transparent min-h-[44px]"
          />
          {fieldErrors.password && (
            <p id="login-password-error" role="alert" className="mt-1 text-xs font-medium text-[#A4262C]">
              {fieldErrors.password}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={isLoading || isPasskeyLoading}
          className="w-full py-2.5 px-4 bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 text-white font-semibold rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px]"
        >
          {isLoading ? 'جارٍ التحقق...' : 'تسجيل الدخول'}
        </button>
      </form>

      <div className="my-4 flex items-center gap-3" aria-hidden="true">
        <div className="h-px flex-1 bg-[#E1E5DF]" />
        <span className="text-xs text-[#586B65]">أو</span>
        <div className="h-px flex-1 bg-[#E1E5DF]" />
      </div>

      {passkeySupport === 'unsupported' ? (
        <p
          data-testid="passkey-unsupported-notice"
          className="text-xs text-[#586B65] bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] p-3 text-center leading-relaxed"
        >
          متصفحك الحالي لا يدعم مفاتيح المرور؛ يمكنك تسجيل الدخول بالبريد الإلكتروني وكلمة المرور أعلاه.
        </p>
      ) : (
        <div className="space-y-2">
          <button
            type="button"
            data-testid="passkey-signin-btn"
            disabled={isLoading || isPasskeyLoading || passkeySupport === 'checking'}
            onClick={handlePasskeySignIn}
            className="w-full py-2.5 px-4 bg-white hover:bg-[#F5F9F6] disabled:opacity-50 text-[#15594B] border border-[#15594B] font-semibold rounded-[9px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2 min-h-[44px] flex items-center justify-center gap-2"
          >
            <svg
              aria-hidden="true"
              className="w-4 h-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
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
          <p className="text-[11px] text-[#586B65] text-center leading-relaxed">
            يعتمد التحقق بالبصمة أو الوجه أو رمز قفل الجهاز على نظام التشغيل ولا يجمع ديوان أي بيانات حيوية.
          </p>
        </div>
      )}

      <div className="mt-6 text-center text-xs text-[#586B65]">
        تسجيل الدخول مخصص للمحامين والمساعدين المصرح لهم بمكتب المحاماة.
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <main className="min-h-screen bg-[#F7F8F5] flex items-center justify-center p-4" dir="rtl" lang="ar-EG">
      <Suspense fallback={null}>
        <LoginForm />
      </Suspense>
    </main>
  );
}