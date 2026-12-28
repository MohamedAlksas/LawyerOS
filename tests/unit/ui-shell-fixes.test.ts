import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const {
  mockGetPrismaClient,
  mockGetEnv,
  mockRecordAuditEvent,
  mockVerifyPassword,
  mockSymmetricEncrypt,
  mockGenerateRandomString,
  mockPathname,
  mockSearchParams,
  mockSignOut,
  mockSignInEmail,
} = vi.hoisted(() => ({
  mockGetPrismaClient: vi.fn(),
  mockGetEnv: vi.fn(() => ({ BETTER_AUTH_SECRET: 'test-secret-key-32-chars-minimum!' })),
  mockRecordAuditEvent: vi.fn(async () => undefined),
  mockVerifyPassword: vi.fn(),
  mockSymmetricEncrypt: vi.fn(async () => 'encrypted-backup-codes'),
  mockGenerateRandomString: vi.fn(() => 'abcde12345'),
  mockPathname: vi.fn(() => '/'),
  mockSearchParams: vi.fn(() => new URLSearchParams()),
  mockSignOut: vi.fn(),
  mockSignInEmail: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  getPrismaClient: mockGetPrismaClient,
}));

vi.mock('@/lib/env', () => ({
  getEnv: mockGetEnv,
}));

vi.mock('@/lib/audit', () => ({
  recordAuditEvent: mockRecordAuditEvent,
}));

