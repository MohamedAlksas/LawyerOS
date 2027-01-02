import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import { authorize } from './authorize';
import { isAccountLocked, isTwoFactorLocked } from './lockout';
import { MAX_SESSION_LIFETIME_MS, REMEMBERED_BROWSER_LIFETIME_MS } from './session-limits';
import { Actor, AuthorizationError, UserRole, isLegacyRole } from './types';

export const REMEMBERED_BROWSER_COOKIE_HTTP = 'lawoffice.remembered_browser';
export const REMEMBERED_BROWSER_COOKIE_HTTPS = '__Secure-lawoffice.remembered_browser';
export const REMEMBERED_BROWSER_COOKIE_NAMES: ReadonlySet<string> = new Set([
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
]);
export const PASSKEY_UV_SESSION_MARKER_PREFIX = 'passkey-uv-session:';
export const TEAM_ADMISSION_PREFIX = 'team-session-admission:';
export const REMEMBERED_BROWSER_MFA_INTENT_PREFIX = '2fa-remember-browser-';
const STRONG_AUTH_PROOF_PREFIX = 'strong-auth-proof:';

export const SIGN_OUT_RETRY_COOKIE_HTTP = 'lawoffice.signout_retry';
export const SIGN_OUT_RETRY_COOKIE_HTTPS = '__Secure-lawoffice.signout_retry';
export const SIGN_OUT_RETRY_TTL_SECONDS = 15 * 60;

export interface SignOutRetryPayload {
  tokenHash: string | null;
  sessionId: string | null;
  userId: string | null;
  exp: number;
}

export type RememberedBrowserRevocationStatus =
  | 'revoked'
  | 'already_revoked'
  | 'expired'
  | 'absent';

export interface SignOutRememberedBrowserResult {
  status: RememberedBrowserRevocationStatus;
  revoked: boolean;
  grantId: string | null;
  userId: string | null;
  revokedSessionsCount: number;
}

export type RememberedBrowserAuthMethod = 'passkey_uv' | 'password_totp';

export interface RememberedBrowserSummary {
  id: string;
  deviceLabel: string;
  userAgent: string | null;
  ipAddress: string | null;
  authMethod: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date;
  isCurrent: boolean;
}

export interface SerializedRememberedBrowserSummary {
  id: string;
  deviceLabel: string;
  userAgent: string | null;
  ipAddress: string | null;
  authMethod: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
  isCurrent: boolean;
}

export interface ValidatedRememberedBrowserGrant {
  grantId: string;
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  twoFactorVerified: boolean;
  credentialVersion: number;
  authMethod: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date;
}

export interface IssueRememberedBrowserInput {
  userId: string;
  sessionId: string;
  authMethod: RememberedBrowserAuthMethod;
  freshUntil: Date | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  now?: Date;
}

export interface IssuedRememberedBrowserResult {
  id: string;
  rawToken: string;
  expiresAt: Date;
  cookieName: typeof REMEMBERED_BROWSER_COOKIE_HTTPS | typeof REMEMBERED_BROWSER_COOKIE_HTTP;
  secure: boolean;
}

export interface ResumedRememberedSessionResult {
  sessionId: string;
  sessionToken: string;
  createdAt: Date;
  expiresAt: Date;
  rememberedBrowserExpiresAt: Date;
}

function isHttpsAuthUrl(): boolean {
  return new URL(getEnv().BETTER_AUTH_URL).protocol === 'https:';
}

export function getRememberedBrowserCookieName():
  | typeof REMEMBERED_BROWSER_COOKIE_HTTPS
  | typeof REMEMBERED_BROWSER_COOKIE_HTTP {
  return isHttpsAuthUrl()
    ? REMEMBERED_BROWSER_COOKIE_HTTPS
    : REMEMBERED_BROWSER_COOKIE_HTTP;
}

export function hashRememberedBrowserToken(rawToken: string): string {
  return createHmac('sha256', getEnv().BETTER_AUTH_SECRET).update(rawToken).digest('hex');
}

function getSignOutRetryCookieName():
  | typeof SIGN_OUT_RETRY_COOKIE_HTTPS
  | typeof SIGN_OUT_RETRY_COOKIE_HTTP {
  return isHttpsAuthUrl() ? SIGN_OUT_RETRY_COOKIE_HTTPS : SIGN_OUT_RETRY_COOKIE_HTTP;
}

/**
 * Creates an HMAC-signed, revocation-only retry cookie value for incomplete sign-outs.
 * Stores ONLY the RB token hash (never the raw token), optional session/user IDs, and expiry.
 * MUST NEVER be accepted for authentication by requireActor or any auth endpoint.
 */
