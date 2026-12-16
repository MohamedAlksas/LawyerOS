import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { AuthorizationError } from '@/modules/identity/types';
import { searchMatters } from '@/modules/matters/matter-service';
import { saveParty } from '@/modules/parties/service';
import {
  cleanupExpiredImportStaging,
  commitImport,
  getImportBatch,
  IMPORT_TEMPLATE_COLUMNS,
  ImportConflictError,
  ImportExpiredError,
  ImportRollbackBlockedError,
  ImportValidationError,
  inspectImportBatchRollback,
  previewImport,
  rollbackImportBatch,
  verifyImportStagingExists,
} from '@/modules/operations';
import { POST as previewApiPOST } from '@/app/api/imports/preview/route';
import { GET as getImportApiGET } from '@/app/api/imports/[id]/route';
import { POST as commitApiPOST } from '@/app/api/imports/[id]/commit/route';
import { createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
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

function runPrismaMigrateDeploy(dbUrl: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed: ${res.stderr || res.stdout}`);
  }
}

function buildCsv(rows: Array<Partial<Record<(typeof IMPORT_TEMPLATE_COLUMNS)[number], string>>>): Buffer {
  const header = IMPORT_TEMPLATE_COLUMNS.join(',');
  const lines = rows.map((row) =>
    IMPORT_TEMPLATE_COLUMNS.map((col) => {
      const val = row[col] ?? '';
      return /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
    }).join(',')
  );
  return Buffer.from(`\uFEFF${header}\r\n${lines.join('\r\n')}\r\n`, 'utf-8');
}

describe('T17 Integration: Limited CSV Import, Preview, Replay & Rollback (AC-16)', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let storageRoot: string;

  let ownerId: string;
  let ownerActor: ReturnType<typeof createSyntheticActor>;
  let maintainerActor: ReturnType<typeof createSyntheticActor>;

  beforeAll(async () => {
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;
    db = await createDedicatedTestDatabase();
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();
    runPrismaMigrateDeploy(db.url);

    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t17-int-'));
    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;

    const prisma = getPrismaClient();
    ownerId = crypto.randomUUID();
    const maintainerId = crypto.randomUUID();

    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          name: 'الأستاذ أحمد المالك',
          email: `owner.${ownerId}@office.eg`,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
        },
        {
          id: maintainerId,
          name: 'فني الصيانة',
          email: `maint.${maintainerId}@office.eg`,
          emailVerified: true,
          role: 'MAINTAINER',
          twoFactorEnabled: false,
        },
      ],
    });

    await prisma.court.create({
      data: {
        name: 'محكمة القاهرة الابتدائية',
        nameNormalized: 'محكمة القاهرة الابتدائية',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.practiceArea.create({
      data: {
        name: 'تجاري',
        nameNormalized: 'تجاري',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.storageLocation.create({
      data: {
        name: 'خزانة أ - رف 2',
        nameNormalized: 'خزانة أ - رف 2',
        code: 'CAB-A2',
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    ownerActor = createSyntheticActor({ id: ownerId, name: 'الأستاذ أحمد المالك', role: 'OWNER' });
    maintainerActor = createSyntheticActor({ id: maintainerId, name: 'فني الصيانة', role: 'MAINTAINER' });
  }, 180000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (previousTestDbUrl === undefined) {
      delete process.env.TEST_DATABASE_URL;
    } else {
      process.env.TEST_DATABASE_URL = previousTestDbUrl;
    }
    delete process.env.DOCUMENTS_STORAGE_ROOT;
    delete process.env.RESTORE_MODE;
    if (storageRoot) {
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
    if (db) {
      await db.drop().catch(() => {});
    }
  });

  it('T17-TC-01: preview performs ZERO domain writes; commit creates expected records, links, and audit', async () => {
    const prisma = getPrismaClient();
    const beforeMatters = await prisma.matter.count();
    const beforeParties = await prisma.party.count();
    const beforeProceedings = await prisma.proceeding.count();
    const beforeHearings = await prisma.hearing.count();

    const csvBytes = buildCsv([
      {
        source_row_id: 'TC01-R1',
        paper_file_code: 'PF-1001',
        matter_title: 'دعوى تجارية أولى',
        client_name: 'شركة التقدم التجريبية',
        client_phone: '٠١٠٠١١١٢٢٢٣',
        work_type: 'LITIGATION',
        practice_area: 'تجاري',
        court_name: 'محكمة القاهرة الابتدائية',
        register_type: 'مدني كلي',
        case_number: '101',
        case_year: '٢٠٢٦',
        next_hearing_date: '٢٠٢٦-١٢-٢٥',
        next_hearing_time: '٠٩:٣٠',
        paper_location: 'خزانة أ - رف 2',
        review_status: 'VERIFIED',
        reviewer_name: 'أحمد المراجع',
        review_date: '2026-12-10',
      },
      {
        source_row_id: 'TC01-R2',
        paper_file_code: 'PF-1002',
        matter_title: 'استشارة عقدية ثانية',
        client_name: 'سعيد محمود التجريبي',
        work_type: 'CONSULTATION',
      },
    ]);

    const preview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc01-ns', filename: 'tc01.csv', csvBytes },
      { storageRoot }
    );

    expect(preview.totalRows).toBe(2);
    expect(preview.validRows).toBe(2);
    expect(preview.invalidRows).toBe(0);
    expect(preview.rows[0]!.transformations?.length).toBeGreaterThanOrEqual(4);

    // Zero domain writes during preview
    expect(await prisma.matter.count()).toBe(beforeMatters);
    expect(await prisma.party.count()).toBe(beforeParties);
    expect(await prisma.proceeding.count()).toBe(beforeProceedings);
    expect(await prisma.hearing.count()).toBe(beforeHearings);

    const committed = await commitImport(
      ownerActor,
      {
        batchId: preview.id,
        approvalMode: 'ALL_OR_NOTHING',
        idempotencyKey: 'tc01-commit-1',
      },
      { storageRoot }
    );

    expect(committed.status).toBe('COMMITTED');
    expect(committed.committedRows).toBe(2);
    expect(await prisma.matter.count()).toBe(beforeMatters + 2);
    expect(await prisma.party.count()).toBe(beforeParties + 2);
    expect(await prisma.proceeding.count()).toBe(beforeProceedings + 1);
    expect(await prisma.hearing.count()).toBe(beforeHearings + 1);

    const m1 = await prisma.matter.findUnique({ where: { id: committed.rows[0]!.resultMatterId! } });
    expect(m1?.paperFileCode).toBe('PF-1001');
    expect(m1?.verificationStatus).toBe('VERIFIED');
    expect(m1?.verifiedByName).toBe('أحمد المراجع');

    const auditEvents = await prisma.auditEvent.findMany({
      where: { entityType: 'ImportBatch', entityId: committed.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(auditEvents.map((a) => a.action)).toEqual([
      'PREVIEW_IMPORT_BATCH',
      'COMMIT_IMPORT_BATCH',
    ]);
    const serializedAudit = JSON.stringify(auditEvents.map((a) => a.changedFields));
    expect(serializedAudit).not.toContain('شركة التقدم التجريبية');
    expect(serializedAudit).not.toContain('دعوى تجارية أولى');
    expect(serializedAudit).not.toContain('01001112223');
  });

  it('T17-TC-02: stops ambiguous dates & invalid relations; preserves drafts; separates ALL_OR_NOTHING vs VALID_ONLY', async () => {
    const csvBytes = buildCsv([
      {
        source_row_id: 'TC02-AMBIG-DATE',
        matter_title: 'ملف بتاريخ غامض',
        client_name: 'عميل تاريخ غامض',
        court_name: 'محكمة القاهرة الابتدائية',
        next_hearing_date: '25/12/2026',
      },
      {
        source_row_id: 'TC02-BAD-COURT',
        matter_title: 'ملف بمحكمة غير موجودة',
        client_name: 'عميل محكمة غير موجودة',
        court_name: 'محكمة وهمية غير مسجلة',
      },
      {
        source_row_id: 'TC02-DRAFT',
        matter_title: 'ملف مسودة بدون موكل ورقم غير مستكمل',
        court_name: 'محكمة القاهرة الابتدائية',
      },
      {
        source_row_id: 'TC02-VALID',
        matter_title: 'ملف صالح مكتمل',
        client_name: 'عميل صالح مكتمل',
      },
    ]);

    const preview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc02-ns', filename: 'tc02.csv', csvBytes },
      { storageRoot }
    );

    expect(preview.invalidRows).toBe(2);
    expect(preview.validRows).toBe(2);
    expect(preview.draftRecordRows).toBe(1);
    expect(preview.rows[0]!.errors[0]!.code).toBe('AMBIGUOUS_OR_INVALID_DATE');
    expect(preview.rows[1]!.errors[0]!.code).toBe('UNKNOWN_OR_INACTIVE_COURT');
    expect(preview.rows[2]!.willCreateDraftMatter).toBe(true);
    expect(preview.rows[2]!.willCreateDraftProceeding).toBe(true);

    await expect(
      commitImport(
        ownerActor,
        { batchId: preview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc02-all-fail' },
        { storageRoot }
      )
    ).rejects.toThrow(ImportValidationError);

    const validOnly = await commitImport(
      ownerActor,
      { batchId: preview.id, approvalMode: 'VALID_ONLY', idempotencyKey: 'tc02-valid-only' },
      { storageRoot }
    );

    expect(validOnly.status).toBe('PARTIALLY_COMMITTED');
    expect(validOnly.committedRows).toBe(2);
    expect(validOnly.invalidRows).toBe(2);
    expect(validOnly.rows[0]!.resultMatterId).toBeNull();
    expect(validOnly.rows[2]!.outcomeCode).toBe('COMMITTED_DRAFT');
    expect(validOnly.rows[3]!.outcomeCode).toBe('COMMITTED');
  });

  it('T17-TC-03: prevents intra-batch duplicates, skips identical replays, rejects changed payload, isolates namespaces', async () => {
    const csvDup = buildCsv([
      { source_row_id: 'TC03-R1', matter_title: 'ملف أول', client_name: 'عميل ت3' },
      { source_row_id: 'TC03-R1', matter_title: 'ملف مكرر', client_name: 'عميل ت3' },
    ]);
    const prevDup = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc03-ns-a', filename: 'tc03-dup.csv', csvBytes: csvDup },
      { storageRoot }
    );
    expect(prevDup.duplicateRows).toBe(1);
    expect(prevDup.rows[1]!.errors[0]!.code).toBe('DUPLICATE_SOURCE_ROW_IN_BATCH');

    const committed = await commitImport(
      ownerActor,
      { batchId: prevDup.id, approvalMode: 'VALID_ONLY', idempotencyKey: 'tc03-commit-a' },
      { storageRoot }
    );
    expect(committed.committedRows).toBe(1);

    // Replay identical row in same namespace -> SKIPPED
    const csvSame = buildCsv([{ source_row_id: 'TC03-R1', matter_title: 'ملف أول', client_name: 'عميل ت3' }]);
    const prevSame = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc03-ns-a', filename: 'tc03-same.csv', csvBytes: csvSame },
      { storageRoot }
    );
    expect(prevSame.skippedRows).toBe(1);
    expect(prevSame.rows[0]!.outcomeCode).toBe('ALREADY_LINKED_IDENTICAL');

    // Changed payload under same key -> SOURCE_LINK_PAYLOAD_CONFLICT
    const csvChanged = buildCsv([
      { source_row_id: 'TC03-R1', matter_title: 'عنوان معدل غير مسموح', client_name: 'عميل ت3' },
    ]);
    const prevChanged = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc03-ns-a', filename: 'tc03-changed.csv', csvBytes: csvChanged },
      { storageRoot }
    );
    expect(prevChanged.invalidRows).toBe(1);
    expect(prevChanged.rows[0]!.errors[0]!.code).toBe('SOURCE_LINK_PAYLOAD_CONFLICT');

    // Same source_row_id in distinct namespace -> creates distinct record
    const prevOtherNs = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc03-ns-b', filename: 'tc03-ns-b.csv', csvBytes: csvSame },
      { storageRoot }
    );
    expect(prevOtherNs.validRows).toBe(1);
    const committedOther = await commitImport(
      ownerActor,
      {
        batchId: prevOtherNs.id,
        approvalMode: 'ALL_OR_NOTHING',
        idempotencyKey: 'tc03-commit-b',
        partyResolutions: {
          [prevOtherNs.rows[0]!.id]: { action: 'CREATE_NEW' },
        },
      },
      { storageRoot }
    );
    expect(committedOther.committedRows).toBe(1);
    expect(committedOther.rows[0]!.resultMatterId).not.toBe(committed.rows[0]!.resultMatterId);
  });
  it('T17-TC-04: controlled interruption after 1st atomic unit resumes unsettled rows without duplicating committed row', async () => {
    const csvBytes = buildCsv([
      { source_row_id: 'TC04-R1', matter_title: 'وحدة أولى', client_name: 'عميل وحدة 1' },
      { source_row_id: 'TC04-R2', matter_title: 'وحدة ثانية', client_name: 'عميل وحدة 2' },
      { source_row_id: 'TC04-R3', matter_title: 'وحدة ثالثة', client_name: 'عميل وحدة 3' },
    ]);

    const preview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc04-ns', filename: 'tc04.csv', csvBytes },
      { storageRoot }
    );

    const idemKey = 'tc04-resumable-key';
    await expect(
      commitImport(
        ownerActor,
        { batchId: preview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: idemKey },
        { storageRoot, _faultInjectAfterUnits: 1 }
      )
    ).rejects.toThrow(ImportConflictError);

    const mid = await getImportBatch(ownerActor, preview.id, { storageRoot });
    expect(mid.status).toBe('PARTIALLY_COMMITTED');
    expect(mid.committedRows).toBe(1);
    expect(mid.rows[0]!.status).toBe('COMMITTED');
    expect(mid.rows[1]!.status).toBe('PENDING');
    expect(mid.rows[2]!.status).toBe('PENDING');
    const firstMatterId = mid.rows[0]!.resultMatterId;

    const resumed = await commitImport(
      ownerActor,
      { batchId: preview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: idemKey },
      { storageRoot }
    );

    expect(resumed.status).toBe('COMMITTED');
    expect(resumed.committedRows).toBe(3);
    expect(resumed.rows[0]!.resultMatterId).toBe(firstMatterId);
    expect(resumed.rows[1]!.status).toBe('COMMITTED');
    expect(resumed.rows[2]!.status).toBe('COMMITTED');
  });

  it('T17-TC-05: refuses auto-merge on similar parties, supports explicit resolution, and denies unauthorized HTTP/service calls', async () => {
    const existingParty = await saveParty(ownerActor, {
      kind: 'PERSON',
      name: 'إبراهيم حسن التجريبي',
      primaryPhone: '01099887766',
      idempotencyKey: 'tc05-seed-party',
    });

    const csvBytes = buildCsv([
      {
        source_row_id: 'TC05-SIMILAR',
        matter_title: 'ملف تشابه اسم الموكل',
        client_name: 'إبراهيم حسن التجريبي',
      },
    ]);

    // Unauthorized MAINTAINER denied at service & HTTP layers
    await expect(
      previewImport(
        maintainerActor,
        { sourceNamespace: 'tc05-ns', filename: 'tc05.csv', csvBytes },
        { storageRoot }
      )
    ).rejects.toThrow(AuthorizationError);

    const authBaseUrl = new URL(getEnv().BETTER_AUTH_URL);
    const appOrigin = authBaseUrl.origin;
    const appHost = authBaseUrl.host;

    const unauthReq = new Request(`${appOrigin}/api/imports/preview`, {
      method: 'POST',
      headers: {
        host: appHost,
        origin: appOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sourceNamespace: 'tc05-ns',
        filename: 'tc05.csv',
        csvText: csvBytes.toString('utf-8'),
      }),
    });
    const unauthRes = await previewApiPOST(unauthReq);
    expect(unauthRes.status).toBe(401);

    const preview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc05-ns', filename: 'tc05.csv', csvBytes },
      { storageRoot }
    );
    expect(preview.rows[0]!.similarPartyCandidates?.length).toBeGreaterThanOrEqual(1);

    // Without explicit partyResolution, ALL_OR_NOTHING refuses auto-merge
    await expect(
      commitImport(
        ownerActor,
        { batchId: preview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc05-no-res' },
        { storageRoot }
      )
    ).rejects.toThrow(ImportValidationError);

    // Explicit LINK_EXISTING links to existing party
    const committed = await commitImport(
      ownerActor,
      {
        batchId: preview.id,
        approvalMode: 'ALL_OR_NOTHING',
        idempotencyKey: 'tc05-linked',
        partyResolutions: {
          [preview.rows[0]!.id]: { action: 'LINK_EXISTING', partyId: existingParty.party.id },
        },
      },
      { storageRoot }
    );
    expect(committed.rows[0]!.resultPartyId).toBe(existingParty.party.id);

    const unauthCommitReq = new Request(`${appOrigin}/api/imports/${preview.id}/commit`, {
      method: 'POST',
      headers: {
        host: appHost,
        origin: appOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'unauth-commit' }),
    });
    const unauthCommitRes = await commitApiPOST(unauthCommitReq, { params: Promise.resolve({ id: preview.id }) });
    expect(unauthCommitRes.status).toBe(401);

    // Authenticated MAINTAINER session must receive 403 on preview, commit, and detail without leaking staged data
    const prisma = getPrismaClient();
    const maintToken = `maint-tok-${crypto.randomUUID()}`;
    await prisma.session.create({
      data: {
        id: crypto.randomUUID(),
        token: maintToken,
        userId: maintainerActor.id,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const sig = crypto.createHmac('sha256', getEnv().BETTER_AUTH_SECRET).update(maintToken).digest('base64');
    const maintCookie = `better-auth.session_token=${encodeURIComponent(`${maintToken}.${sig}`)}`;

    const maintPreviewRes = await previewApiPOST(
      new Request(`${appOrigin}/api/imports/preview`, {
        method: 'POST',
        headers: {
          host: appHost,
          origin: appOrigin,
          cookie: maintCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sourceNamespace: 'tc05-maint-denied',
          filename: 'tc05.csv',
          csvText: csvBytes.toString('utf-8'),
        }),
      })
    );
    expect(maintPreviewRes.status).toBe(403);

    const maintCommitRes = await commitApiPOST(
      new Request(`${appOrigin}/api/imports/${preview.id}/commit`, {
        method: 'POST',
        headers: {
          host: appHost,
          origin: appOrigin,
          cookie: maintCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'maint-commit' }),
      }),
      { params: Promise.resolve({ id: preview.id }) }
    );
    expect(maintCommitRes.status).toBe(403);

    const maintGetRes = await getImportApiGET(
      new Request(`${appOrigin}/api/imports/${preview.id}`, {
        method: 'GET',
        headers: {
          host: appHost,
          cookie: maintCookie,
        },
      }),
      { params: Promise.resolve({ id: preview.id }) }
    );
    expect(maintGetRes.status).toBe(403);
    const maintGetBody = await maintGetRes.text();
    expect(maintGetBody).not.toContain('إبراهيم حسن التجريبي');
  });

  it('T17-TC-06: blocks destructive rollback after later activity, honors RESTORE_MODE, and purges expired raw staging while retaining mappings', async () => {
    const prisma = getPrismaClient();
    const baseTime = new Date('2026-12-10T10:00:00.000Z');

    // 1. Committed batch with later linked task -> rollback blocked
    const csvLinked = buildCsv([
      { source_row_id: 'TC06-LINKED', matter_title: 'ملف بنشاط لاحق', client_name: 'عميل ت6' },
    ]);
    const prevLinked = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc06-ns', filename: 'tc06-linked.csv', csvBytes: csvLinked },
      { storageRoot, now: () => baseTime }
    );
    const committedLinked = await commitImport(
      ownerActor,
      { batchId: prevLinked.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc06-commit-1' },
      { storageRoot, now: () => baseTime }
    );
    const matterId = committedLinked.rows[0]!.resultMatterId!;

    await prisma.task.create({
      data: {
        matterId,
        title: 'مهمة متابعة لاحقة بعد الاستيراد',
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const inspection = await inspectImportBatchRollback(ownerActor, committedLinked.id, { storageRoot });
    expect(inspection.canRollback).toBe(false);
    expect(inspection.mode).toBe('BLOCKED_LATER_ACTIVITY');

    await expect(
      rollbackImportBatch(
        ownerActor,
        { batchId: committedLinked.id, reason: 'محاولة تراجع غير مسموحة' },
        { storageRoot }
      )
    ).rejects.toThrow(ImportRollbackBlockedError);

    // 2. Unlinked committed batch -> safe rollback archives matter
    const csvUnlinked = buildCsv([
      { source_row_id: 'TC06-UNLINKED', matter_title: 'ملف بدون نشاط لاحق', client_name: 'عميل تراجع' },
    ]);
    const prevUnlinked = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc06-ns', filename: 'tc06-unlinked.csv', csvBytes: csvUnlinked },
      { storageRoot, now: () => baseTime }
    );
    const committedUnlinked = await commitImport(
      ownerActor,
      { batchId: prevUnlinked.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc06-commit-2' },
      { storageRoot, now: () => baseTime }
    );
    const rollbackRes = await rollbackImportBatch(
      ownerActor,
      { batchId: committedUnlinked.id, reason: 'تصحيح دفعة تجريبية قبل العمل' },
      { storageRoot, now: () => baseTime }
    );
    expect(rollbackRes.archivedMatterIds).toHaveLength(1);

    // 3. Abandoned unapproved batch + expired staging cleanup (controlled clock + RESTORE_MODE)
    const csvAbandoned = buildCsv([
      { source_row_id: 'TC06-ABANDONED', matter_title: 'مسودة مهجورة', client_name: 'عميل مهجور' },
    ]);
    const abandoned = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc06-ns', filename: 'tc06-abandoned.csv', csvBytes: csvAbandoned },
      { storageRoot, now: () => baseTime }
    );
    const abandonedBatchRow = await prisma.importBatch.findUniqueOrThrow({
      where: { id: abandoned.id },
    });
    expect(await verifyImportStagingExists(abandonedBatchRow.stagingStorageKey!, storageRoot)).toBe(true);

    const afterExpiry = new Date(baseTime.getTime() + 8 * 24 * 60 * 60 * 1000);
    process.env.RESTORE_MODE = 'true';
    const skippedCleanup = await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    expect(skippedCleanup.restoreMode).toBe(true);
    expect(skippedCleanup.cleanedBatchesCount).toBe(0);

    process.env.RESTORE_MODE = 'false';
    const cleanupRes = await cleanupExpiredImportStaging({ storageRoot, now: () => afterExpiry });
    expect(cleanupRes.restoreMode).toBe(false);
    expect(cleanupRes.expiredBatchesCount).toBeGreaterThanOrEqual(1);
    expect(cleanupRes.deletedFilesCount).toBeGreaterThanOrEqual(2);

    const refreshedAbandoned = await getImportBatch(ownerActor, abandoned.id, { storageRoot });
    expect(refreshedAbandoned.status).toBe('EXPIRED');
    expect(refreshedAbandoned.stagingRedacted).toBe(true);
    expect(refreshedAbandoned.rows[0]!.rawPayload).toBeNull();
    expect(refreshedAbandoned.rows[0]!.status).toBe('SKIPPED');
    expect(refreshedAbandoned.rows[0]!.outcomeCode).toBe('BATCH_EXPIRED');

    // Expired batch cannot be committed
    await expect(
      commitImport(
        ownerActor,
        { batchId: abandoned.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc06-expired-commit' },
        { storageRoot, now: () => afterExpiry }
      )
    ).rejects.toThrow(ImportExpiredError);

    // Retained ImportSourceLink & rowHash remain for closed batch
    const retainedLinks = await prisma.importSourceLink.findMany({
      where: { importBatchId: committedLinked.id },
    });
    expect(retainedLinks.length).toBeGreaterThanOrEqual(1);
  });

  it('TC-07: Ponytail remediation checks (validation, SAME_BATCH_DUPLICATE_CLIENT, VALID_ONLY pending resume, rollback blockers & cleanup, matter verification)', async () => {
    const prisma = getPrismaClient();

    // 1. Preview catches invalid phone, invalid field lengths, and intra-batch duplicate client
    const csvValidation = buildCsv([
      {
        source_row_id: 'TC07-DUP-1',
        matter_title: 'ملف أول لموكل مكرر بالدفعة',
        client_name: 'مختار الدمنهوري الحصري',
        client_phone: '01061239876',
      },
      {
        source_row_id: 'TC07-DUP-2',
        matter_title: 'ملف ثان لنفس الموكل داخل الدفعة',
        client_name: 'مختار الدمنهوري الحصري',
        client_phone: '01061239876',
      },
      {
        source_row_id: 'TC07-BAD-LEN',
        matter_title: 'ملف ببيانات تتجاوز الطول',
        client_name: 'عميل هاتف غير صالح',
        client_phone: 'abc-12',
        case_year: '1'.repeat(25),
        paper_file_code: 'P'.repeat(110),
      },
    ]);
    const valBatch = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-val', filename: 'tc07-val.csv', csvBytes: csvValidation },
      { storageRoot }
    );
    expect(valBatch.rows[1]!.warnings.some((w) => w.code === 'SAME_BATCH_SHARED_CLIENT_INFO')).toBe(true);
    expect(valBatch.rows[1]!.status).toBe('PENDING');
    expect(valBatch.rows[2]!.errors.some((e) => e.code === 'INVALID_CLIENT_PHONE')).toBe(true);
    expect(
      valBatch.rows[2]!.errors.filter((e) => e.code === 'INVALID_FIELD_LENGTH').length
    ).toBeGreaterThanOrEqual(2);

    // 2. Malformed partyResolutions rejected with ImportValidationError
    await expect(
      commitImport(
        ownerActor,
        {
          batchId: valBatch.id,
          approvalMode: 'VALID_ONLY',
          idempotencyKey: 'tc07-bad-res',
          partyResolutions: {
            'TC07-DUP-1': { action: 'LINK_EXISTING', partyId: 'not-a-uuid' },
          },
        },
        { storageRoot }
      )
    ).rejects.toThrow(ImportValidationError);

    // 3. VALID_ONLY leaves unresolved similar-party rows PENDING for next commit, then commits cleanly when resolved
    const existingParty = await saveParty(ownerActor, {
      kind: 'PERSON',
      name: 'سعيد عبد الرحمن المتشابه',
      primaryPhone: '01055554444',
      idempotencyKey: 'tc07-existing-party',
    });
    const csvTwoStep = buildCsv([
      {
        source_row_id: 'TC07-READY-1',
        paper_file_code: 'PF-TC07-01',
        matter_title: 'ملف جاهز مع مراجعة غير محسومة',
        client_name: 'موكل مستقل تماماً',
        client_phone: '01077778888',
        review_status: 'UNREVIEWED',
        reviewer_name: 'أحمد المراجع',
        review_date: '2026-12-10',
      },
      {
        source_row_id: 'TC07-SIMILAR-2',
        matter_title: 'ملف يحتاج حسم تشابه الطرف',
        client_name: 'سعيد عبد الرحمن المتشابه',
        client_phone: '01055554444',
      },
    ]);
    const twoStepBatch = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-twostep', filename: 'tc07-twostep.csv', csvBytes: csvTwoStep },
      { storageRoot }
    );
    const firstCommit = await commitImport(
      ownerActor,
      { batchId: twoStepBatch.id, approvalMode: 'VALID_ONLY', idempotencyKey: 'tc07-step-1' },
      { storageRoot }
    );
    expect(firstCommit.status).toBe('PARTIALLY_COMMITTED');
    expect(firstCommit.closedAt).toBeNull();
    expect(firstCommit.rows[0]!.status).toBe('COMMITTED');
    expect(firstCommit.rows[1]!.status).toBe('PENDING');

    // Verify searchMatters({ incompleteData: true }, ownerActor) returns the UNREVIEWED matter with verification fields
    const searchRes = await searchMatters(
      {
        query: 'ملف جاهز مع مراجعة غير محسومة',
        incompleteData: true,
      },
      ownerActor
    );
    const foundMatter = searchRes.matters.find((m) => m.id === firstCommit.rows[0]!.resultMatterId);
    expect(foundMatter).toBeDefined();
    expect(foundMatter!.paperFileCode).toBe('PF-TC07-01');
    expect(foundMatter!.verificationStatus).toBe('UNREVIEWED');
    expect(foundMatter!.verifiedByName).toBe('أحمد المراجع');
    expect(foundMatter!.verifiedDate).toBe('2026-12-10');

    // Second commit resolves the remaining PENDING row and closes the batch
    const similarRowId = firstCommit.rows[1]!.id;
    const secondCommit = await commitImport(
      ownerActor,
      {
        batchId: twoStepBatch.id,
        approvalMode: 'VALID_ONLY',
        idempotencyKey: 'tc07-step-2',
        partyResolutions: {
          [similarRowId]: { action: 'LINK_EXISTING', partyId: existingParty.party.id },
        },
      },
      { storageRoot }
    );
    expect(secondCommit.status).toBe('COMMITTED');
    expect(secondCommit.closedAt).not.toBeNull();
    expect(secondCommit.rows[1]!.status).toBe('COMMITTED');

    // Re-committing a COMMITTED batch with a new idempotencyKey is rejected with ImportConflictError
    await expect(
      commitImport(
        ownerActor,
        {
          batchId: twoStepBatch.id,
          approvalMode: 'ALL_OR_NOTHING',
          idempotencyKey: 'tc07-step-3-recommit',
        },
        { storageRoot }
      )
    ).rejects.toThrow(ImportConflictError);

    // 4. Rollback blockers: CommunicationNote, MoneyLine, Proceeding.version > 1
    const blockerMatterId = firstCommit.rows[0]!.resultMatterId!;
    const blockerPartyId = firstCommit.rows[0]!.resultPartyId!;
    await prisma.communicationNote.create({
      data: {
        matterId: blockerMatterId,
        partyId: blockerPartyId,
        channel: 'PHONE',
        summary: 'ملاحظة تواصل لاحقة تمنع التراجع',
        communicationAt: new Date(),
        createdById: ownerId,
      },
    });
    const blockedInspection = await inspectImportBatchRollback(ownerActor, twoStepBatch.id, { storageRoot });
    expect(blockedInspection.canRollback).toBe(false);
    expect(blockedInspection.blockers.some((b) => b.entityId === blockerMatterId)).toBe(true);

    // 4b. Rollback blocker: MIXED_RECEIPT MoneyTransaction (matterId: null) + MoneyLine referencing matterId
    const mlCsv = buildCsv([
      {
        source_row_id: 'TC07-ML-1',
        matter_title: 'ملف لاختبار مانع سطر مالي مختلط',
        client_name: 'عميل سطر مالي مختلط',
      },
    ]);
    const mlPreview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-ml', filename: 'tc07-ml.csv', csvBytes: mlCsv },
      { storageRoot }
    );
    const mlCommitted = await commitImport(
      ownerActor,
      { batchId: mlPreview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc07-ml-commit' },
      { storageRoot }
    );
    const mlMatterId = mlCommitted.rows[0]!.resultMatterId!;
    const cashAccount = await prisma.moneyAccount.create({
      data: {
        type: 'CASH_CLEARING',
        cashMethod: 'CASH',
      },
    });
    const mlMatterParty = await prisma.matterParty.findFirstOrThrow({
      where: { matterId: mlMatterId, role: 'CLIENT' },
      select: { id: true },
    });
    const matterAdvanceAccount = await prisma.moneyAccount.create({
      data: {
        type: 'CLIENT_ADVANCE',
        matterId: mlMatterId,
        clientMatterPartyId: mlMatterParty.id,
      },
    });
    await prisma.moneyTransaction.create({
      data: {
        kind: 'MIXED_RECEIPT',
        transactionDate: new Date('2026-12-10T00:00:00.000Z'),
        totalAmountPiastres: 10000n,
        description: 'إيصال مختلط لاحق يمنع التراجع',
        matterId: null,
        postedById: ownerId,
        postedAt: new Date('2026-12-10T10:00:00.000Z'),
        createdById: ownerId,
        lines: {
          create: [
            {
              accountId: cashAccount.id,
              side: 'DEBIT',
              amountPiastres: 10000n,
              matterId: null,
            },
            {
              accountId: matterAdvanceAccount.id,
              side: 'CREDIT',
              amountPiastres: 10000n,
              matterId: mlMatterId,
              clientMatterPartyId: mlMatterParty.id,
            },
          ],
        },
      },
    });
    const mlBlocked = await inspectImportBatchRollback(ownerActor, mlCommitted.id, { storageRoot });
    expect(mlBlocked.canRollback).toBe(false);
    expect(
      mlBlocked.blockers.some(
        (b) => b.entityId === mlMatterId && b.reasonCode === 'SUBSEQUENT_ACTIVITY_LINKED'
      )
    ).toBe(true);

    // 4c. Rollback blocker: Proceeding.version > 1
    const procCsv = buildCsv([
      {
        source_row_id: 'TC07-PV-1',
        matter_title: 'ملف لاختبار تعديل القيد بعد الاستيراد',
        client_name: 'عميل تعديل القيد',
        court_name: 'محكمة القاهرة الابتدائية',
        register_type: 'مدني كلي',
        case_number: '9902',
        case_year: '2026',
      },
    ]);
    const procPreview = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-pv', filename: 'tc07-pv.csv', csvBytes: procCsv },
      { storageRoot }
    );
    const procCommitted = await commitImport(
      ownerActor,
      { batchId: procPreview.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc07-pv-commit' },
      { storageRoot }
    );
    const modifiedProcId = procCommitted.rows[0]!.resultProceedingId!;
    await prisma.proceeding.update({
      where: { id: modifiedProcId },
      data: { version: { increment: 1 } },
    });
    const procBlocked = await inspectImportBatchRollback(ownerActor, procCommitted.id, { storageRoot });
    expect(procBlocked.canRollback).toBe(false);
    expect(
      procBlocked.blockers.some(
        (b) => b.entityId === modifiedProcId && b.reasonCode === 'PROCEEDING_MODIFIED_AFTER_IMPORT'
      )
    ).toBe(true);

    // 5. Unlinked rollback cancels hearing JobRun reminders, archives proceeding, and deletes staging file
    const csvWithHearing = buildCsv([
      {
        source_row_id: 'TC07-HR-1',
        matter_title: 'ملف بجلسة للتراجع الكامل',
        client_name: 'عميل تراجع الجلسة',
        court_name: 'محكمة القاهرة الابتدائية',
        register_type: 'مدني كلي',
        case_number: '9901',
        case_year: '2026',
        next_hearing_date: '2026-12-28',
        next_hearing_time: '10:00',
      },
    ]);
    const hrBatch = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-hr', filename: 'tc07-hr.csv', csvBytes: csvWithHearing },
      { storageRoot }
    );
    const hrBatchRow = await prisma.importBatch.findUniqueOrThrow({ where: { id: hrBatch.id } });
    const hrStorageKey = hrBatchRow.stagingStorageKey!;
    expect(await verifyImportStagingExists(hrStorageKey, storageRoot)).toBe(true);

    const committedHr = await commitImport(
      ownerActor,
      { batchId: hrBatch.id, approvalMode: 'ALL_OR_NOTHING', idempotencyKey: 'tc07-hr-commit' },
      { storageRoot }
    );
    const createdHearingId = committedHr.rows[0]!.resultHearingId!;
    const createdProceedingId = committedHr.rows[0]!.resultProceedingId!;

    const rollbackHr = await rollbackImportBatch(
      ownerActor,
      { batchId: hrBatch.id, reason: 'تراجع للتحقق من إلغاء التذكيرات وأرشفة القيد' },
      { storageRoot }
    );
    expect(rollbackHr.cancelledHearingIds).toEqual([createdHearingId]);
    expect(await verifyImportStagingExists(hrStorageKey, storageRoot)).toBe(false);

    const archivedProc = await prisma.proceeding.findUniqueOrThrow({ where: { id: createdProceedingId } });
    expect(archivedProc.archivedAt).not.toBeNull();

    const activeJobs = await prisma.jobRun.count({
      where: {
        sourceType: 'Hearing',
        sourceId: createdHearingId,
        status: { in: ['PENDING', 'RUNNING', 'FAILED'] },
      },
    });
    expect(activeJobs).toBe(0);

    // 6. Expired PARTIALLY_COMMITTED cleanup marks remaining PENDING rows as SKIPPED
    const csvPartialExp = buildCsv([
      { source_row_id: 'TC07-PE-1', matter_title: 'صف معتمد', client_name: 'عميل أول' },
      { source_row_id: 'TC07-PE-2', matter_title: 'صف متبقي معلق', client_name: 'سعيد عبد الرحمن المتشابه' },
    ]);
    const baseNow = new Date('2026-12-01T10:00:00.000Z');
    const partialBatch = await previewImport(
      ownerActor,
      { sourceNamespace: 'tc07-pe', filename: 'tc07-pe.csv', csvBytes: csvPartialExp },
      { storageRoot, now: () => baseNow }
    );
    await commitImport(
      ownerActor,
      { batchId: partialBatch.id, approvalMode: 'VALID_ONLY', idempotencyKey: 'tc07-pe-commit' },
      { storageRoot, now: () => baseNow }
    );
    const afterPartialExpiry = new Date(baseNow.getTime() + 8 * 24 * 60 * 60 * 1000);
    process.env.RESTORE_MODE = 'false';
    await cleanupExpiredImportStaging({ storageRoot, now: () => afterPartialExpiry });

    const cleanedPartial = await getImportBatch(ownerActor, partialBatch.id, { storageRoot });
    expect(cleanedPartial.rows[1]!.status).toBe('SKIPPED');
    expect(cleanedPartial.rows[1]!.outcomeCode).toBe('BATCH_EXPIRED');
  });
});