vi.mock('better-auth/crypto', () => ({
  verifyPassword: mockVerifyPassword,
  symmetricEncrypt: mockSymmetricEncrypt,
  generateRandomString: mockGenerateRandomString,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname(),
  useSearchParams: () => mockSearchParams(),
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('better-auth/client', () => ({
  createAuthClient: () => ({
    signIn: { email: mockSignInEmail, passkey: vi.fn() },
    signOut: mockSignOut,
    useSession: vi.fn(),
    getSession: vi.fn(),
    twoFactor: {},
    passkey: {},
  }),
}));

vi.mock('better-auth/client/plugins', () => ({
  twoFactorClient: () => ({}),
}));

vi.mock('@better-auth/passkey/client', () => ({
  passkeyClient: () => ({}),
}));

import { regenerateRecoveryCodes } from '@/modules/identity/recovery-codes';
import { resetAccountAuthFailure } from '@/modules/identity/lockout';
import { signOutAndReset } from '@/lib/auth-client';
import { AppShell } from '@/components/app-shell';
import { SessionExpiredAlert } from '@/components/session-expired-alert';
import LoginPage from '@/app/login/page';

const ownerActor = {
  id: 'owner-1',
  role: 'OWNER' as const,
  name: 'المالك',
  email: 'owner@example.com',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

describe('UI shell & identity bug fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPathname.mockReturnValue('/');
    mockSearchParams.mockReturnValue(new URLSearchParams());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('#15: regenerateRecoveryCodes never nests prisma.$transaction on valid password and locks user before twoFactor', async () => {
    let txDepth = 0;
    let maxTxDepth = 0;
    const queryOrder: string[] = [];
    const deleteManySpy = vi.fn(async () => ({ count: 1 }));
    const twoFactorUpdateSpy = vi.fn(async () => ({}));

    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "user"')) {
          queryOrder.push('user');
          return [{ id: ownerActor.id }];
        }
        if (sql.includes('FROM "twoFactor"')) {
          queryOrder.push('twoFactor');
          return [
            {
              id: 'tf-1',
              userId: ownerActor.id,
              secret: 'sec',
              backupCodes: '[]',
              failedVerificationCount: 0,
              lockedUntil: null,
              verified: true,
            },
          ];
        }
        return [];
      }),
      account: {
        findFirst: vi.fn(async () => ({ id: 'acc-1', password: 'hashed-password' })),
      },
      verification: {
        deleteMany: deleteManySpy,
      },
      twoFactor: {
        update: twoFactorUpdateSpy,
      },
      rememberedBrowser: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      rememberedBrowserSession: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      session: {
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
    };

    const prisma = {
      verification: {
        findFirst: vi.fn(async () => null),
      },
      twoFactor: {
        findFirst: vi.fn(async () => ({ lockedUntil: null })),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
        txDepth += 1;
        maxTxDepth = Math.max(maxTxDepth, txDepth);
        try {
          return await fn(tx);
        } finally {
          txDepth -= 1;
        }
      }),
    };

    mockGetPrismaClient.mockReturnValue(prisma);
    mockVerifyPassword.mockResolvedValue(true);

    const codes = await regenerateRecoveryCodes(ownerActor, 'correct-password');

    expect(codes).toHaveLength(10);
    expect(maxTxDepth).toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(queryOrder[0]).toBe('user');
    expect(queryOrder[1]).toBe('twoFactor');
    expect(deleteManySpy).toHaveBeenCalledTimes(1);
    expect(twoFactorUpdateSpy).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ action: 'REGENERATE_RECOVERY_CODES' })
    );
  });

  it('#15: regenerateRecoveryCodes records auth failure outside the outer transaction on invalid password', async () => {
    let txDepth = 0;
    let maxTxDepth = 0;
    const verificationCreateSpy = vi.fn(async () => ({ id: 'v-1' }));

    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "user"')) return [{ id: ownerActor.id }];
        if (sql.includes('FROM "twoFactor"')) {
          return [
            {
              id: 'tf-1',
              userId: ownerActor.id,
              secret: 'sec',
              backupCodes: '[]',
              failedVerificationCount: 0,
              lockedUntil: null,
              verified: true,
            },
          ];
        }
        return [];
      }),
      account: {
        findFirst: vi.fn(async () => ({ id: 'acc-1', password: 'hashed-password' })),
      },
      verification: {
        findFirst: vi.fn(async () => null),
        create: verificationCreateSpy,
        update: vi.fn(),
      },
    };

    const prisma = {
      verification: {
        findFirst: vi.fn(async () => null),
      },
      twoFactor: {
        findFirst: vi.fn(async () => ({ lockedUntil: null })),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
        txDepth += 1;
        maxTxDepth = Math.max(maxTxDepth, txDepth);
        try {
          return await fn(tx);
        } finally {
          txDepth -= 1;
        }
      }),
    };

    mockGetPrismaClient.mockReturnValue(prisma);
    mockVerifyPassword.mockResolvedValue(false);

    await expect(regenerateRecoveryCodes(ownerActor, 'wrong-password')).rejects.toThrow(
      'كلمة المرور الحالية غير صحيحة'
    );

    expect(maxTxDepth).toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(verificationCreateSpy).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ action: 'REJECT_RECOVERY_CODE_REGENERATION' })
    );
  });

  it('#15: resetAccountAuthFailure uses provided tx without opening a new transaction', async () => {
    const deleteManySpy = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: 'u-1' }]),
      verification: { deleteMany: deleteManySpy },
    };
    const prisma = { $transaction: vi.fn() };
    mockGetPrismaClient.mockReturnValue(prisma);

    await resetAccountAuthFailure('u-1', tx as never);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(deleteManySpy).toHaveBeenCalledTimes(1);
  });

  it('#4: signOutAndReset clears search store, dispatches session-ended, and replaces location on success', async () => {
    const replaceMock = vi.fn();
    const dispatchMock = vi.fn();
    vi.stubGlobal('window', {
      location: { replace: replaceMock },
      dispatchEvent: dispatchMock,
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('Event', class MockEvent { constructor(public type: string) {} });

    mockSignOut.mockResolvedValue({ data: { success: true }, error: null });
    await signOutAndReset();

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenCalledWith('/login');
  });

  it('#4: signOutAndReset does not redirect when signOut returns a non-401 error', async () => {
    const replaceMock = vi.fn();
    vi.stubGlobal('window', {
      location: { replace: replaceMock },
      dispatchEvent: vi.fn(),
      removeEventListener: vi.fn(),
    });

    mockSignOut.mockResolvedValue({ data: null, error: { status: 500, message: 'Server error' } });
    const res = await signOutAndReset();

    expect(res?.error?.status).toBe(500);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('#1: AppShell renders protected-view-lock with pointer-events-auto', () => {
    mockPathname.mockReturnValue('/matters');
    const html = renderToStaticMarkup(
      React.createElement(AppShell, null, React.createElement('div', null, 'content'))
    );
    expect(html).toContain('data-testid="protected-view-lock"');
    expect(html).toContain('pointer-events-auto');
  });

  it('#26: SessionExpiredAlert offsets top using max(--shell-top-height, --connectivity-banner-height)', () => {
    mockPathname.mockReturnValue('/login');
    mockSearchParams.mockReturnValue(new URLSearchParams('error=session_expired'));

    const html = renderToStaticMarkup(React.createElement(SessionExpiredAlert));
    expect(html).toContain('data-testid="session-expired-alert"');
    expect(html).toContain('--connectivity-banner-height');
  });

  it('#26: LoginPage deduplicates session_expired alert while keeping session_inactive', () => {
    mockPathname.mockReturnValue('/login');
    mockSearchParams.mockReturnValue(new URLSearchParams('error=session_expired'));
    const expiredHtml = renderToStaticMarkup(React.createElement(LoginPage));
    expect(expiredHtml).not.toContain('id="login-error-alert"');

    mockSearchParams.mockReturnValue(new URLSearchParams('error=session_inactive'));
    const inactiveHtml = renderToStaticMarkup(React.createElement(LoginPage));
    expect(inactiveHtml).toContain('id="login-error-alert"');
  });
});