export function createSignOutRetryCookieValue(input: {
  tokenHash?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  now?: Date;
  exp?: number;
}): string {
  const nowMs = (input.now ?? new Date()).getTime();
  const maxExp = nowMs + SIGN_OUT_RETRY_TTL_SECONDS * 1000;
  const exp =
    typeof input.exp === 'number' &&
    Number.isFinite(input.exp) &&
    Number.isSafeInteger(input.exp)
      ? Math.min(input.exp, maxExp)
      : maxExp;
  const payload: SignOutRetryPayload = {
    tokenHash:
      typeof input.tokenHash === 'string' && /^[0-9a-f]{64}$/i.test(input.tokenHash)
        ? input.tokenHash.toLowerCase()
        : null,
    sessionId:
      typeof input.sessionId === 'string' &&
      input.sessionId.length > 0 &&
      input.sessionId.length <= 256 &&
      !input.sessionId.startsWith('rb:')
        ? input.sessionId
        : null,
    userId:
      typeof input.userId === 'string' &&
      input.userId.length > 0 &&
      input.userId.length <= 256
        ? input.userId
        : null,
    exp,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', getEnv().BETTER_AUTH_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

/**
 * Verifies and parses the revocation-only sign-out retry cookie from request headers.
 * Enforces strict active-scheme binding (HTTPS accepts only __Secure-, HTTP accepts only
 * unprefixed). Returns null on missing, malformed, tampered, duplicate, cross-scheme, or expired values.
 */
export function parseSignOutRetryCookieFromHeaders(
  headers?: Headers | null,
  now: Date = new Date()
): SignOutRetryPayload | null {
  const cookieHeader = headers?.get('cookie');
  if (!cookieHeader) {
    return null;
  }

  const standardEntries: string[] = [];
  const secureEntries: string[] = [];

  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name !== SIGN_OUT_RETRY_COOKIE_HTTP && name !== SIGN_OUT_RETRY_COOKIE_HTTPS) {
      continue;
    }
    const val = unquoteCookieValue(trimmed.slice(eqIdx + 1).trim()).trim();
    if (!val) continue;
    if (name === SIGN_OUT_RETRY_COOKIE_HTTPS) {
      secureEntries.push(val);
    } else {
      standardEntries.push(val);
    }
  }

  if (
    standardEntries.length > 1 ||
    secureEntries.length > 1 ||
    (standardEntries.length > 0 && secureEntries.length > 0)
  ) {
    return null;
  }

  const activeName = getSignOutRetryCookieName();
  const activeEntries =
    activeName === SIGN_OUT_RETRY_COOKIE_HTTPS ? secureEntries : standardEntries;
  const inactiveEntries =
    activeName === SIGN_OUT_RETRY_COOKIE_HTTPS ? standardEntries : secureEntries;

  if (inactiveEntries.length > 0 || activeEntries.length !== 1) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(activeEntries[0]!);
  } catch {
    return null;
  }

  const parts = decoded.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, signature] = parts;
  if (
    !encodedPayload ||
    !signature ||
    !/^[A-Za-z0-9_-]+$/.test(encodedPayload) ||
    !/^[A-Za-z0-9_-]{43}$/.test(signature)
  ) {
    return null;
  }

  const expectedSig = createHmac('sha256', getEnv().BETTER_AUTH_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const allowedKeys = new Set(['tokenHash', 'sessionId', 'userId', 'exp']);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      return null;
    }
  }

  const tokenHash = obj.tokenHash;
  const sessionId = obj.sessionId;
  const userId = obj.userId;
  const exp = obj.exp;

  if (
    tokenHash !== null &&
    (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/i.test(tokenHash))
  ) {
    return null;
  }
  if (
    sessionId !== null &&
    (typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      sessionId.length > 256 ||
      sessionId.startsWith('rb:'))
  ) {
    return null;
  }
  if (
    userId !== null &&
    (typeof userId !== 'string' || userId.length === 0 || userId.length > 256)
  ) {
    return null;
  }
  if (
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    !Number.isSafeInteger(exp) ||
    exp <= now.getTime()
  ) {
    return null;
  }

  return {
    tokenHash: tokenHash ? tokenHash.toLowerCase() : null,
    sessionId,
    userId,
    exp,
  };
}

/**
 * Deletes both strong-auth proof and passkey-UV session markers for the given session IDs.
 * Ignores empty and synthetic `rb:*` identifiers. Does not swallow persistence errors.
 */
export async function deleteSessionMarkers(
  client: Prisma.TransactionClient,
  sessionIds: readonly string[]
): Promise<void> {
  const validIds = Array.from(
    new Set(sessionIds.filter((sid) => Boolean(sid) && !sid.startsWith('rb:')))
  );
  if (validIds.length === 0) {
    return;
  }
  const identifiers = validIds.flatMap((sid) => [
    `${STRONG_AUTH_PROOF_PREFIX}${sid}`,
    `${PASSKEY_UV_SESSION_MARKER_PREFIX}${sid}`,
    `${TEAM_ADMISSION_PREFIX}${sid}`,
  ]);
  await client.verification.deleteMany({
    where: { identifier: { in: identifiers } },
  });
}

function unquoteCookieValue(val: string): string {
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1);
  }
  return val;
}

export type RememberedBrowserCookieExtraction =
  | { status: 'absent' }
  | { status: 'conflict' }
  | { status: 'present'; rawToken: string };

/**
 * Extracts a single remembered-browser cookie matching the active scheme (HTTPS/HTTP).
 * Rejects duplicate entries or mixed secure/insecure cookies fail-closed.
 */
