'use server';

import { cookies } from 'next/headers';
import { verifyActionSecurity } from '@/modules/identity/action-security';
import {
  revokeSession,
  revokeOtherSessions,
  regenerateRecoveryCodes,
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
  revokeRememberedBrowser,
  revokeAllRememberedBrowsers,
} from '@/modules/identity';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';

export type SecurityActionErrorCode =
  | 'INVALID_PASSWORD'
  | 'LOCKED'
  | 'RATE_LIMITED'
  | 'SESSION_NOT_FRESH'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'ERROR';

export type RevokeSessionResult =
  | { success: true }
  | { success: false; code: SecurityActionErrorCode; message: string };

export type RevokeOtherSessionsResult =
  | { success: true; count: number }
  | { success: false; code: SecurityActionErrorCode; message: string };

export type RevokeRememberedBrowserResult =
  | { success: true; revokedCurrent: boolean }
  | { success: false; code: SecurityActionErrorCode; message: string };

export type RevokeAllRememberedBrowsersResult =
  | { success: true; count: number; revokedCurrent: boolean }
  | { success: false; code: SecurityActionErrorCode; message: string };

export type RegenerateBackupCodesResult =
  | { success: true; backupCodes: string[] }
  | {
      success: false;
      code: SecurityActionErrorCode;
      message: string;
      remainingAttempts?: number;
    };

const SESSION_COOKIE_HTTP = 'better-auth.session_token';
const SESSION_COOKIE_HTTPS = '__Secure-better-auth.session_token';

async function clearCookiesInAction(names: readonly string[]): Promise<void> {
  const cookieStore = await cookies();
  for (const name of names) {
    cookieStore.set(name, '', {
      path: '/',
      maxAge: 0,
      httpOnly: true,
      sameSite: 'lax',
      secure: name.startsWith('__Secure-'),
    });
  }
}

async function clearRememberedBrowserCookiesInAction(): Promise<void> {
  await clearCookiesInAction([
    REMEMBERED_BROWSER_COOKIE_HTTP,
    REMEMBERED_BROWSER_COOKIE_HTTPS,
  ]);
}

async function clearSessionAndRememberedCookiesInAction(): Promise<void> {
  await clearCookiesInAction([
    SESSION_COOKIE_HTTP,
    SESSION_COOKIE_HTTPS,
    REMEMBERED_BROWSER_COOKIE_HTTP,
    REMEMBERED_BROWSER_COOKIE_HTTPS,
  ]);
}

export async function revokeSessionAction(
  sessionId: string
): Promise<RevokeSessionResult> {
  try {
    if (!sessionId || typeof sessionId !== 'string') {
      return {
        success: false,
        code: 'ERROR',
        message: 'معرّف الجلسة غير صالح.',
      };
    }

    const actor = await verifyActionSecurity('MANAGE_SECURITY');
    await revokeSession(sessionId, actor);
    if (sessionId === actor.sessionId) {
      await clearSessionAndRememberedCookiesInAction();
    }
    return { success: true };
  } catch (err: unknown) {
    if (err instanceof AuthenticationError) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        message: err.message || 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول.',
      };
    }
    if (err instanceof AuthorizationError) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: err.message || 'غير مصرح للقيام بهذه العملية.',
      };
    }
    return {
      success: false,
      code: 'ERROR',
      message: 'حدث خطأ أثناء إنهاء الجلسة. يرجى المحاولة لاحقاً.',
    };
  }
}

export async function revokeOtherSessionsAction(): Promise<RevokeOtherSessionsResult> {
  try {
    const actor = await verifyActionSecurity('MANAGE_SECURITY');
    const count = await revokeOtherSessions(actor);
    return { success: true, count };
  } catch (err: unknown) {
    if (err instanceof AuthenticationError) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        message: err.message || 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول.',
      };
    }
    if (err instanceof AuthorizationError) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: err.message || 'غير مصرح للقيام بهذه العملية.',
      };
    }
    return {
      success: false,
      code: 'ERROR',
      message: 'حدث خطأ أثناء إنهاء الجلسات الأخرى. يرجى المحاولة لاحقاً.',
    };
  }
}

