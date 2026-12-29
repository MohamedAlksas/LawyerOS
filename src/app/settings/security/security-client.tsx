'use client';

import React, { useState, useRef, useCallback, useEffect, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { passkey as passkeyClient, signOutAndReset } from '@/lib/auth-client';
import { normalizeOtpDigits, parseAndValidateOtp } from '@/modules/identity/otp-input';
import { ConfirmModal } from '@/components/confirm-modal';
import {
  AccessibleDialog,
  AccessibleDialogDescription,
  AccessibleDialogTitle,
} from '@/components/accessible-dialog';
import { formatCairoInstantArabic } from '@/lib/cairo-date';
import { clearSearchSessionStore } from '@/lib/search-session-store';
import { bypassBeforeUnload } from '@/components/navigation-guard';
import type { SerializedRememberedBrowserSummary } from '@/modules/identity/remembered-browsers';
import {
  revokeSessionAction,
  revokeOtherSessionsAction,
  revokeRememberedBrowserAction,
  revokeAllRememberedBrowsersAction,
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

interface PasskeyItem {
  id: string;
  name: string | null;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string | null;
  providerLabel: string | null;
}

interface SecurityClientProps {
  initialSessions: SessionItem[];
  initialPasskeys: PasskeyItem[];
  initialRememberedBrowsers: SerializedRememberedBrowserSummary[];
  initialSessionFreshUntil: string | null;
  actor: {
    name: string;
    email: string;
    role: string;
    twoFactorVerified: boolean;
  };
}

function formatRememberedAuthMethod(authMethod: string): string {
  if (authMethod === 'passkey_uv') return 'مفتاح مرور (تحقق الجهاز)';
  if (authMethod === 'password_totp') return 'كلمة مرور + رمز تحقق';
  return 'مصادقة موثقة';
}

const noopSubscribe = () => () => {};
function getSecurityPasskeySupportSnapshot(): 'supported' | 'unsupported' {
  return window.isSecureContext &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.create)
    ? 'supported'
    : 'unsupported';
}
function getPasskeySupportServerSnapshot(): 'checking' {
  return 'checking';
}

export default function SecurityClient({
  initialSessions,
  initialPasskeys,
  initialRememberedBrowsers,
  initialSessionFreshUntil,
  actor,
}: SecurityClientProps) {
  const router = useRouter();
  const [sessions, setSessions] = useState<SessionItem[]>(initialSessions);
  const [prevInitialSessions, setPrevInitialSessions] = useState<SessionItem[]>(initialSessions);
  if (prevInitialSessions !== initialSessions) {
    setPrevInitialSessions(initialSessions);
    setSessions(initialSessions);
  }
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>(initialPasskeys);
  const [prevInitialPasskeys, setPrevInitialPasskeys] = useState<PasskeyItem[]>(initialPasskeys);
  if (prevInitialPasskeys !== initialPasskeys) {
    setPrevInitialPasskeys(initialPasskeys);
    setPasskeys(initialPasskeys);
  }
  const [rememberedBrowsers, setRememberedBrowsers] = useState<SerializedRememberedBrowserSummary[]>(
    initialRememberedBrowsers
  );
  const [prevInitialRememberedBrowsers, setPrevInitialRememberedBrowsers] = useState<
    SerializedRememberedBrowserSummary[]
  >(initialRememberedBrowsers);
  if (prevInitialRememberedBrowsers !== initialRememberedBrowsers) {
    setPrevInitialRememberedBrowsers(initialRememberedBrowsers);
    setRememberedBrowsers(initialRememberedBrowsers);
  }
  const [isMutatingRemembered, setIsMutatingRemembered] = useState(false);
  const [rememberedSuccess, setRememberedSuccess] = useState<string | null>(null);
  const [rememberedError, setRememberedError] = useState<string | null>(null);
  const [confirmRememberedAction, setConfirmRememberedAction] = useState<
    | { kind: 'revokeOne'; item: SerializedRememberedBrowserSummary }
    | { kind: 'revokeAll' }
    | null
  >(null);
  const rememberedMutationRef = useRef(false);
  const [sessionFreshUntil, setSessionFreshUntil] = useState<string | null>(initialSessionFreshUntil);
  const [prevInitialFreshUntil, setPrevInitialFreshUntil] = useState<string | null>(initialSessionFreshUntil);
  if (prevInitialFreshUntil !== initialSessionFreshUntil) {
    setPrevInitialFreshUntil(initialSessionFreshUntil);
    setSessionFreshUntil(initialSessionFreshUntil);
  }

  const passkeySupport = useSyncExternalStore(
    noopSubscribe,
    getSecurityPasskeySupportSnapshot,
    getPasskeySupportServerSnapshot
  );
  const [newPasskeyName, setNewPasskeyName] = useState('');
  const [isMutatingPasskey, setIsMutatingPasskey] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [passkeySuccess, setPasskeySuccess] = useState<string | null>(null);
  const [confirmDeletePasskey, setConfirmDeletePasskey] = useState<PasskeyItem | null>(null);
  const [editingPasskey, setEditingPasskey] = useState<PasskeyItem | null>(null);
  const [editPasskeyName, setEditPasskeyName] = useState('');
  const [editPasskeyError, setEditPasskeyError] = useState<string | null>(null);
  const [pendingStepUpAction, setPendingStepUpAction] = useState<
    | { kind: 'register'; name: string }
    | { kind: 'delete'; item: PasskeyItem }
    | { kind: 'regenerateBackupCodes' }
    | null
  >(null);
  const [showReauthModal, setShowReauthModal] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthTotp, setReauthTotp] = useState('');
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [isReauthenticating, setIsReauthenticating] = useState(false);

  const reauthPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const editPasskeyInputRef = useRef<HTMLInputElement | null>(null);
  const passkeyMutationRef = useRef(false);
  const addPasskeyTriggerRef = useRef<HTMLButtonElement | null>(null);

  const requiresTotpForStepUp = actor.role === 'OWNER' || actor.twoFactorVerified;

  const isSessionFreshNow = () => {
    if (!sessionFreshUntil) return false;
    const ms = new Date(sessionFreshUntil).getTime();
    return Number.isFinite(ms) && ms > Date.now() + 5_000;
  };

  const refreshPasskeysList = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/passkey/list-user-passkeys', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = (await res.json()) as PasskeyItem[];
      if (Array.isArray(data)) {
        setPasskeys(data);
      }
    } catch {
      // Ignore transient refresh failure; server refresh will sync.
    }
  }, []);

  const openStepUpModal = useCallback(
    (
      pending:
        | { kind: 'register'; name: string }
        | { kind: 'delete'; item: PasskeyItem }
        | { kind: 'regenerateBackupCodes' },
      initialError: string | null = null
    ) => {
      setPendingStepUpAction(pending);
      setReauthPassword('');
      setReauthTotp('');
      setReauthError(initialError);
      setShowReauthModal(true);
    },
    []
  );

  const closeReauthModal = useCallback(() => {
    setShowReauthModal(false);
    setPendingStepUpAction(null);
    setReauthPassword('');
    setReauthTotp('');
    setReauthError(null);
    setIsReauthenticating(false);
  }, []);

  const executeRegisterPasskey = useCallback(
    async (label: string) => {
      if (passkeyMutationRef.current) return;
      passkeyMutationRef.current = true;
      setIsMutatingPasskey(true);
      setPasskeyError(null);
      setPasskeySuccess(null);
      try {
        const cleanName = label.trim().slice(0, 80);
        const res = await passkeyClient.addPasskey({
          ...(cleanName ? { name: cleanName } : {}),
        });
        if (res?.error) {
          const code =
            'code' in res.error && typeof res.error.code === 'string' ? res.error.code : '';
          const message =
            'message' in res.error && typeof res.error.message === 'string' ? res.error.message : '';
          const status = res.error.status;
          if (status === 403 && code === 'SESSION_NOT_FRESH') {
            passkeyMutationRef.current = false;
            setIsMutatingPasskey(false);
            openStepUpModal({ kind: 'register', name: cleanName });
            return;
          }
          if (status === 401) {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
            setPasskeyError('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مجدداً.');
            return;
          }
          if (status === 429 || code === 'RATE_LIMITED') {
            setPasskeyError('تم تجاوز الحد المسموح به من المحاولات. برجاء الانتظار قليلاً والمحاولة لاحقاً.');
            return;
          }
          if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || code === 'PREVIOUSLY_REGISTERED') {
            setPasskeyError('هذا المفتاح مسجل بالفعل على هذا الحساب.');
            return;
          }
          if (
            code === 'ERROR_CEREMONY_ABORTED' ||
            code === 'REGISTRATION_CANCELLED' ||
            code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' ||
            code === 'NotAllowedError' ||
            message === 'Registration cancelled'
          ) {
            setPasskeyError('تم إلغاء إضافة مفتاح المرور على الجهاز. يمكنك المحاولة مرة أخرى في أي وقت.');
            return;
          }
          setPasskeyError('تعذر تسجيل مفتاح المرور. تأكد من إتمام التحقق على الجهاز ثم حاول مجدداً.');
          return;
        }
        setNewPasskeyName('');
        setPasskeySuccess('تمت إضافة مفتاح المرور بنجاح. سيظل التحقق الثنائي مطلوباً عند تسجيل الدخول.');
        await refreshPasskeysList();
        router.refresh();
      } catch {
        setPasskeyError('حدث خطأ أثناء تسجيل مفتاح المرور. يرجى المحاولة مجدداً.');
      } finally {
        passkeyMutationRef.current = false;
        setIsMutatingPasskey(false);
      }
    },
    [openStepUpModal, refreshPasskeysList, router]
  );

  const executeDeletePasskey = useCallback(
    async (item: PasskeyItem) => {
      if (passkeyMutationRef.current) return;
      passkeyMutationRef.current = true;
      setIsMutatingPasskey(true);
      setPasskeyError(null);
      setPasskeySuccess(null);
      try {
        const res = await fetch('/api/auth/passkey/delete-passkey', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: item.id }),
        });
        const payload = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        if (!res.ok) {
          if (res.status === 403 && payload.code === 'SESSION_NOT_FRESH') {
            passkeyMutationRef.current = false;
            setIsMutatingPasskey(false);
            openStepUpModal({ kind: 'delete', item });
            return;
          }
          if (res.status === 401) {
            window.dispatchEvent(new Event('lawoffice:recheck-session'));
            setPasskeyError('انتهت صلاحية الجلسة. يرجى تسجيل الدخول مجدداً.');
            return;
          }
          setPasskeyError(payload.error || 'تعذر حذف مفتاح المرور.');
          return;
        }
        setPasskeys((prev) => prev.filter((p) => p.id !== item.id));
        setPasskeySuccess('تم حذف مفتاح المرور بنجاح. يمكنك دائماً الدخول بكلمة المرور ورمز التحقق.');
        router.refresh();
      } catch {
        setPasskeyError('تعذر الاتصال بالخادم لحذف مفتاح المرور.');
      } finally {
        passkeyMutationRef.current = false;
        setIsMutatingPasskey(false);
      }
    },
    [openStepUpModal, router]
  );

  const handleAddPasskeyClick = async (e: React.FormEvent) => {
    e.preventDefault();
    if (passkeyMutationRef.current || passkeySupport !== 'supported') return;
    setPasskeyError(null);
    setPasskeySuccess(null);
    const cleanName = newPasskeyName.trim();
    if (cleanName.length > 80) {
      setPasskeyError('اسم مفتاح المرور يجب ألا يتجاوز 80 حرفاً.');
      return;
    }
    if (!isSessionFreshNow()) {
      openStepUpModal({ kind: 'register', name: cleanName });
      return;
    }
    await executeRegisterPasskey(cleanName);
  };

  const handleDeletePasskeyRequest = (item: PasskeyItem) => {
    if (passkeyMutationRef.current) return;
    setPasskeyError(null);
    setPasskeySuccess(null);
    setConfirmDeletePasskey(item);
  };

  const handleRenamePasskeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPasskey || passkeyMutationRef.current) return;
    const cleanName = editPasskeyName.trim();
    if (!cleanName) {
      setEditPasskeyError('يرجى إدخال اسم لمفتاح المرور.');
      return;
    }
    if (cleanName.length > 80) {
      setEditPasskeyError('اسم مفتاح المرور يجب ألا يتجاوز 80 حرفاً.');
      return;
    }
    passkeyMutationRef.current = true;
    setIsMutatingPasskey(true);
    setEditPasskeyError(null);
    setPasskeyError(null);
    setPasskeySuccess(null);
    try {
      const res = await fetch('/api/auth/passkey/update-passkey', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: editingPasskey.id, name: cleanName }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setEditPasskeyError(payload.error || 'تعذر تحديث اسم مفتاح المرور.');
        return;
      }
      setPasskeys((prev) =>
        prev.map((p) => (p.id === editingPasskey.id ? { ...p, name: cleanName } : p))
      );
      setEditingPasskey(null);
      setEditPasskeyName('');
      setPasskeySuccess('تم تحديث اسم مفتاح المرور بنجاح.');
      router.refresh();
    } catch {
      setEditPasskeyError('تعذر الاتصال بالخادم لتحديث الاسم.');
    } finally {
      passkeyMutationRef.current = false;
      setIsMutatingPasskey(false);
    }
  };

  const handleReauthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReauthenticating) return;
    setReauthError(null);
    if (!reauthPassword.trim()) {
      setReauthError('كلمة المرور الحالية مطلوبة.');
      return;
    }
    let normalizedTotp: string | undefined;
    if (requiresTotpForStepUp) {
      const otpCheck = parseAndValidateOtp(normalizeOtpDigits(reauthTotp));
      if (!otpCheck.valid) {
        setReauthError(otpCheck.message);
        return;
      }
      normalizedTotp = otpCheck.normalizedCode;
    }

    setIsReauthenticating(true);
    try {
      const res = await fetch('/api/auth/passkey/reauthenticate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          currentPassword: reauthPassword,
          ...(normalizedTotp ? { totpCode: normalizedTotp } : {}),
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        status?: boolean;
        freshUntil?: string;
        error?: string;
      };
      if (!res.ok || !payload.status) {
        setReauthError(payload.error || 'بيانات تأكيد الهوية غير صحيحة.');
        setIsReauthenticating(false);
        return;
      }
      if (payload.freshUntil) {
        setSessionFreshUntil(payload.freshUntil);
      }
      const nextAction = pendingStepUpAction;
      const verifiedPassword = reauthPassword;
      closeReauthModal();
      if (nextAction?.kind === 'register') {
        await executeRegisterPasskey(nextAction.name);
      } else if (nextAction?.kind === 'delete') {
        await executeDeletePasskey(nextAction.item);
      } else if (nextAction?.kind === 'regenerateBackupCodes') {
        if (regeneratingRef.current) return;
        regeneratingRef.current = true;
        setIsRegeneratingCodes(true);
        const currentGen = ++generationRef.current;
        try {
          const regenRes = await regenerateBackupCodesAction(verifiedPassword);
          if (currentGen !== generationRef.current) {
            return;
          }
          if (regenRes.success) {
            setNewCodes(regenRes.backupCodes);
            setPasswordForCodes('');
            setRegenError(null);
            setShowRegenModal(true);
            router.refresh();
          } else {
            if (regenRes.code === 'UNAUTHENTICATED') {
              window.dispatchEvent(new Event('lawoffice:recheck-session'));
            }
            if (regenRes.code === 'SESSION_NOT_FRESH') {
              openStepUpModal(
                { kind: 'regenerateBackupCodes' },
                'انتهت مهلة تأكيد الهوية. يرجى المحاولة مرة أخرى.'
              );
            } else {
              setNewCodes(null);
              setPasswordForCodes('');
              setRegenError(regenRes.message || 'فشل إعادة توليد الرموز.');
              setShowRegenModal(true);
            }
          }
        } catch {
          if (currentGen !== generationRef.current) {
            return;
          }
          setNewCodes(null);
          setPasswordForCodes('');
          setRegenError('حدث خطأ في الاتصال بالخادم. يرجى المحاولة مجدداً.');
          setShowRegenModal(true);
        } finally {
          if (currentGen === generationRef.current) {
            regeneratingRef.current = false;
            setIsRegeneratingCodes(false);
          }
        }
      }
    } catch {
      setReauthError('تعذر الاتصال بالخادم لتأكيد الهوية.');
      setIsReauthenticating(false);
    }
  };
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

  const closeRegenModal = () => {
    generationRef.current += 1;
    regeneratingRef.current = false;
    setIsRegeneratingCodes(false);
    setShowRegenModal(false);
    setPasswordForCodes('');
    setNewCodes(null);
    setRegenError(null);
  };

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

  const handleCurrentRememberedRevoked = () => {
    clearSearchSessionStore();
    bypassBeforeUnload();
    window.dispatchEvent(new Event('lawoffice:session-ended'));
    window.location.replace('/login');
  };

  const executeRevokeRemembered = async (item: SerializedRememberedBrowserSummary) => {
    if (rememberedMutationRef.current) return;
    rememberedMutationRef.current = true;
    setIsMutatingRemembered(true);
    setRememberedError(null);
    setRememberedSuccess(null);
    try {
      const res = await revokeRememberedBrowserAction(item.id);
      if (!res.success) {
        if (res.code === 'UNAUTHENTICATED') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setRememberedError(res.message || 'تعذر إلغاء تذكّر المتصفح.');
        return;
      }
      if (res.revokedCurrent) {
        handleCurrentRememberedRevoked();
        return;
      }
      setRememberedBrowsers((prev) => prev.filter((row) => row.id !== item.id));
      setRememberedSuccess('تم إلغاء تذكّر المتصفح وإنهاء جلساته بنجاح.');
      router.refresh();
    } catch {
      setRememberedError('تعذر الاتصال بالخادم لإلغاء تذكّر المتصفح.');
    } finally {
      rememberedMutationRef.current = false;
      setIsMutatingRemembered(false);
    }
  };

  const executeRevokeAllRemembered = async () => {
    if (rememberedMutationRef.current) return;
    rememberedMutationRef.current = true;
    setIsMutatingRemembered(true);
    setRememberedError(null);
    setRememberedSuccess(null);
    try {
      const res = await revokeAllRememberedBrowsersAction();
      if (!res.success) {
        if (res.code === 'UNAUTHENTICATED') {
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        }
        setRememberedError(res.message || 'تعذر إلغاء المتصفحات المتذكَّرة.');
        return;
      }
      if (res.revokedCurrent) {
        handleCurrentRememberedRevoked();
        return;
      }
      setRememberedBrowsers([]);
      setRememberedSuccess(
        res.count === 0
          ? 'لا توجد متصفحات متذكَّرة لإلغائها.'
          : res.count === 1
            ? 'تم إلغاء تذكّر متصفح واحد بنجاح.'
            : res.count === 2
              ? 'تم إلغاء تذكّر متصفحين بنجاح.'
              : res.count <= 10
                ? `تم إلغاء تذكّر ${res.count} متصفحات بنجاح.`
                : `تم إلغاء تذكّر ${res.count} متصفحاً بنجاح.`
      );
      router.refresh();
    } catch {
      setRememberedError('تعذر الاتصال بالخادم لإلغاء المتصفحات المتذكَّرة.');
    } finally {
      rememberedMutationRef.current = false;
      setIsMutatingRemembered(false);
    }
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
        if (res.code === 'SESSION_NOT_FRESH') {
          closeRegenModal();
          openStepUpModal(
            { kind: 'regenerateBackupCodes' },
            'انتهت مهلة تأكيد الهوية. يرجى المحاولة مرة أخرى.'
          );
          return;
        }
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
                if (!isSessionFreshNow()) {
                  openStepUpModal({ kind: 'regenerateBackupCodes' });
                  return;
                }
                setShowRegenModal(true);
              }}
              className="px-4 py-2 text-sm font-medium text-[#15594B] bg-white border border-[#15594B] hover:bg-slate-50 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
            >
              إعادة توليد رموز الاسترداد
            </button>
          </div>
        </section>

        {/* Passkeys (WebAuthn) Section */}
        <section
          aria-labelledby="passkeys-section-title"
          className="bg-white rounded-lg border border-[#E1E5DF] p-5 sm:p-6 shadow-sm space-y-4"
        >
          <div>
            <h2 id="passkeys-section-title" className="text-lg font-bold text-[#182E2A] mb-1">
              مفاتيح المرور (<bdi dir="ltr">Passkeys</bdi>)
            </h2>
            <p className="text-sm text-[#586B65] leading-relaxed">
              يمكنك إضافة مفتاح مرور واحد أو أكثر (مثل هاتفك أو حاسوبك) لتسجيل الدخول بسرعة. يعتمد فتح القفل بالبصمة أو الوجه أو رمز قفل الجهاز على نظام التشغيل، ولا يجمع ديوان أي بيانات حيوية. تظل المصادقة الثنائية (<bdi dir="ltr">TOTP</bdi>) ورموز الاسترداد متاحة ومطلوبة دائماً عند تسجيل الدخول أو في حال فقدان الجهاز.
            </p>
          </div>

          {passkeySuccess && (
            <div
              role="status"
              aria-live="polite"
              data-testid="passkey-success-alert"
              className="p-3 bg-green-50 border border-green-200 text-[#206452] text-sm rounded flex items-center justify-between gap-2"
            >
              <span>{passkeySuccess}</span>
              <button
                type="button"
                onClick={() => setPasskeySuccess(null)}
                className="text-xs text-[#206452] hover:underline px-2 min-h-[44px] shrink-0"
              >
                إغلاق
              </button>
            </div>
          )}

          {passkeyError && (
            <div
              role="alert"
              aria-live="assertive"
              data-testid="passkey-error-alert"
              className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded flex items-center justify-between gap-2"
            >
              <span>{passkeyError}</span>
              <button
                type="button"
                onClick={() => setPasskeyError(null)}
                className="text-xs text-[#A4262C] hover:underline px-2 min-h-[44px] shrink-0"
              >
                إغلاق
              </button>
            </div>
          )}

          {passkeySupport === 'unsupported' ? (
            <p
              data-testid="passkey-settings-unsupported"
              className="text-sm text-[#586B65] bg-[#F7F8F5] border border-[#E1E5DF] rounded p-3"
            >
              متصفحك الحالي أو اتصال الصفحة لا يدعم تسجيل مفاتيح المرور. يمكنك متابعة الدخول بكلمة المرور ورمز التحقق الثنائي.
            </p>
          ) : (
            <form
              onSubmit={handleAddPasskeyClick}
              className="flex flex-col sm:flex-row sm:items-end gap-3 p-4 bg-[#F7F8F5] rounded border border-[#E1E5DF]"
            >
              <div className="flex-1 min-w-0">
                <label htmlFor="passkey-name" className="block text-sm font-medium text-[#182E2A] mb-1">
                  اسم الجهاز (اختياري)
                </label>
                <input
                  id="passkey-name"
                  type="text"
                  maxLength={80}
                  value={newPasskeyName}
                  onChange={(e) => setNewPasskeyName(e.target.value)}
                  placeholder="مثال: هاتف المكتب أو حاسوب المنزل"
                  disabled={isMutatingPasskey}
                  className="w-full px-3 py-2 border border-[#E1E5DF] rounded text-[#182E2A] bg-white min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
                />
              </div>
              <button
                ref={addPasskeyTriggerRef}
                type="submit"
                data-testid="add-passkey-btn"
                disabled={isMutatingPasskey || passkeySupport === 'checking'}
                className="px-4 py-2 text-sm font-medium text-white bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px] shrink-0"
              >
                {isMutatingPasskey ? 'جارٍ التنفيذ...' : 'إضافة مفتاح مرور جديد'}
              </button>
            </form>
          )}

          <div
            data-testid="passkeys-list"
            className="divide-y divide-[#E1E5DF] border border-[#E1E5DF] rounded overflow-hidden"
          >
            {passkeys.map((item) => (
              <div
                key={item.id}
                data-testid={`passkey-row-${item.id}`}
                className="p-4 flex flex-wrap items-center justify-between gap-3 bg-white"
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="text-sm font-semibold text-[#182E2A] break-words">
                      {item.name || item.providerLabel || 'مفتاح مرور'}
                    </span>
                    <span className="text-xs px-2 py-0.5 bg-[#E9F3ED] text-[#15594B] rounded font-medium">
                      {item.backedUp ? 'مزامن عبر الأجهزة' : 'محلي على الجهاز'}
                    </span>
                  </div>
                  <div className="text-xs text-[#586B65] flex flex-wrap gap-x-4 gap-y-1">
                    {item.providerLabel && (
                      <span>
                        المزود: <bdi dir="ltr">{item.providerLabel}</bdi>
                      </span>
                    )}
                    {item.createdAt && (
                      <span>
                        تاريخ الإضافة (توقيت القاهرة): {formatCairoInstantArabic(item.createdAt)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isMutatingPasskey}
                    onClick={() => {
                      setEditingPasskey(item);
                      setEditPasskeyName(item.name || '');
                      setEditPasskeyError(null);
                    }}
                    className="px-3 py-2 text-xs font-medium text-[#15594B] hover:bg-[#F5F9F6] border border-[#E1E5DF] rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] min-h-[44px]"
                  >
                    تعديل الاسم
                  </button>
                  <button
                    type="button"
                    disabled={isMutatingPasskey}
                    onClick={() => handleDeletePasskeyRequest(item)}
                    className="px-3 py-2 text-xs font-medium text-[#A4262C] hover:bg-red-50 border border-[#E1E5DF] hover:border-red-300 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-[#A4262C] min-h-[44px]"
                  >
                    حذف
                  </button>
                </div>
              </div>
            ))}

            {passkeys.length === 0 && (
              <div
                data-testid="passkeys-empty-state"
                className="p-4 text-center text-sm text-[#586B65]"
              >
                لا توجد مفاتيح مرور مسجلة لهذا الحساب بعد.
              </div>
            )}
          </div>
        </section>

        {/* Remembered Browsers (7-day) Section */}
        <section
          aria-labelledby="remembered-browsers-title"
          data-testid="remembered-browsers-section"
          className="bg-white rounded-lg border border-[#E1E5DF] p-5 sm:p-6 shadow-sm space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1 min-w-0 flex-1">
              <h2 id="remembered-browsers-title" className="text-lg font-bold text-[#182E2A]">
                المتصفحات المتذكَّرة (٧ أيام)
              </h2>
              <p className="text-sm text-[#586B65] leading-relaxed">
                قائمة المتصفحات التي تم اختيار «تذكّر هذا الجهاز لمدة ٧ أيام» عليها. لا تتجدد المدة تلقائياً وتنتهي بعد ٧ أيام كاملة من تاريخ التفعيل.
              </p>
            </div>

            {rememberedBrowsers.length > 0 && (
              <button
                type="button"
                data-testid="revoke-all-remembered-browsers-btn"
                disabled={isMutatingRemembered}
                onClick={() => {
                  if (rememberedMutationRef.current) return;
                  setConfirmRememberedAction({ kind: 'revokeAll' });
                }}
                className="px-3.5 py-2 text-sm font-medium text-[#A4262C] bg-red-50 hover:bg-red-100 disabled:opacity-50 border border-red-200 rounded transition-colors focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] max-w-full break-words"
              >
                إلغاء جميع المتصفحات المتذكَّرة
              </button>
            )}
          </div>

          <div
            role="note"
            className="text-xs text-[#735116] bg-[#FDF6E7] border border-[#E3C88F] rounded p-3 leading-relaxed break-words"
          >
            تنبيه أمني: أي شخص يستخدم ملف المتصفح نفسه على الجهاز المتذكَّر يمكنه فتح ديوان حتى انتهاء المهلة أو إلغاء التذكّر، خصوصاً إذا تُرك الحاسوب مفتوحاً دون قفل شاشة <bdi dir="ltr">Windows</bdi>. ألغِ التذكّر فوراً لأي جهاز لم تعد تستخدمه.
          </div>

          {rememberedSuccess && (
            <div
              role="status"
              aria-live="polite"
              data-testid="remembered-browsers-success-alert"
              className="p-3 bg-green-50 border border-green-200 text-[#206452] text-sm rounded flex flex-wrap items-center justify-between gap-2"
            >
              <span className="break-words">{rememberedSuccess}</span>
              <button
                type="button"
                onClick={() => setRememberedSuccess(null)}
                className="text-xs text-[#206452] hover:underline focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#206452] focus-visible:outline-offset-1 px-2 min-h-[44px] shrink-0"
              >
                إغلاق
              </button>
            </div>
          )}

          {rememberedError && (
            <div
              role="alert"
              aria-live="assertive"
              data-testid="remembered-browsers-error-alert"
              className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded flex flex-wrap items-center justify-between gap-2"
            >
              <span className="break-words">{rememberedError}</span>
              <button
                type="button"
                onClick={() => setRememberedError(null)}
                className="text-xs text-[#A4262C] hover:underline focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#A4262C] focus-visible:outline-offset-1 px-2 min-h-[44px] shrink-0"
              >
                إغلاق
              </button>
            </div>
          )}

          <div className="divide-y divide-[#E1E5DF] border border-[#E1E5DF] rounded overflow-hidden">
            {rememberedBrowsers.map((item) => (
              <div
                key={item.id}
                data-testid={`remembered-browser-row-${item.id}`}
                className={`p-4 flex flex-wrap items-center justify-between gap-3 ${
                  item.isCurrent ? 'bg-blue-50/40' : 'bg-white'
                }`}
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="text-sm font-semibold text-[#182E2A] break-words">
                      <bdi dir="ltr">{item.deviceLabel}</bdi>
                    </span>
                    {item.isCurrent && (
                      <span className="text-xs px-2 py-0.5 bg-[#15594B] text-white rounded font-medium max-w-full">
                        المتصفح الحالي
                      </span>
                    )}
                    <span className="text-xs px-2 py-0.5 bg-[#E9F3ED] text-[#15594B] rounded font-medium max-w-full">
                      {formatRememberedAuthMethod(item.authMethod)}
                    </span>
                  </div>

                  <div className="text-xs text-[#586B65] flex flex-wrap gap-x-4 gap-y-1">
                    <span>
                      ينتهي (توقيت القاهرة): {formatCairoInstantArabic(item.expiresAt)}
                    </span>
                    <span>
                      آخر استخدام (توقيت القاهرة): {formatCairoInstantArabic(item.lastUsedAt)}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  data-testid={`revoke-remembered-browser-${item.id}`}
                  disabled={isMutatingRemembered}
                  onClick={() => {
                    if (rememberedMutationRef.current) return;
                    setConfirmRememberedAction({ kind: 'revokeOne', item });
                  }}
                  className="px-3 py-2 text-xs font-medium text-[#A4262C] hover:bg-red-50 disabled:opacity-50 border border-[#E1E5DF] hover:border-red-300 rounded transition-colors focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-[#B67A21] focus-visible:outline-offset-2 min-h-[44px] shrink-0"
                >
                  إلغاء التذكّر
                </button>
              </div>
            ))}

            {rememberedBrowsers.length === 0 && (
              <div
                data-testid="remembered-browsers-empty-state"
                className="p-4 text-center text-sm text-[#586B65]"
              >
                لا توجد متصفحات متذكَّرة نشطة حالياً.
              </div>
            )}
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
        isOpen={Boolean(confirmDeletePasskey)}
        title="تأكيد حذف مفتاح المرور"
        message={
          confirmDeletePasskey
            ? `هل أنت متأكد من حذف مفتاح المرور «${confirmDeletePasskey.name || confirmDeletePasskey.providerLabel || 'مفتاح مرور'}»؟ لن يُسمح بتسجيل الدخول بهذا المفتاح بعد حذفه، وستظل كلمة المرور ورموز التحقق متاحة.`
            : ''
        }
        confirmLabel="حذف المفتاح"
        onCancel={() => setConfirmDeletePasskey(null)}
        onConfirm={() => {
          const item = confirmDeletePasskey;
          setConfirmDeletePasskey(null);
          if (!item) return;
          if (!isSessionFreshNow()) {
            openStepUpModal({ kind: 'delete', item });
            return;
          }
          void executeDeletePasskey(item);
        }}
      />

      <AccessibleDialog
        isOpen={Boolean(editingPasskey)}
        onClose={() => {
          setEditingPasskey(null);
          setEditPasskeyName('');
          setEditPasskeyError(null);
        }}
        isSubmitting={isMutatingPasskey}
        allowEscapeWhileSubmitting
        dataTestId="rename-passkey-modal"
        ariaLabelledBy="rename-passkey-title"
        ariaDescribedBy="rename-passkey-desc"
        initialFocusRef={editPasskeyInputRef}
        contentClassName="w-full max-w-md bg-white rounded-lg shadow-xl border border-[#E1E5DF] p-5 sm:p-6 space-y-4 text-right"
      >
        <div className="flex items-center justify-between pb-2 border-b border-[#E1E5DF]">
          <AccessibleDialogTitle id="rename-passkey-title" className="text-lg font-bold text-[#182E2A]">
            تعديل اسم مفتاح المرور
          </AccessibleDialogTitle>
          <button
            type="button"
            disabled={isMutatingPasskey}
            onClick={() => setEditingPasskey(null)}
            aria-label="إغلاق النافذة"
            className="text-[#586B65] hover:text-[#182E2A] rounded p-1 min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-[#15594B]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <AccessibleDialogDescription id="rename-passkey-desc" className="text-sm text-[#586B65]">
          اختر اسماً واضحاً لتمييز هذا الجهاز عند مراجعة مفاتيح المرور.
        </AccessibleDialogDescription>

        {editPasskeyError && (
          <div role="alert" className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded">
            {editPasskeyError}
          </div>
        )}

        <form onSubmit={handleRenamePasskeySubmit} className="space-y-4">
          <div>
            <label htmlFor="edit-passkey-name" className="block text-sm font-medium text-[#182E2A] mb-1">
              الاسم الجديد
            </label>
            <input
              ref={editPasskeyInputRef}
              id="edit-passkey-name"
              type="text"
              maxLength={80}
              required
              value={editPasskeyName}
              onChange={(e) => setEditPasskeyName(e.target.value)}
              className="w-full px-3 py-2 border border-[#E1E5DF] rounded text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
            />
          </div>
          <div className="flex flex-wrap gap-2 justify-end pt-2">
            <button
              type="button"
              disabled={isMutatingPasskey}
              onClick={() => setEditingPasskey(null)}
              className="px-4 py-2 text-sm text-[#586B65] hover:bg-slate-100 rounded min-h-[44px]"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={isMutatingPasskey}
              className="px-4 py-2 text-sm text-white bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 font-medium rounded min-h-[44px]"
            >
              حفظ الاسم
            </button>
          </div>
        </form>
      </AccessibleDialog>

      <AccessibleDialog
        isOpen={showReauthModal}
        onClose={closeReauthModal}
        isSubmitting={isReauthenticating}
        allowEscapeWhileSubmitting
        dataTestId="passkey-reauth-modal"
        ariaLabelledBy="passkey-reauth-title"
        ariaDescribedBy="passkey-reauth-desc"
        initialFocusRef={reauthPasswordInputRef}
        returnFocusRef={addPasskeyTriggerRef}
        contentClassName="w-full max-w-md bg-white rounded-lg shadow-xl border border-[#E1E5DF] p-5 sm:p-6 space-y-4 text-right"
      >
        <div className="flex items-center justify-between pb-2 border-b border-[#E1E5DF]">
          <AccessibleDialogTitle id="passkey-reauth-title" className="text-lg font-bold text-[#182E2A]">
            تأكيد الهوية
          </AccessibleDialogTitle>
          <button
            type="button"
            disabled={isReauthenticating}
            onClick={closeReauthModal}
            aria-label="إغلاق النافذة"
            className="text-[#586B65] hover:text-[#182E2A] rounded p-1 min-h-[44px] min-w-[44px] flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-[#15594B]"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <AccessibleDialogDescription id="passkey-reauth-desc" className="text-sm text-[#586B65]">
          {requiresTotpForStepUp
            ? 'للحفاظ على أمان حسابك، يرجى إدخال كلمة المرور ورمز التحقق قبل المتابعة.'
            : 'للحفاظ على أمان حسابك، يرجى إدخال كلمة المرور الحالية قبل المتابعة.'}
        </AccessibleDialogDescription>

        {reauthError && (
          <div
            role="alert"
            data-testid="passkey-reauth-error"
            className="p-3 bg-red-50 border border-red-200 text-[#A4262C] text-sm rounded"
          >
            {reauthError}
          </div>
        )}

        <form onSubmit={handleReauthSubmit} noValidate className="space-y-4">
          <div>
            <label htmlFor="reauth-password" className="block text-sm font-medium text-[#182E2A] mb-1">
              كلمة المرور الحالية
            </label>
            <input
              ref={reauthPasswordInputRef}
              id="reauth-password"
              type="password"
              autoComplete="current-password"
              required
              disabled={isReauthenticating}
              value={reauthPassword}
              onChange={(e) => setReauthPassword(e.target.value)}
              className="w-full px-3 py-2 border border-[#E1E5DF] rounded text-[#182E2A] min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
            />
          </div>

          {requiresTotpForStepUp && (
            <div>
              <label htmlFor="reauth-totp" className="block text-sm font-medium text-[#182E2A] mb-1">
                رمز التحقق (<bdi dir="ltr">TOTP</bdi>)
              </label>
              <input
                id="reauth-totp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                dir="ltr"
                maxLength={6}
                required
                disabled={isReauthenticating}
                value={reauthTotp}
                onChange={(e) => setReauthTotp(e.target.value)}
                placeholder="123456"
                className="w-full px-3 py-2 border border-[#E1E5DF] rounded text-[#182E2A] text-center tracking-widest min-h-[44px] focus:outline-none focus:ring-2 focus:ring-[#15594B]"
              />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Link
              href="/login?returnTo=/settings/security"
              className="text-xs text-[#15594B] hover:underline py-2"
            >
              إعادة تسجيل الدخول بدلاً من ذلك
            </Link>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isReauthenticating}
                onClick={closeReauthModal}
                className="px-4 py-2 text-sm text-[#586B65] hover:bg-slate-100 rounded min-h-[44px]"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={isReauthenticating}
                data-testid="passkey-reauth-submit"
                className="px-4 py-2 text-sm text-white bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-50 font-medium rounded min-h-[44px]"
              >
                {isReauthenticating ? 'جارٍ التحقق...' : 'تأكيد الهوية'}
              </button>
            </div>
          </div>
        </form>
      </AccessibleDialog>

      <ConfirmModal
        isOpen={Boolean(confirmRememberedAction)}
        title={
          confirmRememberedAction?.kind === 'revokeAll'
            ? 'إلغاء جميع المتصفحات المتذكَّرة'
            : 'تأكيد إلغاء تذكّر المتصفح'
        }
        message={
          confirmRememberedAction?.kind === 'revokeAll'
            ? rememberedBrowsers.some((item) => item.isCurrent)
              ? 'هل أنت متأكد من إلغاء جميع المتصفحات المتذكَّرة؟ سيتم تسجيل خروج هذا المتصفح فوراً وستحتاج لإعادة تسجيل الدخول على كل الأجهزة.'
              : 'هل أنت متأكد من إلغاء جميع المتصفحات المتذكَّرة وإنهاء جلساتها المرتبطة فوراً؟'
            : confirmRememberedAction?.item.isCurrent
              ? `هل أنت متأكد من إلغاء تذكّر المتصفح الحالي (${confirmRememberedAction.item.deviceLabel})؟ سيتم تسجيل خروجك فوراً من هذا المتصفح.`
              : confirmRememberedAction
                ? `هل أنت متأكد من إلغاء تذكّر المتصفح (${confirmRememberedAction.item.deviceLabel})؟ سيتم إنهاء جلساته المرتبطة فوراً.`
                : ''
        }
        confirmLabel={
          confirmRememberedAction?.kind === 'revokeAll' ? 'إلغاء الكل' : 'إلغاء التذكّر'
        }
        isSubmitting={isMutatingRemembered}
        onCancel={() => setConfirmRememberedAction(null)}
        onConfirm={() => {
          const pending = confirmRememberedAction;
          setConfirmRememberedAction(null);
          if (!pending) return;
          if (pending.kind === 'revokeAll') void executeRevokeAllRemembered();
          else void executeRevokeRemembered(pending.item);
        }}
      />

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