export function extractRememberedBrowserTokenFromHeaders(
  headers?: Headers | null
): RememberedBrowserCookieExtraction {
  const cookieHeader = headers?.get('cookie');
  if (!cookieHeader) {
    return { status: 'absent' };
  }

  const standardEntries: string[] = [];
  const secureEntries: string[] = [];

  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name !== REMEMBERED_BROWSER_COOKIE_HTTP && name !== REMEMBERED_BROWSER_COOKIE_HTTPS) {
      continue;
    }
    const val = unquoteCookieValue(trimmed.slice(eqIdx + 1).trim()).trim();
    if (!val) continue;
    if (name === REMEMBERED_BROWSER_COOKIE_HTTPS) {
      secureEntries.push(val);
    } else {
      standardEntries.push(val);
    }
  }

  if (
    standardEntries.length > 1 ||
    secureEntries.length > 1 ||
    (standardEntries.length > 0 && secureEntries.length > 0)
  ) {
    return { status: 'conflict' };
  }

  const activeName = getRememberedBrowserCookieName();
  const activeEntries =
    activeName === REMEMBERED_BROWSER_COOKIE_HTTPS ? secureEntries : standardEntries;
  const inactiveEntries =
    activeName === REMEMBERED_BROWSER_COOKIE_HTTPS ? standardEntries : secureEntries;

  if (inactiveEntries.length > 0) {
    return { status: 'conflict' };
  }

  const raw = activeEntries[0];
  if (!raw) {
    return { status: 'absent' };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { status: 'conflict' };
  }

  if (!/^[A-Za-z0-9_-]{32,128}$/.test(decoded)) {
    return { status: 'conflict' };
  }

  return { status: 'present', rawToken: decoded };
}

export function hasAnyRememberedBrowserCookie(headers?: Headers | null): boolean {
  const extraction = extractRememberedBrowserTokenFromHeaders(headers);
  return extraction.status !== 'absent';
}

/**
 * Enforces the immutable 168-hour fixed lifetime with strict `<` boundary semantics.
 * Exact 168h (604,800,000 ms) fails closed.
 */
export function isRememberedBrowserWithinCap(
  grant: { createdAt: Date; expiresAt: Date; revokedAt: Date | null },
  nowMs: number = Date.now()
): boolean {
  if (grant.revokedAt !== null) {
    return false;
  }
  const createdMs = new Date(grant.createdAt).getTime();
  const expiresMs = new Date(grant.expiresAt).getTime();
  return (
    nowMs < expiresMs &&
    nowMs - createdMs < REMEMBERED_BROWSER_LIFETIME_MS
  );
}

/**
 * Builds a concise, human-friendly device label from a User-Agent string
 * without exposing raw long headers or sensitive parameters.
 */
export function buildFriendlyDeviceLabel(userAgent?: string | null): string {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  if (!ua.trim()) {
    return 'متصفح ويب';
  }

  let os = 'جهاز غير معروف';
  if (/Android/i.test(ua)) {
    os = 'Android';
  } else if (/iPhone|iPad|iPod/i.test(ua)) {
    os = /iPad/i.test(ua) ? 'iPad' : 'iPhone';
  } else if (/Windows/i.test(ua)) {
    os = 'Windows';
  } else if (/Mac OS X|Macintosh/i.test(ua)) {
    os = 'macOS';
  } else if (/CrOS/i.test(ua)) {
    os = 'ChromeOS';
  } else if (/Linux/i.test(ua)) {
    os = 'Linux';
  }

  let browser = '';
  if (/Edg\//i.test(ua)) {
    browser = 'Edge';
  } else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) {
    browser = 'Opera';
  } else if (/SamsungBrowser/i.test(ua)) {
    browser = 'Samsung Internet';
  } else if (/Firefox\//i.test(ua) || /FxiOS/i.test(ua)) {
    browser = 'Firefox';
  } else if (/Chrome\//i.test(ua) || /CriOS/i.test(ua)) {
    browser = 'Chrome';
  } else if (/Safari\//i.test(ua)) {
    browser = 'Safari';
  }

  const label = browser ? `${os} · ${browser}` : os;
  return label.slice(0, 80);
}

export function serializeRememberedBrowserSummary(
  summary: RememberedBrowserSummary
): SerializedRememberedBrowserSummary {
  return {
    id: summary.id,
    deviceLabel: summary.deviceLabel,
    userAgent: summary.userAgent,
    ipAddress: summary.ipAddress,
    authMethod: summary.authMethod,
    createdAt: summary.createdAt.toISOString(),
    expiresAt: summary.expiresAt.toISOString(),
    lastUsedAt: summary.lastUsedAt.toISOString(),
    isCurrent: summary.isCurrent,
  };
}

/**
 * Issues a fixed 7-day (168h, non-sliding) remembered-browser grant and links it
 * atomically to the authenticated session row.
 */
