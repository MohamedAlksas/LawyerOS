import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { getIP } from 'better-auth/api';
import * as authModule from '@/lib/auth';
import { getEnv, parseTrustedProxyIps } from '@/lib/env';
import type { Actor } from '@/modules/identity/types';
import {
  isAccountLocked,
  isSignInLocked,
  recordSignInAuthFailure,
  resetSignInAuthFailure,
} from '@/modules/identity/lockout';
import {
  getSanitizedReadinessSummary,
  resetReadinessSummaryCache,
} from '@/modules/operations/ops-health';
import * as importHttpModule from '@/modules/operations/import-http';
import { MAX_IMPORT_FILE_BYTES } from '@/modules/operations/import-types';
import { POST as previewPOST } from '@/app/api/imports/preview/route';
import { POST as commitPOST } from '@/app/api/imports/[id]/commit/route';
import { POST as rollbackPOST } from '@/app/api/imports/[id]/rollback/route';

const OWNER_ACTOR: Actor = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'مالك اختبار',
  email: 'owner@example.test',
  role: 'OWNER',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

function makeChunkedRequest(
  url: string,
  contentType: string,
  origin: string,
  chunkSize: number,
  chunkCount: number
): Request {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunkCount) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
    },
  });
  return new Request(url, {
    method: 'POST',
    headers: {
      origin,
      'content-type': contentType,
    },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

describe('Security Audit Batch 3: Lockout Scoping, Readiness Coalescing & Bounded Import Bodies', () => {
  beforeEach(() => {
    resetReadinessSummaryCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetReadinessSummaryCache();
  });

  it('X-8fa5e2e2cf: scopes sign-in failures by (userId, clientIp) and isolates authenticated account lockout', async () => {
    const store = new Map<string, { id: string; identifier: string; value: string; expiresAt: Date }>();
    let seq = 0;
    const mockPrisma = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: OWNER_ACTOR.id }]),
      verification: {
        findFirst: vi.fn(async ({ where }: { where: { identifier: string } }) => {
          return store.get(where.identifier) ?? null;
        }),
        create: vi.fn(async ({ data }: { data: { id: string; identifier: string; value: string; expiresAt: Date } }) => {
          store.set(data.identifier, data);
          return data;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { value: string; expiresAt: Date } }) => {
          for (const [k, v] of store.entries()) {
            if (v.id === where.id) {
              const updated = { ...v, ...data, id: v.id || String(++seq) };
              store.set(k, updated);
              return updated;
            }
          }
          throw new Error('not found');
        }),
        deleteMany: vi.fn(async ({ where }: { where: { identifier: string } }) => {
          const existed = store.delete(where.identifier);
          return { count: existed ? 1 : 0 };
        }),
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma)),
    } as unknown as PrismaClient;

    vi.spyOn(authModule, 'getPrismaClient').mockReturnValue(mockPrisma);

    const attackerIp = '203.0.113.50';
    const ownerIp = '198.51.100.10';

    for (let i = 0; i < 4; i++) {
      const r = await recordSignInAuthFailure(OWNER_ACTOR.id, attackerIp);
      expect(r.locked).toBe(false);
    }
    const lock5 = await recordSignInAuthFailure(OWNER_ACTOR.id, attackerIp);
    expect(lock5.locked).toBe(true);

    expect(await isSignInLocked(OWNER_ACTOR.id, attackerIp)).toBe(true);
    expect(await isSignInLocked(OWNER_ACTOR.id, ownerIp)).toBe(false);
    // Authenticated credential actions (/change-password, regenerateRecoveryCodes) remain unlocked
    expect(await isAccountLocked(OWNER_ACTOR.id)).toBe(false);

    await resetSignInAuthFailure(OWNER_ACTOR.id, ownerIp);
    expect(await isSignInLocked(OWNER_ACTOR.id, attackerIp)).toBe(true);

    await resetSignInAuthFailure(OWNER_ACTOR.id, attackerIp);
    expect(await isSignInLocked(OWNER_ACTOR.id, attackerIp)).toBe(false);

    // Verify client IP normalization (trimming + lowercase) shares the same counter
    for (let i = 0; i < 5; i++) {
      await recordSignInAuthFailure(OWNER_ACTOR.id, ' 2001:DB8::1 ');
    }
    expect(await isSignInLocked(OWNER_ACTOR.id, '2001:db8::1')).toBe(true);
    expect(await isSignInLocked(OWNER_ACTOR.id, '2001:db8::2')).toBe(false);
    expect(await isAccountLocked(OWNER_ACTOR.id)).toBe(false);

    // Ensure trusted proxy stripping prevents leftmost X-Forwarded-For spoofing
    const req = new Request('http://127.0.0.1:3000/api/auth/sign-in/email', {
      headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.50, 127.0.0.1' },
    });
    const resolvedIp = getIP(req, {
      advanced: {
        ipAddress: {
          trustedProxies: parseTrustedProxyIps('127.0.0.1,::1'),
        },
      },
    } as Parameters<typeof getIP>[1]);
    expect(resolvedIp).toBe('203.0.113.50');
  });

  it('X-041a31a346: coalesces concurrent getSanitizedReadinessSummary calls and caches within TTL', async () => {
    let findCalls = 0;
    const mockPrisma = {
      workerHeartbeat: {
        findUnique: vi.fn(async () => {
          findCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return {
            workerId: 'w1',
            lastPollAt: new Date(),
            lastSuccessAt: new Date(),
            lastErrorAt: null,
            lastError: null,
            restoreMode: false,
          };
        }),
      },
    } as unknown as PrismaClient;

    vi.spyOn(authModule, 'getPrismaClient').mockReturnValue(mockPrisma);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => getSanitizedReadinessSummary({ cacheTtlMs: 5_000 }))
    );
    expect(results).toHaveLength(5);
    expect(findCalls).toBe(1);

    // Subsequent sequential call within TTL reuses cached value
    await getSanitizedReadinessSummary({ cacheTtlMs: 5_000 });
    expect(findCalls).toBe(1);

    // Cache cleared forces a new query
    resetReadinessSummaryCache();
    await getSanitizedReadinessSummary({ cacheTtlMs: 5_000 });
    expect(findCalls).toBe(2);

    // In test mode without explicit cacheTtlMs, sequential calls do not cache
    resetReadinessSummaryCache();
    await getSanitizedReadinessSummary();
    await getSanitizedReadinessSummary();
    expect(findCalls).toBe(4);

    // Outside test mode, default TTL is 2,000 ms and expires cleanly
    resetReadinessSummaryCache();
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await getSanitizedReadinessSummary();
      expect(findCalls).toBe(5);
      fakeNow += 1_500;
      await getSanitizedReadinessSummary();
      expect(findCalls).toBe(5);
      fakeNow += 501; // +2,001 ms total -> cache expired
      await getSanitizedReadinessSummary();
      expect(findCalls).toBe(6);

      // Marker file change immediately invalidates cached readiness summary within TTL
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-ops-cache-'));
      try {
        const markerPath = path.join(tmpDir, 'backup-status.json');
        vi.stubEnv('BACKUP_STATUS_MARKER_PATH', markerPath);
        getEnv(true);
        resetReadinessSummaryCache();
        await getSanitizedReadinessSummary();
        expect(findCalls).toBe(7);
        await getSanitizedReadinessSummary();
        expect(findCalls).toBe(7);

        fs.writeFileSync(
          markerPath,
          JSON.stringify({ schemaVersion: 1, lastAttemptStatus: 'SUCCESS' }),
          'utf8'
        );
        await getSanitizedReadinessSummary();
        expect(findCalls).toBe(8);
        await getSanitizedReadinessSummary();
        expect(findCalls).toBe(8);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      vi.unstubAllEnvs();
      getEnv(true);
      nowSpy.mockRestore();
      resetReadinessSummaryCache();
    }
  });

  it('F-f064d6e706: aborts oversized chunked bodies without Content-Length on import mutation routes', async () => {
    const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;
    vi.spyOn(importHttpModule, 'requireImportActor').mockResolvedValue(OWNER_ACTOR);

    // /api/imports/preview multipart/form-data (> 2 MiB + 256 KiB)
    const oversizedMultipart = makeChunkedRequest(
      `${trustedOrigin}/api/imports/preview`,
      'multipart/form-data; boundary=----TestBoundary',
      trustedOrigin,
      256 * 1024,
      Math.ceil((MAX_IMPORT_FILE_BYTES + 512 * 1024) / (256 * 1024))
    );
    const mpRes = await previewPOST(oversizedMultipart);
    expect(mpRes.status).toBe(400);

    // /api/imports/preview application/json (> 4 MiB)
    const oversizedPreviewJson = makeChunkedRequest(
      `${trustedOrigin}/api/imports/preview`,
      'application/json',
      trustedOrigin,
      512 * 1024,
      Math.ceil((MAX_IMPORT_FILE_BYTES * 2 + 512 * 1024) / (512 * 1024))
    );
    const pjRes = await previewPOST(oversizedPreviewJson);
    expect(pjRes.status).toBe(400);

    // /api/imports/[id]/commit (> 128 KiB)
    const oversizedCommit = makeChunkedRequest(
      `${trustedOrigin}/api/imports/batch-1/commit`,
      'application/json',
      trustedOrigin,
      32 * 1024,
      6
    );
    const cRes = await commitPOST(oversizedCommit, { params: Promise.resolve({ id: 'batch-1' }) });
    expect(cRes.status).toBe(400);

    // /api/imports/[id]/rollback (> 128 KiB)
    const oversizedRollback = makeChunkedRequest(
      `${trustedOrigin}/api/imports/batch-1/rollback`,
      'application/json',
      trustedOrigin,
      32 * 1024,
      6
    );
    const rRes = await rollbackPOST(oversizedRollback, { params: Promise.resolve({ id: 'batch-1' }) });
    expect(rRes.status).toBe(400);

    // Malformed Content-Length and non-JSON Content-Type rejected on commit and rollback
    for (const [fn, path] of [
      [commitPOST, 'commit'],
      [rollbackPOST, 'rollback'],
    ] as const) {
      const badLengthReq = new Request(`${trustedOrigin}/api/imports/batch-1/${path}`, {
        method: 'POST',
        headers: {
          origin: trustedOrigin,
          'content-type': 'application/json',
          'content-length': 'not-a-number',
        },
        body: '{}',
      });
      const badLengthRes = await fn(badLengthReq, { params: Promise.resolve({ id: 'batch-1' }) });
      expect(badLengthRes.status).toBe(400);

      const badTypeReq = new Request(`${trustedOrigin}/api/imports/batch-1/${path}`, {
        method: 'POST',
        headers: {
          origin: trustedOrigin,
          'content-type': 'text/plain',
        },
        body: '{}',
      });
      const badTypeRes = await fn(badTypeReq, { params: Promise.resolve({ id: 'batch-1' }) });
      expect(badTypeRes.status).toBe(400);
    }
  });
});
