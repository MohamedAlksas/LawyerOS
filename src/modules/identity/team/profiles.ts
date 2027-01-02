import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getEnv } from '@/lib/env';
import { AuthorizationError } from '../types';
import { TEAM_ADMISSION_PREFIX, deleteSessionMarkers } from '../remembered-browsers';
import { INACTIVITY_TIMEOUT_MS, MAX_SESSION_LIFETIME_MS } from '../session-limits';

type Tx = Prisma.TransactionClient;
const grantPrefix = 'team-grant-profile:';
export const deviceIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
const proofSchema = z.strictObject({
  userId: z.string(),
  credentialVersion: z.number().int(),
  revision: z.number().int(),
  deviceId: deviceIdSchema,
  method: z.enum(['password_totp', 'passkey_uv', 'backup_code']),
  grantId: z.string().nullable(),
});
type Proof = z.infer<typeof proofSchema>;

function digest(...parts: string[]) {
  return createHmac('sha256', getEnv().BETTER_AUTH_SECRET)
    .update(JSON.stringify(['team-profile-v1', ...parts]))
    .digest('hex');
}

// A signed browser nonce groups sessions. It never authenticates a user. The
// administration handle is a separate, user-scoped digest of this nonce.
export function browserProfile(userId: string, headers?: Headers, issuing = false) {
  const secure = new URL(getEnv().BETTER_AUTH_URL).protocol === 'https:';
  const base = 'diwan.team-profile';
  const name = secure ? '__Host-' + base : base;
  const cookies = (headers?.get('cookie') ?? '')
    .split(';')
    .map((v) => v.trim())
    .filter((v) => [base, '__Host-' + base].includes(v.split('=')[0]));
  let nonce: string;
  if (!cookies.length) {
    if (!issuing) throw new AuthorizationError();
    nonce = randomBytes(32).toString('base64url');
  } else {
    if (cookies.length !== 1 || !cookies[0].startsWith(name + '=')) throw new AuthorizationError();
    const match = /^([\w-]{43})\.([0-9a-f]{64})$/.exec(cookies[0].slice(name.length + 1));
    if (!match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(digest('sign', match[1]))))
      throw new AuthorizationError();
    nonce = match[1];
  }
  // Refresh on admission so the nonce survives the full lifetime of a new grant.
  const cookie = {
    name,
    value: nonce + '.' + digest('sign', nonce),
    httpOnly: true,
    secure,
    sameSite: 'strict' as const,
    path: '/',
    maxAge: 7 * 86400,
  };
  return { deviceId: digest('handle', userId, nonce), cookie, created: !cookies.length };
}

export async function bindProfile(
  tx: Tx,
  sessionId: string,
  expiresAt: Date,
  proof: Proof,
  grantExpiry?: Date,
) {
  if (proof.grantId) {
    if (!grantExpiry) throw new AuthorizationError();
    const id = grantPrefix + proof.grantId;
    const mapping = await tx.verification.upsert({
      where: { id },
      update: {},
      create: { id, identifier: id, value: proof.deviceId, expiresAt: grantExpiry },
    });
    if (mapping.value !== proof.deviceId || mapping.expiresAt <= new Date())
      throw new AuthorizationError();
  }
  const id = TEAM_ADMISSION_PREFIX + sessionId;
  await tx.verification.create({
    data: { id, identifier: id, value: JSON.stringify(proof), expiresAt },
  });
}

export async function readAdmission(tx: Tx, sessionId: string, now: Date) {
  const row = await tx.verification.findUnique({
    where: { id: TEAM_ADMISSION_PREFIX + sessionId },
  });
  if (!row || row.expiresAt <= now) throw new AuthorizationError();
  return proofSchema.parse(JSON.parse(row.value));
}