export async function issueRememberedBrowser(
  input: IssueRememberedBrowserInput
): Promise<IssuedRememberedBrowserResult> {
  const prisma = getPrismaClient();
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + REMEMBERED_BROWSER_LIFETIME_MS);
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = hashRememberedBrowserToken(rawToken);
  const grantId = randomUUID();
  const deviceLabel = buildFriendlyDeviceLabel(input.userAgent);
  const truncatedUa = input.userAgent ? input.userAgent.slice(0, 512) : null;
  const truncatedIp = input.ipAddress ? input.ipAddress.slice(0, 128) : null;
  const secure = isHttpsAuthUrl();
  const cookieName = getRememberedBrowserCookieName();

  await prisma.$transaction(async (tx) => {
    const userRows = await tx.$queryRaw<
      Array<{
        id: string;
        role: string;
        twoFactorEnabled: boolean | null;
        credentialVersion: number;
      }>
    >`
      SELECT id, role, "twoFactorEnabled", "credentialVersion"
      FROM "user"
      WHERE id = ${input.userId}
      FOR UPDATE
    `;
    const user = userRows[0];
    if (!user) {
      throw new Error('Cannot issue remembered browser for missing user');
    }
    if (!isLegacyRole(user.role)) throw new Error('Account unavailable');

    if (user.role === 'OWNER' || user.twoFactorEnabled === true) {
      const tf = await tx.twoFactor.findFirst({
        where: { userId: user.id },
        orderBy: { id: 'asc' },
        select: { verified: true },
      });
      if (user.twoFactorEnabled !== true || !tf || tf.verified !== true) {
        throw new Error('MFA must be verified before issuing remembered browser');
      }
    }

    await tx.rememberedBrowser.create({
      data: {
        id: grantId,
        tokenHash,
        userId: user.id,
        credentialVersion: user.credentialVersion,
        deviceLabel,
        userAgent: truncatedUa,
        ipAddress: truncatedIp,
        authMethod: input.authMethod,
        createdAt: now,
        expiresAt,
        lastUsedAt: now,
      },
    });

    await tx.rememberedBrowserSession.upsert({
      where: { sessionId: input.sessionId },
      create: {
        sessionId: input.sessionId,
        rememberedBrowserId: grantId,
        freshUntil: input.freshUntil,
        createdAt: now,
      },
      update: {
        rememberedBrowserId: grantId,
        freshUntil: input.freshUntil,
      },
    });

    await recordAuditEvent(tx, {
      userId: user.id,
      action: 'ISSUE_REMEMBERED_BROWSER',
      entityType: 'User',
      entityId: user.id,
      changedFields: {
        rememberedBrowserId: grantId,
        authMethod: input.authMethod,
        deviceLabel,
        expiresAt: expiresAt.toISOString(),
      },
    });
  });

  return {
    id: grantId,
    rawToken,
    expiresAt,
    cookieName,
    secure,
  };
}

/**
 * Validates the remembered-browser cookie from request headers fail-closed.
 * Returns null if absent, conflicted, revoked, expired (strict `< 168h`),
 * version-mismatched, missing required MFA, or account-locked.
 */
export async function validateRememberedBrowserFromHeaders(
  headers?: Headers | null,
  now: Date = new Date()
): Promise<ValidatedRememberedBrowserGrant | null> {
  const extraction = extractRememberedBrowserTokenFromHeaders(headers);
  if (extraction.status !== 'present') {
    return null;
  }

  const tokenHash = hashRememberedBrowserToken(extraction.rawToken);
  const prisma = getPrismaClient();

  const grant = await prisma.rememberedBrowser.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      tokenHash: true,
      userId: true,
      credentialVersion: true,
      authMethod: true,
      createdAt: true,
      expiresAt: true,
      lastUsedAt: true,
      revokedAt: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          twoFactorEnabled: true,
          credentialVersion: true,
          twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
        },
      },
    },
  });

  if (!grant || !grant.user) {
    return null;
  }

  const expectedBuf = Buffer.from(grant.tokenHash, 'hex');
  const actualBuf = Buffer.from(tokenHash, 'hex');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }

  if (!isRememberedBrowserWithinCap(grant, now.getTime())) {
    return null;
  }

  if (
    grant.credentialVersion === null ||
    grant.credentialVersion === undefined ||
    grant.user.credentialVersion === null ||
    grant.user.credentialVersion === undefined ||
    grant.credentialVersion !== grant.user.credentialVersion
  ) {
    return null;
  }

  if (!isLegacyRole(grant.user.role)) return null;
  const tfRecord = grant.user.twoFactors?.[0];
  if (grant.user.role === 'OWNER' && grant.user.twoFactorEnabled !== true) {
    return null;
  }
  if (grant.user.twoFactorEnabled === true && (!tfRecord || tfRecord.verified !== true)) {
    return null;
  }

  if ((await isAccountLocked(grant.user.id)) || (await isTwoFactorLocked(grant.user.id))) {
    return null;
  }

  return {
    grantId: grant.id,
    userId: grant.user.id,
    name: grant.user.name,
    email: grant.user.email,
    role: grant.user.role as UserRole,
    twoFactorVerified: grant.user.twoFactorEnabled === true ? Boolean(tfRecord?.verified) : true,
    credentialVersion: grant.user.credentialVersion,
    authMethod: grant.authMethod,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    lastUsedAt: grant.lastUsedAt,
  };
}

