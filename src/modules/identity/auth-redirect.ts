import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { hasNonEmptyCookie } from './cookie-header';
import type { AuthenticationError } from './types';

const SESSION_COOKIE_NAMES = new Set([
  'better-auth.session_token',
  '__Secure-better-auth.session_token',
]);

export async function redirectOnAuthError(error: AuthenticationError, returnTo?: string): Promise<never> {
  const safeReturnTo = returnTo !== undefined ? sanitizeReturnTo(returnTo) : undefined;
  const qs = safeReturnTo ? `returnTo=${encodeURIComponent(safeReturnTo)}` : '';
  if (error.code === 'MFA_REQUIRED') {
    redirect(qs ? `/verify?${qs}` : '/verify');
  }
  const cookie = (await headers()).get('cookie') || '';
  const hasSessionCookie = hasNonEmptyCookie(cookie, SESSION_COOKIE_NAMES);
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