export async function inventory(tx: Tx, userId: string, now: Date) {
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      role: true,
      credentialVersion: true,
      sessions: {
        where: { expiresAt: { gt: now } },
        select: {
          id: true,
          credentialVersion: true,
          createdAt: true,
          updatedAt: true,
          expiresAt: true,
          rememberedBrowserSession: { select: { rememberedBrowserId: true } },
        },
      },
      rememberedBrowsers: {
        where: { revokedAt: null, expiresAt: { gt: now } },
        select: {
          id: true,
          credentialVersion: true,
          deviceLabel: true,
          lastUsedAt: true,
          expiresAt: true,
        },
      },
    },
  });
  if (user.role !== 'LAWYER') throw new AuthorizationError();
  const rows = await tx.verification.findMany({
    where: {
      expiresAt: { gt: now },
      id: {
        in: [
          ...user.sessions.map((s) => TEAM_ADMISSION_PREFIX + s.id),
          ...user.rememberedBrowsers.map((g) => grantPrefix + g.id),
        ],
      },
    },
    select: { id: true, value: true },
  });
  const lookup = new Map(rows.map((r) => [r.id, r.value]));
  const devices = new Map<
    string,
    {
      deviceId: string;
      deviceLabel: string | null;
      lastUsedAt: Date;
      expiresAt: Date;
      remembered: boolean;
    }
  >();
  const sessionIds = new Map<string, string>();
  const activeIds = new Set<string>();
  const grantIds = new Map<string, string>();
  const sessions = [];
  function track(deviceId: string, used: Date, expires: Date, label: string | null) {
    const prev = devices.get(deviceId);
    devices.set(deviceId, {
      deviceId,
      deviceLabel: label ?? prev?.deviceLabel ?? null,
      remembered: label !== null || !!prev?.remembered,
      lastUsedAt: prev && prev.lastUsedAt > used ? prev.lastUsedAt : used,
      expiresAt: prev && prev.expiresAt > expires ? prev.expiresAt : expires,
    });
  }
  for (const g of user.rememberedBrowsers) {
    if (g.credentialVersion !== user.credentialVersion) continue;
    // Unbound legacy grants still occupy a slot and can be revoked.
    const deviceId = deviceIdSchema.parse(
      lookup.get(grantPrefix + g.id) ?? digest('unbound', userId, g.id),
    );
    grantIds.set(g.id, deviceId);
    track(deviceId, g.lastUsedAt, g.expiresAt, g.deviceLabel);
  }
  for (const s of user.sessions) {
    const raw = lookup.get(TEAM_ADMISSION_PREFIX + s.id);
    if (!raw || s.credentialVersion !== user.credentialVersion) continue;
    const proof = proofSchema.parse(JSON.parse(raw));
    if (proof.userId !== userId || proof.credentialVersion !== user.credentialVersion) continue;
    const { deviceId } = proof;
    sessionIds.set(s.id, deviceId);
    const link = s.rememberedBrowserSession?.rememberedBrowserId ?? null;
    if (proof.grantId !== link || (link && grantIds.get(link) !== deviceId)) continue;
    const expiresAt = new Date(
      Math.min(
        +s.expiresAt,
        +s.createdAt + MAX_SESSION_LIFETIME_MS,
        +s.updatedAt + INACTIVITY_TIMEOUT_MS,
      ),
    );
    if (expiresAt <= now) continue;
    activeIds.add(s.id);
    track(deviceId, s.updatedAt, expiresAt, null);
    sessions.push({ deviceId, createdAt: s.createdAt, updatedAt: s.updatedAt, expiresAt });
  }
  return { sessions, devices: [...devices.values()], grantIds, sessionIds, activeIds };
}

export async function revokeProfile(tx: Tx, userId: string, deviceId: string, now: Date) {
  const { devices, sessionIds, grantIds } = await inventory(tx, userId, now);
  if (!devices.some((d) => d.deviceId === deviceId)) return false;
  const grants = [...grantIds].filter(([, d]) => d === deviceId).map(([id]) => id);
  const ids = [...sessionIds].filter(([, d]) => d === deviceId).map(([id]) => id);
  const linked = await tx.session.findMany({
    where: {
      userId,
      OR: [
        { id: { in: ids } },
        { rememberedBrowserSession: { rememberedBrowserId: { in: grants } } },
      ],
    },
    select: { id: true },
  });
  const affected = linked.map((s) => s.id);
  await tx.rememberedBrowser.updateMany({
    where: { userId, id: { in: grants }, revokedAt: null },
    data: { revokedAt: now },
  });
  await deleteSessionMarkers(tx, affected);
  await tx.session.deleteMany({ where: { userId, id: { in: affected } } });
  await tx.verification.deleteMany({ where: { id: { in: grants.map((id) => grantPrefix + id) } } });
  return true;
}