/**
 * Checks whether a given raw cookie token matches an already-loaded grant's tokenHash
 * using constant-time comparison.
 */
export function doesCookieMatchGrantHash(
  headers: Headers | null | undefined,
  grantTokenHash: string
): boolean {
  const extraction = extractRememberedBrowserTokenFromHeaders(headers);
  if (extraction.status !== 'present') {
    return false;
  }
  const actualHex = hashRememberedBrowserToken(extraction.rawToken);
  const expectedBuf = Buffer.from(grantTokenHash, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Atomically issues a new bounded session (`min(now + 12h, grant.expiresAt)`) for an
 * active remembered browser grant with `freshUntil: null`. NEVER extends `grant.expiresAt`.
 */
export async function resumeSessionForRememberedBrowser(
  grantId: string,
  opts: {
    expectedUserId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    oldSessionId?: string | null;
    now?: Date;
  }
): Promise<ResumedRememberedSessionResult | null> {
  const prisma = getPrismaClient();
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();

  return prisma.$transaction(async (tx) => {
    const userRows = await tx.$queryRaw<
      Array<{
        id: string;
        role: string;
        twoFactorEnabled: boolean | null;
        credentialVersion: number;
      }>
    >`
      SELECT id, role, "twoFactorEnabled", "credentialVersion"
      FROM "user"
      WHERE id = ${opts.expectedUserId}
      FOR UPDATE
    `;
    const user = userRows[0];
    if (!user || !isLegacyRole(user.role)) {
      return null;
    }

    const grantRows = await tx.$queryRaw<
      Array<{
        id: string;
        userId: string;
        credentialVersion: number;
        createdAt: Date;
        expiresAt: Date;
        revokedAt: Date | null;
      }>
    >`
      SELECT id, "userId", "credentialVersion", "createdAt", "expiresAt", "revokedAt"
      FROM "remembered_browser"
      WHERE id = ${grantId}
      FOR UPDATE
    `;
    const grant = grantRows[0];
    if (!grant || grant.userId !== user.id) {
      return null;
    }

    if (!isRememberedBrowserWithinCap(grant, nowMs)) {
      return null;
    }

    if (grant.credentialVersion !== user.credentialVersion) {
      return null;
    }

    if (user.role === 'OWNER' || user.twoFactorEnabled === true) {
      const tf = await tx.twoFactor.findFirst({
        where: { userId: user.id },
        orderBy: { id: 'asc' },
        select: { verified: true },
      });
      if (user.twoFactorEnabled !== true || !tf || tf.verified !== true) {
        return null;
      }
    }

    const sessionExpiresAt = new Date(
      Math.min(nowMs + MAX_SESSION_LIFETIME_MS, new Date(grant.expiresAt).getTime())
    );
    if (sessionExpiresAt.getTime() <= nowMs) {
      return null;
    }

    if (opts.oldSessionId && !opts.oldSessionId.startsWith('rb:')) {
      await tx.session.deleteMany({
        where: { id: opts.oldSessionId, userId: user.id },
      });
    }

    const sessionId = randomUUID();
    const sessionToken = randomBytes(32).toString('base64url');

    await tx.session.create({
      data: {
        id: sessionId,
        token: sessionToken,
        userId: user.id,
        credentialVersion: user.credentialVersion,
        expiresAt: sessionExpiresAt,
        createdAt: now,
        updatedAt: now,
        ipAddress: opts.ipAddress ? opts.ipAddress.slice(0, 128) : null,
        userAgent: opts.userAgent ? opts.userAgent.slice(0, 512) : null,
      },
    });

    await tx.rememberedBrowserSession.create({
      data: {
        sessionId,
        rememberedBrowserId: grant.id,
        freshUntil: null,
        createdAt: now,
      },
    });

    await tx.rememberedBrowser.update({
      where: { id: grant.id },
      data: { lastUsedAt: now },
    });

    await recordAuditEvent(tx, {
      userId: user.id,
      action: 'RESUME_REMEMBERED_BROWSER',
      entityType: 'User',
      entityId: user.id,
      changedFields: {
        rememberedBrowserId: grant.id,
        sessionId,
        sessionExpiresAt: sessionExpiresAt.toISOString(),
        rememberedBrowserExpiresAt: new Date(grant.expiresAt).toISOString(),
      },
    });

    return {
      sessionId,
      sessionToken,
      createdAt: now,
      expiresAt: sessionExpiresAt,
      rememberedBrowserExpiresAt: new Date(grant.expiresAt),
    };
  });
}

/**
 * Lists all active, non-revoked, non-expired remembered browsers belonging to `userId`.
 */
export async function listRememberedBrowsers(
  userId: string,
  currentGrantId?: string | null,
  now: Date = new Date()
): Promise<RememberedBrowserSummary[]> {
  const prisma = getPrismaClient();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { credentialVersion: true },
  });
  if (!user) {
    return [];
  }

  const minCreatedAt = new Date(now.getTime() - REMEMBERED_BROWSER_LIFETIME_MS);
  const rows = await prisma.rememberedBrowser.findMany({
    where: {
      userId,
      credentialVersion: user.credentialVersion,
      revokedAt: null,
      expiresAt: { gt: now },
      createdAt: { gt: minCreatedAt },
    },
    orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      deviceLabel: true,
      userAgent: true,
      ipAddress: true,
      authMethod: true,
      createdAt: true,
      expiresAt: true,
      lastUsedAt: true,
    },
  });

  return rows.map((row) => ({
    id: row.id,
    deviceLabel: row.deviceLabel,
    userAgent: row.userAgent,
    ipAddress: row.ipAddress,
    authMethod: row.authMethod,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    isCurrent: Boolean(currentGrantId && row.id === currentGrantId),
  }));
}

