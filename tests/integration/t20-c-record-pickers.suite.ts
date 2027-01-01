import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { normalizeArabicText } from '@/lib/normalization';
import { createPrismaPgAdapter } from '@/lib/prisma-pg-adapter';
import { visibleClient } from '@/lib/visible-entries';
import { AuthorizationError } from '@/modules/identity/types';
import { MatterArchivedError, NotFoundError } from '@/modules/matters/matter-types';
import {
  FinanceValidationError,
  MatterArchivedError as FinanceMatterArchivedError,
  NotFoundError as FinanceNotFoundError,
  ScopeMismatchError,
  approveFeeAgreement,
  getClientStatement,
  postMixedReceipt,
  postOpeningBalance,
  postTransaction,
  receiveClientAdvance,
  recordMatterExpense,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import { previewReport } from '@/modules/operations/export-service';
import { createTask, listSelectableMatters } from '@/modules/productivity/productivity-service';
import { createDeadline } from '@/modules/scheduling/deadline-service';
import {
  listPickerCourts,
  listPickerDeadlineDocuments,
  listPickerFinanceMatters,
  listPickerParties,
  listPickerProductivityMatters,
  listPickerReceipts,
  listPickerReportMatters,
  resolvePickerCourt,
  resolvePickerDeadlineDocument,
  resolvePickerFinanceMatter,
  resolvePickerParty,
  resolvePickerProductivityMatter,
  resolvePickerReceipt,
  resolvePickerReportMatter,
} from '@/modules/pickers/picker-service';
import { GET as mattersGET } from '@/app/api/pickers/matters/route';
import { GET as partiesGET } from '@/app/api/pickers/parties/route';
import { GET as courtsGET } from '@/app/api/pickers/courts/route';
import { GET as receiptsGET } from '@/app/api/pickers/receipts/route';
import { GET as documentsGET } from '@/app/api/pickers/documents/route';
import {
  createSyntheticActor,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { createDedicatedTestDatabase } from '../helpers/test-db';

async function clearGlobalSingletons(): Promise<void> {
  const g = globalThis as Record<string, unknown> & {
    __lawoffice_prisma?: { $disconnect?: () => Promise<void> };
  };
  await g.__lawoffice_prisma?.$disconnect?.().catch(() => {});
  await closeDbPool().catch(() => {});
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaMigrateDeploy(dbUrl: string): void {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`Prisma migrate deploy failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

function signSessionTokenCookie(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

const FORBIDDEN_PII_KEYS = [
  'nationalId',
  'nationalIdCiphertext',
  'email',
  'address',
  'primaryPhone',
  'additionalPhones',
  'objectKey',
  'ciphertext',
  'sha256',
];

function assertNoForbiddenKeys(value: unknown, label: string): void {
  const text = JSON.stringify(value);
  for (const key of FORBIDDEN_PII_KEYS) {
    expect(text, `${label} must not expose "${key}"`).not.toContain(`"${key}":`);
  }
}

function assertPrivateNoStoreHeaders(res: Response, label: string): void {
  const cc = res.headers.get('Cache-Control') ?? '';
  expect(cc, `${label} Cache-Control private`).toContain('private');
  expect(cc, `${label} Cache-Control no-store`).toContain('no-store');
  expect(res.headers.get('Vary'), `${label} Vary`).toBe('Cookie');
  expect(res.headers.get('X-Content-Type-Options'), `${label} nosniff`).toBe('nosniff');
}

export function registerT20CRecordPickersSuite(): void {
  describe('T20-C Integration Suite: Searchable Record Pickers (Dedicated PG + Route Handlers)', () => {
    let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
    let owner: ReturnType<typeof createSyntheticActor>;
    let maintainer: ReturnType<typeof createSyntheticActor>;
    let trustedOrigin = '';
    let ownerCookie = '';
    let maintainerCookie = '';
    let prevTestDbUrl: string | undefined;
    let sqlPool: Pool | undefined;
    let rawLoggedPrisma: PrismaClient | undefined;
    let loggedScopedPrisma: PrismaClient | undefined;
    let sqlQueryCount = 0;

    const prevEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      NODE_ENV: process.env.NODE_ENV,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    };

    const activeMatterIdsInOrder: string[] = [];
    let oldestMatterId = '';
    let newestMatterId = '';
    let archivedMatterId = '';
    let trashedMatterId = '';
    let archivedClientOnlyMatterId = '';
    let opponentOnlyMatterId = '';
    let docketProceedingMatterId = '';
    const dupMatterIds: string[] = [];

    const clientPartyIdsInOrder: string[] = [];
    let client150Id = '';
    let client150MpId = '';
    let client250Id = '';
    let mixedRolePartyId = '';
    let opponentOnlyPartyId = '';
    let archivedClientPartyId = '';
    let trashedPartyId = '';
    let dupPartyIds: string[] = [];

    const activeCourtIdsInOrder: string[] = [];
    let inactiveCourtId = '';
    let court105Id = '';

    const readyDocIdsInOrder: string[] = [];
    let doc110Id = '';
    let archivedDocId = '';

    const receiptIds: string[] = [];
    let oldestReceiptId = '';
    let fillerMatterId = '';
    let fillerClientMpId = '';
    let oldestMatterChargeId = '';

    function makeReq(
      urlPath: string,
      opts?: { cookie?: string; secFetchSite?: string; host?: string; origin?: string }
    ): NextRequest {
      const headers: Record<string, string> = {
        host: opts?.host ?? new URL(trustedOrigin).host,
      };
      if (opts?.cookie) headers.cookie = opts.cookie;
      if (opts?.secFetchSite) headers['sec-fetch-site'] = opts.secFetchSite;
      if (opts?.origin) headers.origin = opts.origin;
      return new NextRequest(`${trustedOrigin}${urlPath}`, { method: 'GET', headers });
    }

    beforeAll(async () => {
      setupTestEncryptionKeys();
      dedicated = await createDedicatedTestDatabase(
        `t20c_pickers_${crypto.randomUUID().slice(0, 8)}_test`
      );
      await clearGlobalSingletons();

      prevTestDbUrl = process.env.TEST_DATABASE_URL;
      process.env.TEST_DATABASE_URL = dedicated.url;
      Reflect.set(process.env, 'NODE_ENV', 'test');
      process.env.BETTER_AUTH_SECRET = 't20c-test-secret-0123456789abcdef0123456789abcdef';
      process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
      trustedOrigin = 'http://127.0.0.1:3000';
      try {
        getEnv(true);
      } catch {}

      runPrismaMigrateDeploy(dedicated.url);

      const env = getEnv();
      const prisma = getPrismaClient();
      await getAuth();

      sqlPool = new Pool({ connectionString: dedicated.url, max: 2 });
      rawLoggedPrisma = new PrismaClient({
        adapter: createPrismaPgAdapter(sqlPool),
        log: [{ emit: 'event', level: 'query' }],
      });
      (rawLoggedPrisma as unknown as { $on: (event: 'query', cb: () => void) => void }).$on('query', () => {
        sqlQueryCount += 1;
      });
      loggedScopedPrisma = visibleClient(rawLoggedPrisma);

      const ownerId = crypto.randomUUID();
      const maintId = crypto.randomUUID();
      await prisma.user.createMany({
        data: [
          {
            id: ownerId,
            name: 'محامي T20-C',
            email: 't20c-owner@lawoffice.local',
            emailVerified: true,
            role: 'OWNER',
            twoFactorEnabled: true,
          },
          {
            id: maintId,
            name: 'صيانة T20-C',
            email: 't20c-maint@lawoffice.local',
            emailVerified: true,
            role: 'MAINTAINER',
            twoFactorEnabled: false,
          },
        ],
      });

      const ownerToken = `t20c-owner-sess-${crypto.randomUUID()}`;
      const maintToken = `t20c-maint-sess-${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + 86_400_000);
      await prisma.twoFactor.create({
        data: {
          id: crypto.randomUUID(),
          userId: ownerId,
          secret: 'synthetic-t20c-totp-secret',
          backupCodes: '[]',
          verified: true,
        },
      });
      await prisma.session.createMany({
        data: [
          { id: crypto.randomUUID(), token: ownerToken, userId: ownerId, expiresAt, credentialVersion: 1 },
          { id: crypto.randomUUID(), token: maintToken, userId: maintId, expiresAt, credentialVersion: 1 },
        ],
      });
      ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
      maintainerCookie = signSessionTokenCookie(maintToken, env.BETTER_AUTH_SECRET);

      owner = createSyntheticActor({
        id: ownerId,
        email: 't20c-owner@lawoffice.local',
        name: 'محامي T20-C',
        role: 'OWNER',
      });
      maintainer = createSyntheticActor({
        id: maintId,
        email: 't20c-maint@lawoffice.local',
        name: 'صيانة T20-C',
        role: 'MAINTAINER',
      });

      // 1. Seed 110 active courts + 1 inactive court
      const courtRows: Array<{
        id: string;
        name: string;
        nameNormalized: string;
        code: string;
        isActive: boolean;
        createdById: string;
        updatedById: string;
      }> = Array.from({ length: 110 }, (_, idx) => {
        const id = crypto.randomUUID();
        activeCourtIdsInOrder.push(id);
        const rank = String(idx + 1).padStart(3, '0');
        const name = `CT-${rank} محكمة اختبار رقم ${rank}`;
        return {
          id,
          name,
          nameNormalized: normalizeArabicText(name),
          code: `C${rank}`,
          isActive: true,
          createdById: ownerId,
          updatedById: ownerId,
        };
      });
      court105Id = activeCourtIdsInOrder[104]!;
      inactiveCourtId = crypto.randomUUID();
      courtRows.push({
        id: inactiveCourtId,
        name: 'ZZ-INACTIVE محكمة موقوفة',
        nameNormalized: normalizeArabicText('ZZ-INACTIVE محكمة موقوفة'),
        code: 'CINACT',
        isActive: false,
        createdById: ownerId,
        updatedById: ownerId,
      });
      await prisma.court.createMany({ data: courtRows });

      // 2. Seed 260 deterministic client parties (CL-001..CL-260) + edge parties
      const baseTime = Date.parse('2026-06-01T12:00:00.000Z');
      const partyRows: Array<{
        id: string;
        kind: 'PERSON' | 'ORGANIZATION';
        name: string;
        nameNormalized: string;
        email?: string | null;
        primaryPhone?: string | null;
        address?: string | null;
        archivedAt?: Date | null;
        trashedAt?: Date | null;
        trashedById?: string | null;
        trashReason?: string | null;
        updatedAt: Date;
        createdById: string;
        updatedById: string;
      }> = [];

      for (let i = 0; i < 260; i++) {
        const id = crypto.randomUUID();
        clientPartyIdsInOrder.push(id);
        const rank = String(i + 1).padStart(3, '0');
        const name =
          i === 149
            ? `CL-${rank} أحمد إبراهيم الموكل المئة والخمسون`
            : i === 249
              ? `CL-${rank} سارة مصطفى الموكل المئتان والخمسون`
              : `CL-${rank} موكل اختبار رقم ${rank}`;
        partyRows.push({
          id,
          kind: 'PERSON',
          name,
          nameNormalized: normalizeArabicText(name),
          email: `synthetic-${rank}@office.test`,
          primaryPhone: `0100000${rank.padStart(4, '0')}`,
          address: `عنوان سري ${rank}`,
          updatedAt: new Date(baseTime - i * 60_000),
          createdById: ownerId,
          updatedById: ownerId,
        });
      }
      client150Id = clientPartyIdsInOrder[149]!;
      client250Id = clientPartyIdsInOrder[249]!;

      mixedRolePartyId = crypto.randomUUID();
      opponentOnlyPartyId = crypto.randomUUID();
      archivedClientPartyId = crypto.randomUUID();
      trashedPartyId = crypto.randomUUID();
      dupPartyIds = [crypto.randomUUID(), crypto.randomUUID()];

      const extraParties = [
        { id: mixedRolePartyId, name: 'ZZ-MIXED طرف مختلط الأدوار', archivedAt: null, trashedAt: null, trashedById: null, trashReason: null },
        { id: opponentOnlyPartyId, name: 'ZZ-OPPONENT خصم فقط', archivedAt: null, trashedAt: null, trashedById: null, trashReason: null },
        { id: archivedClientPartyId, name: 'ZZ-ARCHIVED موكل مؤرشف', archivedAt: new Date('2026-05-01T00:00:00.000Z'), trashedAt: null, trashedById: null, trashReason: null },
        { id: trashedPartyId, name: 'ZZ-TRASHED طرف محذوف', archivedAt: null, trashedAt: new Date('2026-05-02T00:00:00.000Z'), trashedById: ownerId, trashReason: 'حذف اختباري' },
        { id: dupPartyIds[0]!, name: 'ZZ-DUP اسم طرف متكرر', archivedAt: null, trashedAt: null, trashedById: null, trashReason: null },
        { id: dupPartyIds[1]!, name: 'ZZ-DUP اسم طرف متكرر', archivedAt: null, trashedAt: null, trashedById: null, trashReason: null },
      ];
      for (let i = 0; i < extraParties.length; i++) {
        const ep = extraParties[i]!;
        partyRows.push({
          id: ep.id,
          kind: 'PERSON',
          name: ep.name,
          nameNormalized: normalizeArabicText(ep.name),
          email: `extra-${i}@office.test`,
          archivedAt: ep.archivedAt,
          trashedAt: ep.trashedAt,
          trashedById: ep.trashedById,
          trashReason: ep.trashReason,
          updatedAt: new Date(baseTime - (270 + i) * 60_000),
          createdById: ownerId,
          updatedById: ownerId,
        });
      }
      await prisma.party.createMany({ data: partyRows });

      // 3. Seed 260 active matters with deterministic timestamps AND tied pairs at 99/100/101 & 199/200/201
      const matterRows: Array<{
        id: string;
        fileCode: string;
        title: string;
        titleNormalized: string;
        kind: 'LITIGATION';
        status: 'ACTIVE' | 'ARCHIVED';
        archivedAt?: Date | null;
        trashedAt?: Date | null;
        trashedById?: string | null;
        trashReason?: string | null;
        updatedAt: Date;
        createdById: string;
        updatedById: string;
      }> = [];

      const matterTs = (idx: number): Date => {
        if (idx === 98 || idx === 99 || idx === 100) return new Date(baseTime - 99 * 60_000);
        if (idx === 198 || idx === 199 || idx === 200) return new Date(baseTime - 199 * 60_000);
        return new Date(baseTime - idx * 60_000);
      };

      const dupTitle = 'دعوى إيجار متكررة';
      for (let i = 0; i < 260; i++) {
        const id = crypto.randomUUID();
        activeMatterIdsInOrder.push(id);
        const rank = String(i + 1).padStart(3, '0');
        let title = `قضية اختبار رقم ${rank}`;
        if (i === 259) {
          title = 'أَحْمَد إِبْرَاهِيم الإِيجَار — أقدم قضية نشطة ٢٦٠';
        } else if (i === 10 || i === 11) {
          title = dupTitle;
          dupMatterIds.push(id);
        }
        matterRows.push({
          id,
          fileCode: `M-2026-${rank}`,
          title,
          titleNormalized: normalizeArabicText(title),
          kind: 'LITIGATION',
          status: 'ACTIVE',
          archivedAt: null,
          trashedAt: null,
          updatedAt: matterTs(i),
          createdById: ownerId,
          updatedById: ownerId,
        });
      }
      newestMatterId = activeMatterIdsInOrder[0]!;
      oldestMatterId = activeMatterIdsInOrder[259]!;
      docketProceedingMatterId = activeMatterIdsInOrder[240]!;
      archivedMatterId = crypto.randomUUID();
      trashedMatterId = crypto.randomUUID();
      archivedClientOnlyMatterId = crypto.randomUUID();
      opponentOnlyMatterId = crypto.randomUUID();
      fillerMatterId = crypto.randomUUID();

      const specialMatters = [
        { id: archivedMatterId, fileCode: 'M-2026-ARC', title: 'قضية مؤرشفة اختبارية', status: 'ARCHIVED' as const, archivedAt: new Date('2026-04-01T00:00:00.000Z'), trashedAt: null, trashedById: null, trashReason: null, updatedAt: new Date(baseTime - 300 * 60_000) },
        { id: trashedMatterId, fileCode: 'M-2026-TRS', title: 'قضية محذوفة اختبارية', status: 'ACTIVE' as const, archivedAt: null, trashedAt: new Date('2026-04-02T00:00:00.000Z'), trashedById: ownerId, trashReason: 'حذف اختباري', updatedAt: new Date(baseTime - 301 * 60_000) },
        { id: archivedClientOnlyMatterId, fileCode: 'M-2026-ACL', title: 'قضية نشطة بموكل مؤرشف فقط', status: 'ACTIVE' as const, archivedAt: null, trashedAt: null, trashedById: null, trashReason: null, updatedAt: new Date(baseTime - 302 * 60_000) },
        { id: opponentOnlyMatterId, fileCode: 'M-2026-OPP', title: 'قضية نشطة بخصم فقط', status: 'ACTIVE' as const, archivedAt: null, trashedAt: null, trashedById: null, trashReason: null, updatedAt: new Date(baseTime - 303 * 60_000) },
        { id: fillerMatterId, fileCode: 'M-2026-FIL', title: 'ملف تعبئة إيصالات', status: 'ACTIVE' as const, archivedAt: null, trashedAt: null, trashedById: null, trashReason: null, updatedAt: new Date(baseTime - 304 * 60_000) },
      ];
      for (const sm of specialMatters) {
        matterRows.push({
          ...sm,
          titleNormalized: normalizeArabicText(sm.title),
          kind: 'LITIGATION',
          createdById: ownerId,
          updatedById: ownerId,
        });
      }
      await prisma.matter.createMany({ data: matterRows });

      const visibleMatterRows = matterRows.filter((m) => !m.trashedAt);
      await prisma.$executeRawUnsafe(
        `UPDATE public."matter" AS m
         SET "updatedAt" = v.ts::timestamptz
         FROM unnest($1::text[], $2::text[]) AS v(id, ts)
         WHERE m."id" = v.id
           AND m."trashed_at" IS NULL`,
        visibleMatterRows.map((m) => m.id),
        visibleMatterRows.map((m) => m.updatedAt.toISOString())
      );

      // 4. MatterParty links
      const mpRows: Array<{
        id: string;
        matterId: string;
        partyId: string;
        role: 'CLIENT' | 'OPPONENT';
        isPrimaryContact: boolean;
        billingEnabled: boolean;
        createdById: string;
        updatedById: string;
      }> = [];
      for (let i = 0; i < 260; i++) {
        if (i === 149) {
          mpRows.push({ id: crypto.randomUUID(), matterId: activeMatterIdsInOrder[i]!, partyId: client250Id, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: ownerId, updatedById: ownerId });
          continue;
        }
        if (i === 259) {
          client150MpId = crypto.randomUUID();
          mpRows.push({ id: client150MpId, matterId: oldestMatterId, partyId: client150Id, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: ownerId, updatedById: ownerId });
          continue;
        }
        mpRows.push({ id: crypto.randomUUID(), matterId: activeMatterIdsInOrder[i]!, partyId: clientPartyIdsInOrder[i]!, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: ownerId, updatedById: ownerId });
      }
      fillerClientMpId = crypto.randomUUID();
      mpRows.push(
        { id: fillerClientMpId, matterId: fillerMatterId, partyId: clientPartyIdsInOrder[0]!, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: ownerId, updatedById: ownerId },
        { id: crypto.randomUUID(), matterId: archivedClientOnlyMatterId, partyId: archivedClientPartyId, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: ownerId, updatedById: ownerId },
        { id: crypto.randomUUID(), matterId: opponentOnlyMatterId, partyId: opponentOnlyPartyId, role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false, createdById: ownerId, updatedById: ownerId },
        { id: crypto.randomUUID(), matterId: activeMatterIdsInOrder[0]!, partyId: mixedRolePartyId, role: 'CLIENT', isPrimaryContact: false, billingEnabled: true, createdById: ownerId, updatedById: ownerId },
        { id: crypto.randomUUID(), matterId: activeMatterIdsInOrder[1]!, partyId: mixedRolePartyId, role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false, createdById: ownerId, updatedById: ownerId }
      );
      await prisma.matterParty.createMany({ data: mpRows });

      // 5. Proceeding with docket 456/2026
      await prisma.proceeding.create({
        data: {
          matterId: docketProceedingMatterId,
          courtId: activeCourtIdsInOrder[0]!,
          instance: 'FIRST_INSTANCE',
          numberText: '456',
          numberNormalized: normalizeArabicText('456'),
          yearLabel: '2026',
          yearNormalized: normalizeArabicText('2026'),
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });

      // 6. Seed 110 ready docs + 1 archived doc on oldestMatterId
      const docRows: Array<{
        id: string;
        matterId: string;
        title: string;
        titleNormalized: string;
        documentType: 'PLEADING';
        archivedAt: Date | null;
        createdAt: Date;
        createdById: string;
        updatedById: string;
      }> = [];
      const versionRows: Array<{
        id: string;
        documentId: string;
        versionNumber: number;
        objectKey: string;
        originalFilename: string;
        declaredMime: string;
        detectedMime: string;
        sizeBytes: number;
        sha256: string;
        uploadStatus: 'READY';
        scanStatus: 'NOT_SCANNED_POLICY';
        inlinePreviewSafe: boolean;
        createdById: string;
      }> = [];
      for (let i = 0; i < 110; i++) {
        const docId = crypto.randomUUID();
        readyDocIdsInOrder.push(docId);
        const rank = String(i + 1).padStart(3, '0');
        const title = `مستند ميعاد جاهز ${rank}`;
        docRows.push({
          id: docId, matterId: oldestMatterId, title, titleNormalized: normalizeArabicText(title),
          documentType: 'PLEADING', archivedAt: null, createdAt: new Date(baseTime - i * 1_000),
          createdById: ownerId, updatedById: ownerId,
        });
        versionRows.push({
          id: crypto.randomUUID(), documentId: docId, versionNumber: 1,
          objectKey: `synthetic/t20c/${docId}.pdf`, originalFilename: `doc-${rank}.pdf`,
          declaredMime: 'application/pdf', detectedMime: 'application/pdf', sizeBytes: 1024,
          sha256: 'a'.repeat(64), uploadStatus: 'READY', scanStatus: 'NOT_SCANNED_POLICY',
          inlinePreviewSafe: true, createdById: ownerId,
        });
      }
      doc110Id = readyDocIdsInOrder[109]!;
      archivedDocId = crypto.randomUUID();
      docRows.push({
        id: archivedDocId, matterId: oldestMatterId, title: 'مستند مؤرشف تاريخي',
        titleNormalized: normalizeArabicText('مستند مؤرشف تاريخي'), documentType: 'PLEADING',
        archivedAt: new Date('2026-05-10T00:00:00.000Z'), createdAt: new Date(baseTime - 200_000),
        createdById: ownerId, updatedById: ownerId,
      });
      versionRows.push({
        id: crypto.randomUUID(), documentId: archivedDocId, versionNumber: 1,
        objectKey: `synthetic/t20c/${archivedDocId}.pdf`, originalFilename: 'doc-archived.pdf',
        declaredMime: 'application/pdf', detectedMime: 'application/pdf', sizeBytes: 1024,
        sha256: 'b'.repeat(64), uploadStatus: 'READY', scanStatus: 'NOT_SCANNED_POLICY',
        inlinePreviewSafe: true, createdById: ownerId,
      });
      await prisma.document.createMany({ data: docRows });
      await prisma.documentVersion.createMany({ data: versionRows });
      await prisma.$executeRawUnsafe(
        `UPDATE public."document" d
         SET "current_version_id" = v."id"
         FROM public."document_version" v
         WHERE v."document_id" = d."id"
           AND v."version_number" = 1
           AND d."id" = ANY($1::text[])`,
        docRows.map((d) => d.id)
      );

      // 7. Financial postings on oldestMatterId / client150Id => due 1000000, exp 120000, adv 130000
      const draft = await saveFeeAgreementDraft(owner, {
        matterId: oldestMatterId,
        clientMatterPartyId: client150MpId,
        description: 'اتفاق أتعاب أقدم قضية نشطة',
        totalAmountPiastres: '1500000',
        agreementDate: '2026-12-01',
        chargingMethod: 'FIXED',
        idempotencyKey: `t20c-fee-draft-${crypto.randomUUID()}`,
      });
      const approved = await approveFeeAgreement(owner, {
        feeAgreementId: draft.id,
        expectedVersion: draft.version,
        transactionDate: '2026-12-01',
        idempotencyKey: `t20c-fee-app-${crypto.randomUUID()}`,
      });
      oldestMatterChargeId = approved.charges[0]!.id;

      const feePay = await postTransaction(owner, {
        kind: 'FEE_PAYMENT',
        matterId: oldestMatterId,
        clientMatterPartyId: client150MpId,
        transactionDate: '2026-12-02',
        paymentMethod: 'CASH',
        totalAmountPiastres: '500000',
        description: 'تحصيل 5000 جنيه',
        allocations: [{ feeChargeId: oldestMatterChargeId, amountPiastres: '500000' }],
        idempotencyKey: `t20c-fee-pay-${crypto.randomUUID()}`,
      });
      if ('receipt' in feePay && feePay.receipt) {
        receiptIds.push(feePay.receipt.id);
      }

      await recordMatterExpense(owner, {
        kind: 'REIMBURSABLE_EXPENSE',
        matterId: oldestMatterId,
        clientMatterPartyId: client150MpId,
        expenseDate: '2026-12-03',
        paymentMethod: 'CASH',
        category: 'COURT_FEES',
        description: 'رسوم دعوى مسددة من المحامي',
        totalAmountPiastres: '120000',
        fundingMode: 'LAWYER',
        idempotencyKey: `t20c-exp-${crypto.randomUUID()}`,
      });

      const advRec = await receiveClientAdvance(owner, {
        kind: 'ADVANCE_RECEIPT',
        matterId: oldestMatterId,
        clientMatterPartyId: client150MpId,
        transactionDate: '2026-12-04',
        paymentMethod: 'BANK_TRANSFER',
        totalAmountPiastres: '200000',
        idempotencyKey: `t20c-adv-rec-${crypto.randomUUID()}`,
      });
      receiptIds.push(advRec.receipt.id);

      await recordMatterExpense(owner, {
        kind: 'ADVANCE_SPEND',
        matterId: oldestMatterId,
        clientMatterPartyId: client150MpId,
        expenseDate: '2026-12-04',
        paymentMethod: 'CASH',
        category: 'EXPERT_FEES',
        description: 'مصروف من الدفعة المقدمة',
        totalAmountPiastres: '70000',
        idempotencyKey: `t20c-adv-spend-${crypto.randomUUID()}`,
      });

      oldestReceiptId = receiptIds[0]!;
      for (let i = 0; i < 58; i++) {
        const extraAdv = await receiveClientAdvance(owner, {
          kind: 'ADVANCE_RECEIPT',
          matterId: fillerMatterId,
          clientMatterPartyId: fillerClientMpId,
          transactionDate: '2026-12-05',
          paymentMethod: 'CASH',
          totalAmountPiastres: '1000',
          description: `إيصال تعبئة ${String(i + 1).padStart(2, '0')}`,
          idempotencyKey: `t20c-fill-rec-${i}-${crypto.randomUUID()}`,
        });
        receiptIds.push(extraAdv.receipt.id);
      }
    }, 120_000);
    afterAll(async () => {
      await rawLoggedPrisma?.$disconnect?.().catch(() => {});
      await sqlPool?.end?.().catch(() => {});
      await clearGlobalSingletons();
      if (prevTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = prevTestDbUrl;
      if (prevEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevEnv.DATABASE_URL;
      if (prevEnv.NODE_ENV === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
      else Reflect.set(process.env, 'NODE_ENV', prevEnv.NODE_ENV);
      if (prevEnv.BETTER_AUTH_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = prevEnv.BETTER_AUTH_SECRET;
      if (prevEnv.BETTER_AUTH_URL === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = prevEnv.BETTER_AUTH_URL;
      try {
        getEnv(true);
      } catch {}
      await dedicated?.drop().catch(() => {});
    }, 60_000);

    it('reaches oldest active matter #260, 150th/250th parties, 105th court, 60th receipt, and 110th/archived docs (LOGIC-001, FIN-001, LOGIC-002)', async () => {
      // Legacy default call with NO options preserves 200 active matter capacity (e.g., /documents)
      const legacy200 = await listSelectableMatters(owner);
      expect(legacy200).toHaveLength(200);

      const selectable = await listSelectableMatters(owner, { matterId: oldestMatterId, limit: 25 });
      expect(selectable[0]?.id).toBe(oldestMatterId);
      expect(selectable.filter((m) => m.id === oldestMatterId)).toHaveLength(1);

      const prodQueries: string[] = [];
      sqlQueryCount = 0;
      const prodResolved = await resolvePickerProductivityMatter(owner, oldestMatterId, {
        prisma: loggedScopedPrisma,
        onQuery: (label) => prodQueries.push(label),
      });
      expect(prodResolved.item?.id).toBe(oldestMatterId);
      expect(prodQueries).toHaveLength(1);
      expect(sqlQueryCount).toBeGreaterThan(0);
      expect(sqlQueryCount).toBeLessThanOrEqual(5); // 1 root matter + up to 4 batched relation queries (O(1), no N+1)
      assertNoForbiddenKeys(prodResolved, 'resolvePickerProductivityMatter');

      expect((await resolvePickerProductivityMatter(owner, archivedMatterId)).item).toBeNull();
      expect((await resolvePickerProductivityMatter(owner, trashedMatterId)).item).toBeNull();
      expect((await resolvePickerProductivityMatter(owner, crypto.randomUUID())).item).toBeNull();

      expect((await resolvePickerFinanceMatter(owner, oldestMatterId, 'finance_write')).item?.matterId).toBe(oldestMatterId);
      expect((await resolvePickerFinanceMatter(owner, oldestMatterId, 'finance_filter')).item?.matterId).toBe(oldestMatterId);
      expect((await resolvePickerFinanceMatter(owner, archivedClientOnlyMatterId, 'finance_write')).item).toBeNull();
      expect((await resolvePickerFinanceMatter(owner, opponentOnlyMatterId, 'finance_write')).item).toBeNull();
      expect((await resolvePickerFinanceMatter(owner, archivedMatterId, 'finance_filter', { includeArchived: false })).item).toBeNull();
      expect((await resolvePickerFinanceMatter(owner, archivedMatterId, 'finance_filter', { includeArchived: true })).item?.archived).toBe(true);
      expect((await resolvePickerFinanceMatter(owner, archivedMatterId, 'finance_filter')).item).toBeNull();

      expect((await resolvePickerParty(owner, client150Id, 'finance_payer')).item?.id).toBe(client150Id);
      expect((await resolvePickerParty(owner, client250Id, 'finance_payer')).item?.id).toBe(client250Id);
      expect((await resolvePickerParty(owner, client150Id, 'finance_statement')).item?.id).toBe(client150Id);
      expect((await resolvePickerParty(owner, client250Id, 'finance_statement')).item?.id).toBe(client250Id);
      expect((await resolvePickerParty(owner, opponentOnlyPartyId, 'finance_statement')).item).toBeNull();
      expect((await resolvePickerParty(owner, mixedRolePartyId, 'finance_statement')).item?.id).toBe(mixedRolePartyId);
      expect((await resolvePickerParty(owner, trashedPartyId, 'finance_statement')).item).toBeNull();
      expect((await resolvePickerParty(owner, archivedClientPartyId, 'finance_statement', { includeArchived: false })).item).toBeNull();
      expect((await resolvePickerParty(owner, archivedClientPartyId, 'finance_statement', { includeArchived: true })).item?.archived).toBe(true);
      expect((await resolvePickerParty(owner, archivedClientPartyId, 'reports_client', { includeArchived: false })).item).toBeNull();
      expect((await resolvePickerParty(owner, archivedClientPartyId, 'reports_client', { includeArchived: true })).item?.archived).toBe(true);

      expect((await resolvePickerParty(owner, client150Id, 'reports_client')).item?.id).toBe(client150Id);
      expect((await resolvePickerCourt(owner, court105Id)).item?.id).toBe(court105Id);
      expect((await resolvePickerCourt(owner, inactiveCourtId)).item).toBeNull();
      expect((await resolvePickerCourt(owner, inactiveCourtId, { includeInactive: true })).item?.isActive).toBe(false);

      expect((await resolvePickerReceipt(owner, oldestReceiptId)).item?.id).toBe(oldestReceiptId);
      expect((await resolvePickerReportMatter(owner, oldestMatterId, 'reports_active')).item?.id).toBe(oldestMatterId);
      expect((await resolvePickerReportMatter(owner, archivedMatterId, 'reports_active')).item).toBeNull();
      expect((await resolvePickerReportMatter(owner, archivedMatterId, 'reports_all', { includeArchived: false })).item).toBeNull();
      expect((await resolvePickerReportMatter(owner, archivedMatterId, 'reports_all', { includeArchived: true })).item?.archived).toBe(true);
      expect((await resolvePickerReportMatter(owner, archivedMatterId, 'reports_all')).item?.archived).toBe(true);

      const doc110 = await resolvePickerDeadlineDocument(owner, doc110Id, oldestMatterId);
      expect(doc110.item?.id).toBe(doc110Id);
      expect(doc110.item?.archived).toBe(false);

      // Cross-matter document resolve must return null
      expect((await resolvePickerDeadlineDocument(owner, doc110Id, newestMatterId)).item).toBeNull();

      const archDoc = await resolvePickerDeadlineDocument(owner, archivedDocId, oldestMatterId);
      expect(archDoc.item?.id).toBe(archivedDocId);
      expect(archDoc.item?.archived).toBe(true);
    }, 60_000);

    it('paginates all 260 matters, 110 courts, 110 docs, and 60 receipts with zero gaps, zero duplicates, tie-stability, and bounded query counts', async () => {
      const seenMatterIds: string[] = [];
      let page = 1;
      while (true) {
        const queries: string[] = [];
        sqlQueryCount = 0;
        const res = await listPickerProductivityMatters(
          owner,
          { page, limit: 50 },
          {
            prisma: loggedScopedPrisma,
            onQuery: (label) => queries.push(label),
          }
        );
        expect(queries.length).toBeLessThanOrEqual(2);
        expect(sqlQueryCount).toBeGreaterThan(0);
        expect(sqlQueryCount).toBeLessThanOrEqual(6); // 1 COUNT + 1 root matter + up to 4 batched IN(...) relation queries for 50 rows (O(1), proves zero N+1)
        expect(res.items.length).toBeLessThanOrEqual(50);
        seenMatterIds.push(...res.items.map((m) => m.id));
        if (!res.hasMore) break;
        page += 1;
        expect(page).toBeLessThanOrEqual(10);
      }
      expect(new Set(seenMatterIds).size).toBe(seenMatterIds.length);
      expect(seenMatterIds.length).toBe(263);
      expect(seenMatterIds[0]).toBe(newestMatterId);
      expect(seenMatterIds[259]).toBe(oldestMatterId);
      expect(new Set(seenMatterIds.slice(98, 101))).toEqual(new Set(activeMatterIdsInOrder.slice(98, 101)));
      expect(new Set(seenMatterIds.slice(198, 201))).toEqual(new Set(activeMatterIdsInOrder.slice(198, 201)));

      const oorQueries: string[] = [];
      sqlQueryCount = 0;
      const oorPage = await listPickerProductivityMatters(
        owner,
        { page: 7, limit: 50 },
        {
          prisma: loggedScopedPrisma,
          onQuery: (label) => oorQueries.push(label),
        }
      );
      expect(oorQueries).toHaveLength(1);
      expect(sqlQueryCount).toBe(1);
      expect(oorPage.items).toEqual([]);
      expect(oorPage.hasMore).toBe(false);
      expect(oorPage.page).toBe(7);

      const seenCourtIds: string[] = [];
      for (let p = 1; p <= 3; p++) {
        const res = await listPickerCourts(owner, { page: p, limit: 50 });
        expect(res.items.length).toBeLessThanOrEqual(50);
        seenCourtIds.push(...res.items.map((c) => c.id));
        if (!res.hasMore) break;
      }
      expect(new Set(seenCourtIds).size).toBe(110);
      expect(seenCourtIds[104]).toBe(court105Id);

      const seenDocIds: string[] = [];
      for (let p = 1; p <= 3; p++) {
        const res = await listPickerDeadlineDocuments(owner, {
          matterId: oldestMatterId,
          page: p,
          limit: 50,
        });
        seenDocIds.push(...res.items.map((d) => d.id));
        if (!res.hasMore) break;
      }
      expect(new Set(seenDocIds).size).toBe(110);
      expect(seenDocIds).toContain(doc110Id);
      expect(seenDocIds).not.toContain(archivedDocId);

      const seenReceiptIds: string[] = [];
      for (let p = 1; p <= 2; p++) {
        const res = await listPickerReceipts(owner, { page: p, limit: 50 });
        seenReceiptIds.push(...res.items.map((r) => r.id));
        if (!res.hasMore) break;
      }
      expect(new Set(seenReceiptIds).size).toBe(60);
      expect(seenReceiptIds).toContain(oldestReceiptId);

      const partyPage3 = await listPickerParties(owner, { context: 'reports_client', page: 3, limit: 50 });
      expect(partyPage3.items.map((p) => p.id)).toContain(client150Id);
      const partyPage5 = await listPickerParties(owner, { context: 'reports_client', page: 5, limit: 50 });
      expect(partyPage5.items.map((p) => p.id)).toContain(client250Id);

      const reportsAll = await listPickerReportMatters(owner, { context: 'reports_all', q: 'مؤرشفة اختبارية' });
      expect(reportsAll.items.map((m) => m.id)).toContain(archivedMatterId);
      const reportsActive = await listPickerReportMatters(owner, { context: 'reports_active', q: 'مؤرشفة اختبارية' });
      expect(reportsActive.items.map((m) => m.id)).not.toContain(archivedMatterId);
    }, 60_000);

    it('supports Arabic normalization (Alef/Taa Marbuta/Alif Maqsura/tashkeel/Eastern digits), duplicate names, and docket 456/2026 search', async () => {
      const byNorm = await listPickerProductivityMatters(owner, { q: 'احمد ابراهيم الايجار' });
      expect(byNorm.items.map((m) => m.id)).toContain(oldestMatterId);

      const byDocket = await listPickerProductivityMatters(owner, { q: '٤٥٦/٢٠٢٦' });
      expect(byDocket.items.map((m) => m.id)).toContain(docketProceedingMatterId);

      const dups = await listPickerProductivityMatters(owner, { q: 'دعوي ايجار متكرره' });
      expect(dups.items.map((m) => m.id).sort()).toEqual([...dupMatterIds].sort());
      expect(new Set(dups.items.map((m) => m.fileCode)).size).toBe(2);

      const dupParties = await listPickerParties(owner, { context: 'finance_payer', q: 'اسم طرف متكرر' });
      expect(dupParties.items.map((p) => p.id).sort()).toEqual([...dupPartyIds].sort());

      const byNormParty = await listPickerParties(owner, { context: 'reports_client', q: 'احمد ابراهيم الموكل المئه' });
      expect(byNormParty.items.map((p) => p.id)).toContain(client150Id);

      // Mixed-role party (CLIENT on M-2026-001, OPPONENT on M-2026-002) must NOT match opponent-only matter fileCode in client contexts
      const reportsByClientMatter = await listPickerParties(owner, { context: 'reports_client', q: 'M-2026-001' });
      expect(reportsByClientMatter.items.map((p) => p.id)).toContain(mixedRolePartyId);
      const reportsByOppMatter = await listPickerParties(owner, { context: 'reports_client', q: 'M-2026-002' });
      expect(reportsByOppMatter.items.map((p) => p.id)).not.toContain(mixedRolePartyId);
      const stmtByOppMatter = await listPickerParties(owner, { context: 'finance_statement', q: 'M-2026-002' });
      expect(stmtByOppMatter.items.map((p) => p.id)).not.toContain(mixedRolePartyId);

      // proceedingId filter on deadline documents returns only general + matching-proceeding docs
      const prisma = getPrismaClient();
      const procFilterMatter = await prisma.matter.create({
        data: { fileCode: 'M-2026-PRCDOC', title: 'ملف تصفية مستندات قيد', titleNormalized: normalizeArabicText('ملف تصفية مستندات قيد'), kind: 'LITIGATION', status: 'ACTIVE', createdById: owner.id, updatedById: owner.id },
      });
      const [procA, procB] = await Promise.all([
        prisma.proceeding.create({
          data: { matterId: procFilterMatter.id, courtId: activeCourtIdsInOrder[0]!, instance: 'FIRST_INSTANCE', numberText: '701', numberNormalized: '701', yearLabel: '2026', yearNormalized: '2026', status: 'ACTIVE', createdById: owner.id, updatedById: owner.id },
        }),
        prisma.proceeding.create({
          data: { matterId: procFilterMatter.id, courtId: activeCourtIdsInOrder[0]!, instance: 'APPEAL', numberText: '702', numberNormalized: '702', yearLabel: '2026', yearNormalized: '2026', status: 'ACTIVE', createdById: owner.id, updatedById: owner.id },
        }),
      ]);
      const mkReadyDoc = async (title: string, proceedingId: string | null) => {
        const docId = crypto.randomUUID();
        await prisma.document.create({
          data: { id: docId, matterId: procFilterMatter.id, proceedingId, title, titleNormalized: normalizeArabicText(title), documentType: 'PLEADING', createdById: owner.id, updatedById: owner.id },
        });
        const ver = await prisma.documentVersion.create({
          data: { documentId: docId, versionNumber: 1, objectKey: `synthetic/t20c-proc/${docId}.pdf`, originalFilename: `${docId}.pdf`, declaredMime: 'application/pdf', detectedMime: 'application/pdf', sizeBytes: 256, sha256: 'd'.repeat(64), uploadStatus: 'READY', scanStatus: 'NOT_SCANNED_POLICY', inlinePreviewSafe: true, createdById: owner.id },
        });
        await prisma.document.update({ where: { id: docId }, data: { currentVersionId: ver.id } });
        return docId;
      };
      const [generalDocId, procADocId, procBDocId] = await Promise.all([
        mkReadyDoc('مستند عام', null),
        mkReadyDoc('مستند قيد أ', procA.id),
        mkReadyDoc('مستند قيد ب', procB.id),
      ]);
      const filteredDocs = await listPickerDeadlineDocuments(owner, {
        matterId: procFilterMatter.id,
        proceedingId: procA.id,
        limit: 50,
      });
      const filteredIds = filteredDocs.items.map((d) => d.id);
      expect(filteredIds).toContain(generalDocId);
      expect(filteredIds).toContain(procADocId);
      expect(filteredIds).not.toContain(procBDocId);
    }, 30_000);

    it('enforces auth, MAINTAINER non-leakage, cross-site rejection, no-store headers, strict params, and minimal projections on services & route handlers', async () => {
      const missingId = crypto.randomUUID();
      await expect(listPickerProductivityMatters(maintainer)).rejects.toBeInstanceOf(AuthorizationError);
      await expect(listPickerFinanceMatters(maintainer, { context: 'finance_write' })).rejects.toBeInstanceOf(AuthorizationError);
      await expect(listPickerParties(maintainer, { context: 'reports_client' })).rejects.toBeInstanceOf(AuthorizationError);
      await expect(listPickerCourts(maintainer)).rejects.toBeInstanceOf(AuthorizationError);
      await expect(listPickerReceipts(maintainer)).rejects.toBeInstanceOf(AuthorizationError);
      await expect(listPickerDeadlineDocuments(maintainer, { matterId: oldestMatterId })).rejects.toBeInstanceOf(AuthorizationError);

      const routeEndpoints = [
        {
          name: 'matters',
          handler: mattersGET,
          validUrl: '/api/pickers/matters?context=productivity&limit=50',
          existingIdUrl: `/api/pickers/matters?context=productivity&id=${oldestMatterId}`,
          archivedIdUrl: `/api/pickers/matters?context=productivity&id=${archivedMatterId}`,
          missingIdUrl: `/api/pickers/matters?context=productivity&id=${missingId}`,
          dupParamUrl: '/api/pickers/matters?context=productivity&q=a&q=b',
          idPlusQ: `/api/pickers/matters?context=productivity&id=${oldestMatterId}&q=abc`,
        },
        {
          name: 'parties',
          handler: partiesGET,
          validUrl: '/api/pickers/parties?context=reports_client&limit=50',
          existingIdUrl: `/api/pickers/parties?context=reports_client&id=${client150Id}`,
          archivedIdUrl: `/api/pickers/parties?context=reports_client&id=${archivedClientPartyId}`,
          missingIdUrl: `/api/pickers/parties?context=reports_client&id=${missingId}`,
          dupParamUrl: '/api/pickers/parties?context=reports_client&page=1&page=2',
          idPlusQ: `/api/pickers/parties?context=reports_client&id=${client150Id}&q=abc`,
        },
        {
          name: 'courts',
          handler: courtsGET,
          validUrl: '/api/pickers/courts?limit=50',
          existingIdUrl: `/api/pickers/courts?id=${court105Id}`,
          archivedIdUrl: `/api/pickers/courts?id=${inactiveCourtId}`,
          missingIdUrl: `/api/pickers/courts?id=${missingId}`,
          dupParamUrl: '/api/pickers/courts?includeInactive=true&includeInactive=false',
          idPlusQ: `/api/pickers/courts?id=${court105Id}&q=abc`,
        },
        {
          name: 'receipts',
          handler: receiptsGET,
          validUrl: '/api/pickers/receipts?limit=50',
          existingIdUrl: `/api/pickers/receipts?id=${oldestReceiptId}`,
          missingIdUrl: `/api/pickers/receipts?id=${missingId}`,
          dupParamUrl: '/api/pickers/receipts?limit=5&limit=10',
          idPlusQ: `/api/pickers/receipts?id=${oldestReceiptId}&q=abc`,
        },
        {
          name: 'documents',
          handler: documentsGET,
          validUrl: `/api/pickers/documents?matterId=${oldestMatterId}&limit=50`,
          existingIdUrl: `/api/pickers/documents?matterId=${oldestMatterId}&id=${doc110Id}`,
          archivedIdUrl: `/api/pickers/documents?matterId=${oldestMatterId}&id=${archivedDocId}`,
          missingIdUrl: `/api/pickers/documents?matterId=${oldestMatterId}&id=${missingId}`,
          dupParamUrl: `/api/pickers/documents?matterId=${oldestMatterId}&page=1&page=2`,
          idPlusQ: `/api/pickers/documents?matterId=${oldestMatterId}&id=${doc110Id}&q=abc`,
        },
      ];

      for (const ep of routeEndpoints) {
        const unauthRes = await ep.handler(makeReq(ep.validUrl));
        expect(unauthRes.status, `${ep.name} unauth`).toBe(401);
        assertPrivateNoStoreHeaders(unauthRes, `${ep.name} unauth`);

        const xsiteRes = await ep.handler(makeReq(ep.validUrl, { cookie: ownerCookie, secFetchSite: 'cross-site' }));
        expect(xsiteRes.status, `${ep.name} cross-site`).toBe(403);
        assertPrivateNoStoreHeaders(xsiteRes, `${ep.name} cross-site`);

        const untrustedHostRes = await ep.handler(makeReq(ep.validUrl, { cookie: ownerCookie, host: 'evil.example' }));
        expect(untrustedHostRes.status, `${ep.name} untrusted host`).toBe(403);
        assertPrivateNoStoreHeaders(untrustedHostRes, `${ep.name} untrusted host`);

        const untrustedOriginRes = await ep.handler(makeReq(ep.validUrl, { cookie: ownerCookie, origin: 'https://evil.example' }));
        expect(untrustedOriginRes.status, `${ep.name} untrusted origin`).toBe(403);
        assertPrivateNoStoreHeaders(untrustedOriginRes, `${ep.name} untrusted origin`);

        const mExist = await ep.handler(makeReq(ep.existingIdUrl, { cookie: maintainerCookie }));
        const mMiss = await ep.handler(makeReq(ep.missingIdUrl, { cookie: maintainerCookie }));
        expect(mExist.status, `${ep.name} maint exist`).toBe(403);
        expect(mMiss.status, `${ep.name} maint miss`).toBe(403);
        const mExistBody = await mExist.text();
        expect(await mMiss.text()).toBe(mExistBody);
        if (ep.archivedIdUrl) {
          const mArch = await ep.handler(makeReq(ep.archivedIdUrl, { cookie: maintainerCookie }));
          expect(mArch.status, `${ep.name} maint arch`).toBe(403);
          expect(await mArch.text()).toBe(mExistBody);
        }

        expect((await ep.handler(makeReq(ep.dupParamUrl, { cookie: ownerCookie }))).status, `${ep.name} dup`).toBe(400);
        expect((await ep.handler(makeReq(ep.idPlusQ, { cookie: ownerCookie }))).status, `${ep.name} id+q`).toBe(400);

        const okRes = await ep.handler(makeReq(ep.validUrl, { cookie: ownerCookie }));
        expect(okRes.status, `${ep.name} ok`).toBe(200);
        assertPrivateNoStoreHeaders(okRes, `${ep.name} ok`);
        const okText = await okRes.text();
        expect(Buffer.byteLength(okText, 'utf8'), `${ep.name} limit=50 payload <= 65536 bytes`).toBeLessThanOrEqual(65_536);
        const okJson = JSON.parse(okText);
        expect(okJson.success).toBe(true);
        assertNoForbiddenKeys(okJson, `${ep.name} route ok`);
      }
    }, 30_000);

    it('performs zero ledger writes during picker searches, resolves, and previewReport for 150th client', async () => {
      const prisma = getPrismaClient();
      const snapshot = async () => {
        const [txs, lines, allocs, recs] = await Promise.all([
          prisma.moneyTransaction.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
          prisma.moneyLine.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
          prisma.moneyAllocation.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
          prisma.receipt.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
        ]);
        const stmt = await getClientStatement(owner, { partyId: client150Id });
        return {
          txIds: txs.map((r) => r.id),
          lineIds: lines.map((r) => r.id),
          allocIds: allocs.map((r) => r.id),
          recIds: recs.map((r) => r.id),
          feesDue: stmt.feesDuePiastres,
          expensesDue: stmt.expensesDuePiastres,
          advanceAvailable: stmt.advanceAvailablePiastres,
        };
      };

      const before = await snapshot();
      expect(before.feesDue).toBe('1000000');
      expect(before.expensesDue).toBe('120000');
      expect(before.advanceAvailable).toBe('130000');

      await listPickerFinanceMatters(owner, { context: 'finance_write', q: 'إيجار', page: 1, limit: 25 });
      await resolvePickerFinanceMatter(owner, oldestMatterId, 'finance_write');
      await listPickerParties(owner, { context: 'reports_client', q: 'CL-150' });
      await resolvePickerParty(owner, client150Id, 'reports_client');
      await listPickerCourts(owner, { q: 'CT-105' });
      await listPickerReceipts(owner, { page: 1, limit: 50 });
      await previewReport(owner, {
        reportType: 'CLIENT_STATEMENT',
        partyId: client150Id,
        includeFinancialDetails: true,
        includeDocuments: false,
      });

      const after = await snapshot();
      expect(after).toEqual(before);
    }, 30_000);

    it('rejects write commands if a looked-up matter or client is mutated (role change, archive, or trash) before save', async () => {
      const prisma = getPrismaClient();
      const mutParty = await prisma.party.create({
        data: { kind: 'PERSON', name: 'موكل اختبار طفرة', nameNormalized: normalizeArabicText('موكل اختبار طفرة'), createdById: owner.id, updatedById: owner.id },
      });
      const mutMatter = await prisma.matter.create({
        data: { fileCode: 'M-2026-MUT', title: 'قضية اختبار طفرة', titleNormalized: normalizeArabicText('قضية اختبار طفرة'), kind: 'LITIGATION', status: 'ACTIVE', createdById: owner.id, updatedById: owner.id },
      });
      const mutMp = await prisma.matterParty.create({
        data: { matterId: mutMatter.id, partyId: mutParty.id, role: 'CLIENT', isPrimaryContact: true, billingEnabled: true, createdById: owner.id, updatedById: owner.id },
      });

      expect((await resolvePickerFinanceMatter(owner, mutMatter.id, 'finance_write')).item?.matterId).toBe(mutMatter.id);

      // 1. Mutate party role CLIENT -> OPPONENT before any financial record references mutMp
      await prisma.matterParty.update({ where: { id: mutMp.id }, data: { role: 'OPPONENT' } });
      await expect(saveFeeAgreementDraft(owner, {
        matterId: mutMatter.id, clientMatterPartyId: mutMp.id, description: 'يجب أن يُرفض',
        totalAmountPiastres: '100000', agreementDate: '2026-12-02', chargingMethod: 'FIXED',
        idempotencyKey: `t20c-mut-sd-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(FinanceValidationError);
      await expect(postTransaction(owner, {
        kind: 'ADVANCE_RECEIPT', matterId: mutMatter.id, clientMatterPartyId: mutMp.id,
        transactionDate: '2026-12-02', paymentMethod: 'CASH', totalAmountPiastres: '50000',
        idempotencyKey: `t20c-mut-tx-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(FinanceValidationError);
      await expect(postMixedReceipt(owner, {
        kind: 'MIXED_RECEIPT', payerPartyId: mutParty.id, transactionDate: '2026-12-02',
        paymentMethod: 'CASH', totalAmountPiastres: '50000', description: 'إيصال مختلط مرفوض',
        distributions: [{ matterId: mutMatter.id, clientMatterPartyId: mutMp.id, targetKind: 'CLIENT_ADVANCE', amountPiastres: '50000' }],
        idempotencyKey: `t20c-mut-mix-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(ScopeMismatchError);
      await expect(postOpeningBalance(owner, {
        kind: 'OPENING_BALANCE', matterId: mutMatter.id, clientMatterPartyId: mutMp.id,
        cutoverDate: '2026-12-01', sourceReference: 'MUT-OPEN-01', ownerReviewConfirmed: true,
        openingFeesPiastres: '50000', idempotencyKey: `t20c-mut-open-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(FinanceValidationError);

      // 2. Restore role to CLIENT, create DRAFT fee agreement, and confirm DB trigger blocks role mutation while referenced
      await prisma.matterParty.update({ where: { id: mutMp.id }, data: { role: 'CLIENT' } });
      const draftAg = await saveFeeAgreementDraft(owner, {
        matterId: mutMatter.id, clientMatterPartyId: mutMp.id, description: 'اتفاق قبل أرشفة أو حذف الملف',
        totalAmountPiastres: '100000', agreementDate: '2026-12-01', chargingMethod: 'FIXED',
        idempotencyKey: `t20c-mut-draft-${crypto.randomUUID()}`,
      });
      await expect(
        prisma.matterParty.update({ where: { id: mutMp.id }, data: { role: 'OPPONENT' } })
      ).rejects.toThrow(/referenced by financial records/i);

      // 3. Archive matter -> approveFeeAgreement, createTask, and createDeadline reject as archived
      await prisma.matter.update({ where: { id: mutMatter.id }, data: { status: 'ARCHIVED', archivedAt: new Date() } });
      await expect(approveFeeAgreement(owner, {
        feeAgreementId: draftAg.id, expectedVersion: draftAg.version, transactionDate: '2026-12-02',
        idempotencyKey: `t20c-mut-app-arch-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(FinanceMatterArchivedError);
      await expect(createTask(owner, {
        title: 'مهمة على ملف مؤرشف', matterId: mutMatter.id, dueDate: '2026-12-20',
        priority: 'NORMAL', idempotencyKey: `t20c-mut-task-arch-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(MatterArchivedError);
      await expect(createDeadline(owner, {
        matterId: mutMatter.id, title: 'ميعاد على ملف مؤرشف', dueDate: '2026-12-20',
        idempotencyKey: `t20c-mut-dl-arch-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(MatterArchivedError);

      // 4. Trash matter -> approveFeeAgreement (CP1 trashed_at guard), createTask, and createDeadline reject as not found
      await prisma.matter.update({ where: { id: mutMatter.id }, data: { status: 'ACTIVE', archivedAt: null, trashedAt: new Date(), trashedById: owner.id, trashReason: 'حذف اختباري بعد الجلب' } });
      await expect(approveFeeAgreement(owner, {
        feeAgreementId: draftAg.id, expectedVersion: draftAg.version, transactionDate: '2026-12-02',
        idempotencyKey: `t20c-mut-app-trash-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(FinanceNotFoundError);
      await expect(createTask(owner, {
        title: 'مهمة على ملف محذوف', matterId: mutMatter.id, dueDate: '2026-12-20',
        priority: 'NORMAL', idempotencyKey: `t20c-mut-task-trash-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(NotFoundError);
      await expect(createDeadline(owner, {
        matterId: mutMatter.id, title: 'ميعاد على ملف محذوف', dueDate: '2026-12-20',
        idempotencyKey: `t20c-mut-dl-trash-${crypto.randomUUID()}`,
      })).rejects.toBeInstanceOf(NotFoundError);
    }, 30_000);
  });
}