export async function revokeRememberedBrowserAction(
  grantId: string
): Promise<RevokeRememberedBrowserResult> {
  try {
    if (!grantId || typeof grantId !== 'string') {
      return {
        success: false,
        code: 'ERROR',
        message: 'معرّف المتصفح المتذكّر غير صالح.',
      };
    }

    const actor = await verifyActionSecurity('MANAGE_SECURITY');
    const result = await revokeRememberedBrowser(grantId, actor);
    if (result.revokedCurrent) {
      await clearSessionAndRememberedCookiesInAction();
    }
    return { success: true, revokedCurrent: result.revokedCurrent };
  } catch (err: unknown) {
    if (err instanceof AuthenticationError) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        message: err.message || 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول.',
      };
    }
    if (err instanceof AuthorizationError) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: err.message || 'غير مصرح للقيام بهذه العملية.',
      };
    }
    return {
      success: false,
      code: 'ERROR',
      message: 'حدث خطأ أثناء إلغاء تذكّر المتصفح. يرجى المحاولة لاحقاً.',
    };
  }
}

export async function revokeAllRememberedBrowsersAction(): Promise<RevokeAllRememberedBrowsersResult> {
  try {
    const actor = await verifyActionSecurity('MANAGE_SECURITY');
    const result = await revokeAllRememberedBrowsers(actor);
    if (result.revokedCurrent) {
      await clearSessionAndRememberedCookiesInAction();
    }
    return {
      success: true,
      count: result.count,
      revokedCurrent: result.revokedCurrent,
    };
  } catch (err: unknown) {
    if (err instanceof AuthenticationError) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        message: err.message || 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول.',
      };
    }
    if (err instanceof AuthorizationError) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: err.message || 'غير مصرح للقيام بهذه العملية.',
      };
    }
    return {
      success: false,
      code: 'ERROR',
      message: 'حدث خطأ أثناء إلغاء جميع المتصفحات المتذكَّرة. يرجى المحاولة لاحقاً.',
    };
  }
}

export async function regenerateBackupCodesAction(
  currentPassword: string
): Promise<RegenerateBackupCodesResult> {
  try {
    if (!currentPassword || typeof currentPassword !== 'string' || currentPassword.trim().length === 0) {
      return {
        success: false,
        code: 'INVALID_PASSWORD',
        message: 'كلمة المرور الحالية مطلوبة لتأكيد الهوية.',
      };
    }

    if (currentPassword.length > 128) {
      return {
        success: false,
        code: 'INVALID_PASSWORD',
        message: 'كلمة المرور الحالية غير صالحة.',
      };
    }

    const actor = await verifyActionSecurity('MANAGE_SECURITY');
    const freshBackupCodes = await regenerateRecoveryCodes(actor, currentPassword);
    await clearRememberedBrowserCookiesInAction();

    return {
      success: true,
      backupCodes: freshBackupCodes,
    };
  } catch (err: unknown) {
    if (err instanceof AuthenticationError) {
      if (err.code === 'RATE_LIMITED' || err.code === 'ACCOUNT_LOCKED') {
        return {
          success: false,
          code: 'LOCKED',
          message:
            err.message ||
            'تم تجاوز الحد الأقصى للمحاولات غير الصحيحة. تم قفل الإجراء مؤقتاً لمدة 15 دقيقة.',
        };
      }
      if (err.code === 'SESSION_NOT_FRESH') {
        return {
          success: false,
          code: 'SESSION_NOT_FRESH',
          message:
            err.message ||
            'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل إعادة توليد رموز الاسترداد.',
        };
      }
      if (err.code === 'INVALID_CREDENTIALS') {
        const remainingAttempts = err.remainingAttempts;
        return {
          success: false,
          code: 'INVALID_PASSWORD',
          message: err.message || 'كلمة المرور الحالية غير صحيحة.',
          ...(remainingAttempts !== undefined ? { remainingAttempts } : {}),
        };
      }
      if (
        err.code === 'UNAUTHENTICATED' ||
        err.code === 'SESSION_EXPIRED' ||
        err.code === 'SESSION_INACTIVE' ||
        err.code === 'MFA_REQUIRED'
      ) {
        return {
          success: false,
          code: 'UNAUTHENTICATED',
          message: err.message || 'انتهت صلاحية الجلسة، يرجى إعادة تسجيل الدخول.',
        };
      }
      return {
        success: false,
        code: 'ERROR',
        message: err.message,
      };
    }

    if (err instanceof AuthorizationError) {
      return {
        success: false,
        code: 'FORBIDDEN',
        message: err.message || 'غير مصرح لك بإدارة إعدادات الأمان.',
      };
    }

    return {
      success: false,
      code: 'ERROR',
      message: 'حدث خطأ غير متوقع أثناء إعادة توليد الرموز. يرجى المحاولة لاحقاً.',
    };
  }
}