/**
 * Revokes a single remembered-browser grant and atomically deletes all sessions linked to it.
 */
export async function revokeRememberedBrowser(
  grantId: string,
  actor: Actor,
  now: Date = new Date()
): Promise<{ revoked: boolean; revokedCurrent: boolean }> {
  const prisma = getPrismaClient();
  const target = await prisma.rememberedBrowser.findUnique({
    where: { id: grantId },
    select: { id: true, userId: true, revokedAt: true },
  });

  if (!target) {
    return { revoked: false, revokedCurrent: false };
  }

  const isSelf = target.userId === actor.id;
  const isSecurityAdmin = authorize(actor, 'MANAGE_SECURITY');
  if (!isSelf && !isSecurityAdmin) {
    throw new AuthorizationError('غير مصرح لك بإلغاء متصفح متذكّر تابع لمستخدم آخر.');
  }

  return prisma.$transaction(async (tx) => {
    const links = await tx.rememberedBrowserSession.findMany({
      where: { rememberedBrowserId: target.id },
      select: { sessionId: true },
    });
    const sessionIds = links.map((l) => l.sessionId);

    const { count } = await tx.rememberedBrowser.updateMany({
      where: { id: target.id, userId: target.userId, revokedAt: null },
      data: { revokedAt: now },
    });

    if (sessionIds.length > 0) {
      await tx.session.deleteMany({
        where: { id: { in: sessionIds }, userId: target.userId },
      });
      await deleteSessionMarkers(tx, sessionIds);
    }

    if (count > 0 || sessionIds.length > 0) {
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REVOKE_REMEMBERED_BROWSER',
        entityType: 'User',
        entityId: target.userId,
        changedFields: {
          rememberedBrowserId: target.id,
          revokedSessionsCount: sessionIds.length,
          selfRevoke: isSelf,
        },
      });
    }

    const revokedCurrent = Boolean(
      actor.rememberedBrowserId === target.id || sessionIds.includes(actor.sessionId)
    );
    return { revoked: count > 0, revokedCurrent };
  });
}

/**
 * Revokes all active remembered-browser grants for the specified user.
 * When `opts.keepSessionId` is provided, unlinks that session so it survives
 * as an ordinary session while deleting all other dependent sessions.
 */
export async function revokeAllRememberedBrowsersForUser(
  userId: string,
  opts: {
    tx?: Prisma.TransactionClient;
    keepSessionId?: string | null;
    keepGrantId?: string | null;
    actorId?: string;
    action?: string;
    reason?: string;
    now?: Date;
  } = {}
): Promise<number> {
  const now = opts.now ?? new Date();
  const actorId = opts.actorId ?? userId;
  const action = opts.action ?? 'REVOKE_ALL_REMEMBERED_BROWSERS';

  const execute = async (client: Prisma.TransactionClient): Promise<number> => {
    const grantWhere: Prisma.RememberedBrowserWhereInput = {
      userId,
      revokedAt: null,
      ...(opts.keepGrantId ? { id: { not: opts.keepGrantId } } : {}),
    };

    const activeGrants = await client.rememberedBrowser.findMany({
      where: grantWhere,
      select: { id: true },
    });
    if (activeGrants.length === 0) {
      return 0;
    }
    const grantIds = activeGrants.map((g) => g.id);

    const links = await client.rememberedBrowserSession.findMany({
      where: { rememberedBrowserId: { in: grantIds } },
      select: { sessionId: true },
    });

    if (opts.keepSessionId && !opts.keepSessionId.startsWith('rb:')) {
      await client.rememberedBrowserSession.deleteMany({
        where: { sessionId: opts.keepSessionId, rememberedBrowserId: { in: grantIds } },
      });
    }

    const sessionsToDelete = links
      .map((l) => l.sessionId)
      .filter((sid) => sid !== opts.keepSessionId);

    if (sessionsToDelete.length > 0) {
      await client.session.deleteMany({
        where: { id: { in: sessionsToDelete }, userId },
      });
      await deleteSessionMarkers(client, sessionsToDelete);
    }

    const { count } = await client.rememberedBrowser.updateMany({
      where: { id: { in: grantIds }, userId, revokedAt: null },
      data: { revokedAt: now },
    });

    if (count > 0) {
      await recordAuditEvent(client, {
        userId: actorId,
        action,
        entityType: 'User',
        entityId: userId,
        changedFields: {
          revokedGrantsCount: count,
          revokedSessionsCount: sessionsToDelete.length,
        },
        ...(opts.reason ? { reason: opts.reason } : {}),
      });
    }

    return count;
  };

  if (opts.tx) {
    return execute(opts.tx);
  }
  return getPrismaClient().$transaction(execute);
}

