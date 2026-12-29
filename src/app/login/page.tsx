'use client';

import React, { useEffect, useState, useRef, useSyncExternalStore, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { DiwanAuthStage } from '@/components/diwan-launch-stage';

type ExtendedPublicKeyCredentialRequestOptions = PublicKeyCredentialRequestOptions & {
  hints?: string[];
};

interface PasskeyRequestOptionsJSON {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: Array<{
    id: string;
    type: PublicKeyCredentialType;
    transports?: AuthenticatorTransport[];
  }>;
  extensions?: AuthenticationExtensionsClientInputs;
  hints?: string[];
}

function base64UrlToArrayBuffer(base64url: string): ArrayBuffer {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = window.atob(padded + '='.repeat(padLength));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function serializeAssertionCredential(credential: PublicKeyCredential) {
  const assertionResponse = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: arrayBufferToBase64Url(credential.rawId),
    type: credential.type,
    ...(credential.authenticatorAttachment
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
    response: {
      clientDataJSON: arrayBufferToBase64Url(assertionResponse.clientDataJSON),
      authenticatorData: arrayBufferToBase64Url(assertionResponse.authenticatorData),
      signature: arrayBufferToBase64Url(assertionResponse.signature),
      ...(assertionResponse.userHandle
        ? { userHandle: arrayBufferToBase64Url(assertionResponse.userHandle) }
        : {}),
    },
    clientExtensionResults:
      typeof credential.getClientExtensionResults === 'function'
        ? credential.getClientExtensionResults()
        : {},
  };
}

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
  const isIncompleteSignOutParam = searchParams.get('signout') === 'incomplete';
  const sessionBannerMessage =
    urlErrorCode === 'session_inactive'
      ? 'تم قفل الجلسة بسبب عدم النشاط. يرجى تسجيل الدخول مجدداً.'
      : urlErrorCode === 'mfa_required'
        ? 'يلزم تسجيل الدخول وإتمام التحقق الثنائي للمتابعة.'
        : null;

  const [signoutRetryState, setSignoutRetryState] = useState<
    'idle' | 'incomplete' | 'retrying' | 'confirmed' | 'failed'
  >(() => (isIncompleteSignOutParam ? 'incomplete' : 'idle'));
  const [signoutRetryError, setSignoutRetryError] = useState<string | null>(null);
  const [prevSignoutParam, setPrevSignoutParam] = useState(isIncompleteSignOutParam);
  if (prevSignoutParam !== isIncompleteSignOutParam) {
    setPrevSignoutParam(isIncompleteSignOutParam);
    setSignoutRetryState(isIncompleteSignOutParam ? 'incomplete' : 'idle');
    setSignoutRetryError(null);
  }
  const retryingSignoutRef = useRef(false);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberBrowser, setRememberBrowser] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSource, setErrorSource] = useState<'password' | 'passkey'>('password');
  const passwordError = errorSource === 'password' && error;
  const [errorFocusTick, setErrorFocusTick] = useState(0);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [isLoading, setIsLoading] = useState(false);
  const [passkeyLoadingMode, setPasskeyLoadingMode] = useState<'default' | 'hybrid' | null>(null);
  const isPasskeyLoading = passkeyLoadingMode !== null;
  const clearPasskeyLoading = () => setPasskeyLoadingMode(null);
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
      setPasskeyLoadingMode(null);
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
    clearBusy: () => void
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
      clearBusy();
    }, 3000);
  };

  const resetWithAuthError = (
    message: string,
    clearBusy: () => void
  ) => {
    setError(message);
    submittingRef.current = false;
    clearBusy();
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
    const clearLoading = () => setIsLoading(false);

    try {
      const res = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: trimmedEmail,
          password,
          rememberBrowser,
        }),
      });

      if (!res.ok) {
        if (res.status === 429) {
          resetWithAuthError(
            'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.',
            clearLoading
          );
        } else if (res.status === 403) {
          resetWithAuthError(
            'تعذر تسجيل الدخول حالياً. يرجى التحقق من حالة الحساب أو التواصل مع المسؤول.',
            clearLoading
          );
        } else if (res.status >= 500) {
          resetWithAuthError(
            'حدث خطأ مؤقت في الخادم أثناء تسجيل الدخول. برجاء المحاولة مجدداً.',
            clearLoading
          );
        } else {
          // Generic sanitized error message (never reveals whether account exists)
          resetWithAuthError('البريد الإلكتروني أو كلمة المرور غير صحيحة.', clearLoading);
        }
        return;
      }

      const data: unknown = await res.json().catch(() => ({}));
      completeAuthNavigation(data, clearLoading);
    } catch {
      resetWithAuthError('حدث خطأ أثناء محاولة تسجيل الدخول. برجاء المحاولة مجدداً.', clearLoading);
    }
  };

  const handlePasskeySignIn = async (isIntroActive: boolean, mode: 'default' | 'hybrid') => {
    if (isIntroActive || submittingRef.current || passkeySupport !== 'supported') return;
    setErrorSource('passkey');
    setError(null);
    setFieldErrors({});
    submittingRef.current = true;
    setPasskeyLoadingMode(mode);

    try {
      const optionsUrl =
        mode === 'hybrid'
          ? '/api/auth/passkey/generate-authenticate-options?hint=hybrid'
          : '/api/auth/passkey/generate-authenticate-options';

      const optionsRes = await fetch(optionsUrl, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });

      if (!optionsRes.ok) {
        const optionsError = (await optionsRes.json().catch(() => ({}))) as { code?: string };
        if (optionsRes.status === 429 || optionsError.code === 'RATE_LIMITED') {
          resetWithAuthError(
            'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.',
            clearPasskeyLoading
          );
        } else if (optionsRes.status >= 500) {
          resetWithAuthError(
            'حدث خطأ مؤقت في الخادم أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بكلمة المرور.',
            clearPasskeyLoading
          );
        } else {
          resetWithAuthError(
            'تعذر تسجيل الدخول بمفتاح المرور. تأكد من استخدام مفتاح مسجل لهذا الحساب أو سجّل الدخول بكلمة المرور.',
            clearPasskeyLoading
          );
        }
        return;
      }

      const options = (await optionsRes.json()) as PasskeyRequestOptionsJSON;
      if (!options || typeof options.challenge !== 'string' || !options.challenge) {
        resetWithAuthError(
          'تعذر تسجيل الدخول بمفتاح المرور. يرجى المحاولة مرة أخرى أو استخدام كلمة المرور.',
          clearPasskeyLoading
        );
        return;
      }

      const publicKey: ExtendedPublicKeyCredentialRequestOptions = {
        challenge: base64UrlToArrayBuffer(options.challenge),
        ...(options.rpId ? { rpId: options.rpId } : {}),
        ...(typeof options.timeout === 'number' ? { timeout: options.timeout } : {}),
        ...(options.userVerification ? { userVerification: options.userVerification } : {}),
        ...(options.extensions ? { extensions: options.extensions } : {}),
        ...(Array.isArray(options.allowCredentials)
          ? {
              allowCredentials: options.allowCredentials.map((cred) => ({
                type: cred.type,
                id: base64UrlToArrayBuffer(cred.id),
                ...(cred.transports ? { transports: cred.transports } : {}),
              })),
            }
          : {}),
        ...(Array.isArray(options.hints) && options.hints.length > 0
          ? { hints: options.hints }
          : {}),
      };

      const credential = (await navigator.credentials.get({
        publicKey,
      })) as PublicKeyCredential | null;

      if (!credential || credential.type !== 'public-key' || !('response' in credential)) {
        resetWithAuthError(
          'تم إلغاء التحقق بمفتاح المرور. يمكنك المحاولة مرة أخرى أو استخدام البريد الإلكتروني وكلمة المرور.',
          clearPasskeyLoading
        );
        return;
      }

      const serialized = serializeAssertionCredential(credential);

      const verifyRes = await fetch('/api/auth/passkey/verify-authentication', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          response: serialized,
          rememberBrowser,
        }),
      });

      const verifyData = (await verifyRes.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
        twoFactorRedirect?: boolean;
        authMethod?: string;
        rememberBrowserExpiresAt?: string | null;
      };

      if (!verifyRes.ok) {
        const code = typeof verifyData.code === 'string' ? verifyData.code : '';
        if (verifyRes.status === 429 || code === 'RATE_LIMITED') {
          resetWithAuthError(
            'تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.',
            clearPasskeyLoading
          );
        } else if (code === 'PASSKEY_UV_REQUIRED') {
          resetWithAuthError(
            'يتطلب تسجيل الدخول بمفتاح المرور تأكيد البصمة أو الوجه أو رمز قفل الجهاز. يمكنك المحاولة مرة أخرى أو استخدام البريد الإلكتروني وكلمة المرور ورمز التحقق.',
            clearPasskeyLoading
          );
        } else if (verifyRes.status === 403 && code === 'MFA_REQUIRED') {
          resetWithAuthError(
            'المصادقة الثنائية إلزامية لهذا الحساب. يرجى تسجيل الدخول بكلمة المرور وإتمام التحقق الثنائي.',
            clearPasskeyLoading
          );
        } else if (verifyRes.status >= 500) {
          resetWithAuthError(
            'حدث خطأ مؤقت في الخادم أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بكلمة المرور.',
            clearPasskeyLoading
          );
        } else {
          resetWithAuthError(
            'تعذر تسجيل الدخول بمفتاح المرور. تأكد من استخدام مفتاح مسجل لهذا الحساب أو سجّل الدخول بكلمة المرور.',
            clearPasskeyLoading
          );
        }
        return;
      }

      completeAuthNavigation(verifyData, clearPasskeyLoading);
    } catch (err) {
      if (
        err instanceof DOMException &&
        (err.name === 'AbortError' || err.name === 'NotAllowedError')
      ) {
        resetWithAuthError(
          mode === 'hybrid'
            ? 'تم إلغاء التحقق بمفتاح المرور أو تعذر الاتصال بالهاتف. تأكد من تفعيل البلوتوث وقرب الهاتف وحاول مجدداً أو استخدم كلمة المرور.'
            : 'تم إلغاء التحقق بمفتاح المرور. يمكنك المحاولة مرة أخرى أو استخدام البريد الإلكتروني وكلمة المرور.',
          clearPasskeyLoading
        );
        return;
      }
      resetWithAuthError(
        'حدث خطأ أثناء التحقق بمفتاح المرور. يمكنك تسجيل الدخول بالبريد الإلكتروني وكلمة المرور.',
        clearPasskeyLoading
      );
    }
  };

  const handleRetrySignOutRevocation = async () => {
    if (retryingSignoutRef.current || signoutRetryState === 'retrying') return;
    retryingSignoutRef.current = true;
    setSignoutRetryError(null);
    setSignoutRetryState('retrying');
    try {
      const res = await fetch('/api/auth/sign-out', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ retryRevocation: true }),
      });
      const rawPayload: unknown = await res.json().catch(() => null);
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : null;
      if (
        res.ok &&
        payload?.serverRevocationConfirmed === true &&
        payload?.revocationTargetFound === true
      ) {
        setSignoutRetryError(null);
        setSignoutRetryState('confirmed');
      } else {
        setSignoutRetryError(
          payload?.code === 'SIGN_OUT_RETRY_TARGET_MISSING' &&
            typeof payload.error === 'string' &&
            payload.error.trim().length > 0
            ? payload.error
            : null
        );
        setSignoutRetryState('failed');
      }
    } catch {
      setSignoutRetryError(null);
      setSignoutRetryState('failed');
    } finally {
      retryingSignoutRef.current = false;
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

          {!isIntroActive &&
            (signoutRetryState === 'incomplete' ||
              signoutRetryState === 'retrying' ||
              signoutRetryState === 'failed') && (
              <div
                role="alert"
                aria-live="assertive"
                data-testid="signout-incomplete-banner"
                data-diwan-stagger-item="true"
                className="mb-4 p-3.5 bg-[#FDF6E7] border border-[#D4A44C] text-[#66460F] text-sm rounded-[9px] space-y-2.5 leading-relaxed break-words"
              >
                <p className="font-semibold">
                  تم تسجيل الخروج من هذا الجهاز، لكن تعذر تأكيد إلغاء التذكّر على الخادم.
                </p>
                {signoutRetryState === 'failed' && (
                  <p className="text-xs text-[#66460F]">
                    {signoutRetryError ||
                      'تعذرت إعادة المحاولة حالياً. يرجى المحاولة مجدداً أو تسجيل الدخول ثم إلغاء المتصفحات المتذكَّرة من «الإعدادات ← الأمان».'}
                  </p>
                )}
                <button
                  type="button"
                  data-testid="signout-retry-btn"
                  disabled={signoutRetryState === 'retrying'}
                  aria-busy={signoutRetryState === 'retrying' || undefined}
                  onClick={() => void handleRetrySignOutRevocation()}
                  className={`w-full py-2 px-3 bg-white hover:bg-[#F5F9F6] text-[#11574B] border border-[#74877E] text-sm font-semibold rounded-[9px] transition-colors focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] ${
                    signoutRetryState === 'retrying' ? 'opacity-60 cursor-wait' : ''
                  }`}
                >
                  {signoutRetryState === 'retrying'
                    ? 'جارٍ التأكيد...'
                    : 'إعادة محاولة تأكيد الإلغاء'}
                </button>
              </div>
            )}

          {!isIntroActive && signoutRetryState === 'confirmed' && (
            <div
              role="status"
              aria-live="polite"
              data-testid="signout-retry-success"
              data-diwan-stagger-item="true"
              className="mb-4 p-3 bg-[#EDF7F3] border border-[#206452]/30 text-[#206452] text-sm font-medium rounded-[9px] leading-relaxed break-words"
            >
              تم تأكيد إلغاء التذكّر وإنهاء الجلسات على الخادم بنجاح.
            </div>
          )}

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
                  <div className="space-y-2.5">
                    <button
                      type="button"
                      data-testid="passkey-signin-btn"
                      disabled={isIntroActive || isLoading || isPasskeyLoading || passkeySupport === 'checking'}
                      aria-busy={passkeyLoadingMode === 'default' || undefined}
                      onClick={() => handlePasskeySignIn(isIntroActive, 'default')}
                      className={`w-full py-2.5 px-[12px] bg-white hover:bg-[#F5F9F6] text-[#11574B] border border-[#74877E] font-semibold rounded-[9px] transition-colors inline-flex items-center justify-center gap-[8px] text-center focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] ${
                        passkeyLoadingMode === 'default'
                          ? 'opacity-50 cursor-wait'
                          : isIntroActive || isLoading || isPasskeyLoading || passkeySupport === 'checking'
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
                      <span className="break-words">
                        {passkeyLoadingMode === 'default'
                          ? 'جارٍ التحقق بمفتاح المرور...'
                          : 'الدخول بمفتاح مرور'}
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="mobile-passkey-signin-btn"
                      disabled={isIntroActive || isLoading || isPasskeyLoading || passkeySupport === 'checking'}
                      aria-busy={passkeyLoadingMode === 'hybrid' || undefined}
                      onClick={() => handlePasskeySignIn(isIntroActive, 'hybrid')}
                      className={`w-full py-2.5 px-[12px] bg-[#F5F9F6] hover:bg-[#E9F3ED] text-[#11574B] border border-[#74877E] font-semibold rounded-[9px] transition-colors inline-flex items-center justify-center gap-[8px] text-center focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] ${
                        passkeyLoadingMode === 'hybrid'
                          ? 'opacity-50 cursor-wait'
                          : isIntroActive || isLoading || isPasskeyLoading || passkeySupport === 'checking'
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
                        <rect x="6" y="2" width="12" height="20" rx="2" />
                        <path d="M12 18h.01" />
                      </svg>
                      <span className="break-words">
                        {passkeyLoadingMode === 'hybrid'
                          ? 'جارٍ فتح رمز التحقق للهاتف...'
                          : 'الدخول باستخدام الموبايل'}
                      </span>
                    </button>

                    <p
                      data-testid="mobile-passkey-instructions"
                      className="text-xs text-[#586E68] text-right leading-relaxed bg-[#F5F6F2] border border-[#DFE6DF] rounded-[9px] p-2.5"
                    >
                      للدخول من هاتف <bdi dir="ltr">Android</bdi>: اختر جهازاً آخر / هاتفك عند ظهور نافذة المتصفح، وامسح رمز <bdi dir="ltr">QR</bdi> الذي يولّده المتصفح، وأبقِ البلوتوث مفعّلاً بالقرب من الحاسوب، ثم أكّد قفل شاشة الهاتف (البصمة أو الوجه أو الرقم السري).
                    </p>
                  </div>
                )}
              </div>

              <div
                data-diwan-stagger-item="true"
                className="rounded-[9px] border border-[#DFE6DF] bg-[#FBFBF9] p-3 space-y-2"
              >
                <label
                  htmlFor="remember-browser"
                  className="flex items-start gap-2.5 cursor-pointer min-h-[44px] py-1"
                >
                  <input
                    id="remember-browser"
                    type="checkbox"
                    data-testid="remember-browser-checkbox"
                    checked={rememberBrowser}
                    onChange={(e) => setRememberBrowser(e.target.checked)}
                    aria-describedby="remember-browser-warning"
                    className="mt-1 h-5 w-5 shrink-0 accent-[#11574B] rounded border border-[#74877E] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2"
                  />
                  <span className="text-sm font-semibold text-[#102F2B] leading-snug break-words min-w-0">
                    تذكّر هذا الجهاز لمدة ٧ أيام
                    <span className="block text-xs font-normal text-[#586E68] mt-0.5">
                      يسري عند الدخول بكلمة المرور أو بمفتاح المرور.
                    </span>
                  </span>
                </label>
                <p
                  id="remember-browser-warning"
                  className="text-xs text-[#735116] bg-[#FDF6E7] border border-[#E3C88F] rounded-[7px] p-2.5 leading-relaxed break-words"
                >
                  تنبيه: أي شخص يستخدم نفس ملف المتصفح على هذا الجهاز يمكنه فتح ديوان لمدة ٧ أيام دون إعادة تسجيل الدخول، خصوصاً على جهاز كمبيوتر مفتوح دون قفل شاشة <bdi dir="ltr">Windows</bdi>. ينتهي التذكّر عند مسح ملفات الارتباط أو تسجيل الخروج أو إلغائه من إعدادات الأمان، ولا يُشارك مع متصفحات أخرى أو النوافذ الخاصة أو مستخدمي <bdi dir="ltr">Windows</bdi> الآخرين.
                </p>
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