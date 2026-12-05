import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import type { AuthenticationError } from './types';

export async function redirectOnAuthError(error: AuthenticationError, returnTo?: string): Promise<never> {
  const safeReturnTo = returnTo !== undefined ? sanitizeReturnTo(returnTo) : undefined;
  const qs = safeReturnTo ? `returnTo=${encodeURIComponent(safeReturnTo)}` : '';
  if (error.code === 'MFA_REQUIRED') {
    redirect(qs ? `/verify?${qs}` : '/verify');
  }
  const cookie = (await headers()).get('cookie') || '';
  const hasSessionCookie = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=[^;\s]+/i.test(cookie);
  const params = new URLSearchParams();
  if (error.code === 'SESSION_INACTIVE') {
    params.set('error', 'session_inactive');
  } else if (error.code === 'SESSION_EXPIRED' || hasSessionCookie) {
    params.set('error', 'session_expired');
  }
  if (safeReturnTo) params.set('returnTo', safeReturnTo);
  const query = params.toString();
  redirect(query ? `/login?${query}` : '/login');
}