/**
 * Actor-authorized wrapper to revoke all remembered browsers belonging to `actor.id`.
 */
export async function revokeAllRememberedBrowsers(
  actor: Actor,
  opts: { keepCurrent?: boolean; reason?: string; now?: Date } = {}
): Promise<{ count: number; revokedCurrent: boolean }> {
  const keepGrantId = opts.keepCurrent ? actor.rememberedBrowserId ?? null : null;
  const keepSessionId = opts.keepCurrent ? actor.sessionId : null;
  const count = await revokeAllRememberedBrowsersForUser(actor.id, {
    keepGrantId,
    keepSessionId,
    actorId: actor.id,
    action: 'REVOKE_ALL_REMEMBERED_BROWSERS',
    reason: opts.reason,
    now: opts.now,
  });
  return {
    count,
    revokedCurrent: Boolean(!opts.keepCurrent && actor.rememberedBrowserId),
  };
}

/**
 * Revokes the remembered-browser grant associated with the current cookie, retry payload,
 * or session ID, deletes all linked sessions and their markers, and returns structured status.
 * Unexpected DB/persistence errors propagate so callers can fail closed with HTTP 503.
 */
export async function revokeRememberedBrowserByHeadersOrSession(params: {
  /** Verified session's grant captured before provider cleanup. */
  linkedGrantId?: string | null;
  headers?: Headers | null;
  sessionId?: string | null;
  userId?: string | null;
  retryPayload?: SignOutRetryPayload | null;
  now?: Date;
}): Promise<SignOutRememberedBrowserResult> {
  const prisma = getPrismaClient();
  const now = params.now ?? new Date();
  const candidateSessionIds = Array.from(
    new Set(
      [params.sessionId, params.retryPayload?.sessionId].filter(
        (sid): sid is string => Boolean(sid) && !sid!.startsWith('rb:')
      )
    )
  );
  const fallbackUserId = params.userId ?? params.retryPayload?.userId ?? null;
  let grantId = params.linkedGrantId ?? null;

  const extraction = extractRememberedBrowserTokenFromHeaders(params.headers);
  if (!grantId && extraction.status === 'present') {
    const tokenHash = hashRememberedBrowserToken(extraction.rawToken);
    const grant = await prisma.rememberedBrowser.findUnique({
      where: { tokenHash },
      select: { id: true },
    });
    if (grant) {
      grantId = grant.id;
    }
  }

  if (!grantId && params.retryPayload?.tokenHash) {
    const grant = await prisma.rememberedBrowser.findUnique({
      where: {
        tokenHash: params.retryPayload.tokenHash,
        ...(params.retryPayload.userId ? { userId: params.retryPayload.userId } : {}),
      },
      select: { id: true },
    });
    if (grant) {
      grantId = grant.id;
    }
  }

  if (!grantId) {
    for (const sid of candidateSessionIds) {
      const link = await prisma.rememberedBrowserSession.findUnique({
        where: { sessionId: sid },
        select: { rememberedBrowserId: true },
      });
      if (link) {
        grantId = link.rememberedBrowserId;
        break;
      }
    }
  }

  if (!grantId) {
    let revokedSessionsCount = 0;
    if (candidateSessionIds.length > 0) {
      revokedSessionsCount = await prisma.$transaction(async (tx) => {
        const { count } = await tx.session.deleteMany({
          where: {
            id: { in: candidateSessionIds },
            ...(fallbackUserId ? { userId: fallbackUserId } : {}),
          },
        });
        await deleteSessionMarkers(tx, candidateSessionIds);
        return count;
      });
    }
    return {
      status: 'absent',
      revoked: false,
      grantId: null,
      userId: fallbackUserId,
      revokedSessionsCount,
    };
  }

  return prisma.$transaction(async (tx) => {
    // Serialize with resume before enumerating sibling sessions.
    const [grant] = await tx.$queryRaw<Array<{
      id: string;
      userId: string;
      createdAt: Date;
      expiresAt: Date;
      revokedAt: Date | null;
    }>>`
      SELECT id, "userId", "createdAt", "expiresAt", "revokedAt"
      FROM "remembered_browser" WHERE id = ${grantId} FOR UPDATE
    `;
    if (params.linkedGrantId && grant && grant.userId !== params.userId) {
      throw new Error('Session grant owner mismatch');
    }

    if (!grant) {
      let revokedSessionsCount = 0;
      if (candidateSessionIds.length > 0) {
        const { count } = await tx.session.deleteMany({
          where: {
            id: { in: candidateSessionIds },
            ...(fallbackUserId ? { userId: fallbackUserId } : {}),
          },
        });
        await deleteSessionMarkers(tx, candidateSessionIds);
        revokedSessionsCount = count;
      }
      return {
        status: 'absent' as const,
        revoked: false,
        grantId: null,
        userId: fallbackUserId,
        revokedSessionsCount,
      };
    }

    const links = await tx.rememberedBrowserSession.findMany({
      where: { rememberedBrowserId: grant.id },
      select: { sessionId: true },
    });
    const linkedSessionIds = links
      .map((l) => l.sessionId)
      .filter((sid) => !sid.startsWith('rb:'));

    const sessionIdSet = new Set<string>(linkedSessionIds);
    const maybeAppendExtraSession = async (
      sid: string | null | undefined,
      declaredUserId: string | null | undefined
    ) => {
      if (!sid || sid.startsWith('rb:') || sessionIdSet.has(sid)) {
        return;
      }
      if (!declaredUserId || declaredUserId === grant.userId) {
        sessionIdSet.add(sid);
        return;
      }
      const owned = await tx.session.findFirst({
        where: { id: sid, userId: grant.userId },
        select: { id: true },
      });
      if (owned) {
        sessionIdSet.add(sid);
      }
    };

    await maybeAppendExtraSession(params.sessionId, params.userId);
    await maybeAppendExtraSession(params.retryPayload?.sessionId, params.retryPayload?.userId);

    const allSessionIds = Array.from(sessionIdSet);

    const isAlreadyRevoked = grant.revokedAt !== null;
    const isExpired = !isAlreadyRevoked && !isRememberedBrowserWithinCap(grant, now.getTime());

    if (isAlreadyRevoked) {
      let revokedSessionsCount = 0;
      if (allSessionIds.length > 0) {
        const { count } = await tx.session.deleteMany({
          where: { id: { in: allSessionIds }, userId: grant.userId },
        });
        revokedSessionsCount = count;
        await deleteSessionMarkers(tx, allSessionIds);
      }
      return {
        status: 'already_revoked' as const,
        revoked: false,
        grantId: grant.id,
        userId: grant.userId,
        revokedSessionsCount,
      };
    }

    if (isExpired) {
      await tx.rememberedBrowser.updateMany({
        where: { id: grant.id, userId: grant.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      let revokedSessionsCount = 0;
      if (allSessionIds.length > 0) {
        const { count } = await tx.session.deleteMany({
          where: { id: { in: allSessionIds }, userId: grant.userId },
        });
        revokedSessionsCount = count;
        await deleteSessionMarkers(tx, allSessionIds);
      }
      return {
        status: 'expired' as const,
        revoked: false,
        grantId: grant.id,
        userId: grant.userId,
        revokedSessionsCount,
      };
    }

    const { count: updatedCount } = await tx.rememberedBrowser.updateMany({
      where: { id: grant.id, userId: grant.userId, revokedAt: null },
      data: { revokedAt: now },
    });

    let revokedSessionsCount = 0;
    if (allSessionIds.length > 0) {
      const { count } = await tx.session.deleteMany({
        where: { id: { in: allSessionIds }, userId: grant.userId },
      });
      revokedSessionsCount = count;
      await deleteSessionMarkers(tx, allSessionIds);
    }

    if (updatedCount > 0) {
      await recordAuditEvent(tx, {
        userId: grant.userId,
        action: 'REVOKE_REMEMBERED_BROWSER',
        entityType: 'User',
        entityId: grant.userId,
        changedFields: {
          rememberedBrowserId: grant.id,
          revokedSessionsCount,
        },
        reason: 'SIGN_OUT',
      });
      return {
        status: 'revoked' as const,
        revoked: true,
        grantId: grant.id,
        userId: grant.userId,
        revokedSessionsCount,
      };
    }

    return {
      status: 'already_revoked' as const,
      revoked: false,
      grantId: grant.id,
      userId: grant.userId,
      revokedSessionsCount,
    };
  });
}

export async function markPasskeyUvSession(
  sessionId: string,
  expiresAt: Date
): Promise<void> {
  const prisma = getPrismaClient();
  const identifier = `${PASSKEY_UV_SESSION_MARKER_PREFIX}${sessionId}`;
  await prisma.verification.deleteMany({ where: { identifier } }).catch(() => {});
  await prisma.verification.create({
    data: {
      id: randomUUID(),
      identifier,
      value: 'no-step-up',
      expiresAt,
    },
  });
}

export async function clearPasskeyUvSessionMarker(
  tx: Prisma.TransactionClient,
  sessionId: string
): Promise<void> {
  await tx.verification.deleteMany({
    where: { identifier: `${PASSKEY_UV_SESSION_MARKER_PREFIX}${sessionId}` },
  });
}

export async function isPasskeyUvSession(sessionId: string, client?: Prisma.TransactionClient): Promise<boolean> {
  const prisma = client ?? getPrismaClient();
  const row = await prisma.verification.findFirst({
    where: { identifier: `${PASSKEY_UV_SESSION_MARKER_PREFIX}${sessionId}` },
    select: { id: true },
  });
  return Boolean(row);
}

export function getRememberedBrowserCookieAttributes(expiresAt: Date): {
  path: '/';
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  expires: Date;
} {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsAuthUrl(),
    expires: expiresAt,
  };
}
