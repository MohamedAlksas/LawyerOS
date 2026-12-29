'use client';

import { createAuthClient } from 'better-auth/client';
import { twoFactorClient } from 'better-auth/client/plugins';
import { passkeyClient } from '@better-auth/passkey/client';
import { clearSearchSessionStore } from './search-session-store';
import { bypassBeforeUnload } from '@/components/navigation-guard';

export const authClient = createAuthClient({
  baseURL: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000',
  plugins: [twoFactorClient(), passkeyClient()],
});

export const {
  signIn,
  signOut,
  useSession,
  getSession,
  twoFactor,
  passkey,
} = authClient;

export async function signOutAndReset() {
  const baseUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:3000';
  const res = await fetch(`${baseUrl}/api/auth/sign-out`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const rawPayload: unknown = await res.json().catch(() => null);
  const payload =
    rawPayload && typeof rawPayload === 'object'
      ? (rawPayload as Record<string, unknown>)
      : null;

  if (res.ok || res.status === 401) {
    clearSearchSessionStore();
    bypassBeforeUnload();
    window.dispatchEvent(new Event('lawoffice:session-ended'));
    // Replace the document so no private Next.js route cache survives sign-out.
    window.location.replace('/login');
    return { data: payload, error: null };
  }

  if (
    payload?.code === 'SIGN_OUT_REVOCATION_INCOMPLETE' &&
    payload?.localCookiesCleared === true
  ) {
    clearSearchSessionStore();
    bypassBeforeUnload();
    window.dispatchEvent(new Event('lawoffice:session-ended'));
    window.location.replace('/login?signout=incomplete');
    return { data: null, error: null };
  }

  return {
    data: null,
    error: {
      status: res.status,
      message: typeof payload?.error === 'string' ? payload.error : 'Sign out failed',
    },
  };
}
