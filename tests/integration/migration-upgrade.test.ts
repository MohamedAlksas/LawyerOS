import { browserSessionToken } from '../helpers/browser-session';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import path from 'path';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import {
  provisionOwner,
  confirmOwnerProvisioning,
  requireActor,
  authorize,
} from '@/modules/identity';
import { runIdentityBaseline } from '@/cli/baseline-identity';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { NextRequest } from 'next/server';
import { POST as authRoutePOST } from '@/app/api/auth/[...all]/route';
import { createDedicatedTestDatabase } from '../helpers/test-db';

function signSessionTokenCookie(token: string, secret: string): string {
  const signature = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

function makeSessionHeaders(token: string): Headers {
  const env = getEnv();
  const signed = signSessionTokenCookie(token, env.BETTER_AUTH_SECRET);
  return new Headers({
    cookie: `better-auth.session_token=${signed}`,
  });
}

async function generateTotpCode(secret: string): Promise<string> {
  const secretBytes = base32.decode(secret.toUpperCase());
  const otpHelper = createOTP(secretBytes, { period: 30, digits: 6 });
  return otpHelper.totp();
}

async function clearGlobalSingletons(): Promise<void> {
  await closeDbPool().catch(() => {});
  const g = globalThis as Record<string, unknown>;
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaCli(args: string[], dbUrl: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  return spawnSync(process.execPath, [prismaJs, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
    },
    encoding: 'utf-8',
  });
}

describe('Security trigger drift rejection (R14-01)', () => {
  it('refuses changed recorded migration checksums before accepting completed history', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      await runIdentityBaseline({ targetUrl: db.url, silent: true });
      await db.pool.query("UPDATE _prisma_migrations SET checksum = repeat('0', 64) WHERE migration_name = '20261111000000_init_auth'");
      await expect(runIdentityBaseline({ targetUrl: db.url, silent: true })).rejects.toThrow(/Unsupported migration history/);
      expect((await db.pool.query('SELECT checksum FROM _prisma_migrations WHERE migration_name = $1', ['20261111000000_init_auth'])).rows[0].checksum).toBe('0'.repeat(64));
    } finally {
      await db.drop();
    }
  }, 60000);
  it.each(['unmanaged', 'completed'] as const)('rejects altered security behavior in %s history without certifying it', async (history) => {
    const db = await createDedicatedTestDatabase();
    const initSql = fs.readFileSync('prisma/migrations/20261111000000_init_auth/migration.sql', 'utf8');
    const forwardSql = fs.readFileSync('prisma/migrations/20261114000000_credential_version/migration.sql', 'utf8');
    try {
      await db.pool.query(initSql);
      await db.pool.query(forwardSql);
      if (history === 'completed') await runIdentityBaseline({ targetUrl: db.url, silent: true });
      const alterations = [
        `CREATE OR REPLACE FUNCTION public.trg_account_password_sync_credential_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$ BEGIN RETURN NEW; END; $$`,
        `DROP TRIGGER trg_account_password_sync_credential_version ON public.account; CREATE TRIGGER trg_account_password_sync_credential_version AFTER UPDATE OF password ON public.account FOR EACH ROW WHEN(false) EXECUTE FUNCTION public.trg_account_password_sync_credential_version()`,
        `DROP TRIGGER trg_account_password_sync_credential_version ON public.account; CREATE TRIGGER trg_account_password_sync_credential_version AFTER UPDATE OF scope ON public.account FOR EACH ROW EXECUTE FUNCTION public.trg_account_password_sync_credential_version()`,
        `DROP TRIGGER trg_session_set_credential_version ON public.session; CREATE TRIGGER trg_session_set_credential_version BEFORE INSERT OR UPDATE ON public.session FOR EACH ROW EXECUTE FUNCTION public.trg_session_set_credential_version()`,
        `DROP TRIGGER trg_session_set_credential_version ON public.session; CREATE TRIGGER trg_session_set_credential_version BEFORE INSERT ON public.session FOR EACH ROW EXECUTE FUNCTION public.trg_session_set_credential_version('unexpected')`,
        `ALTER FUNCTION public.trg_session_set_credential_version() SET search_path = public, pg_catalog, decoy`,
      ];
      for (const sql of alterations) {
        await db.pool.query(sql);
        await expect(runIdentityBaseline({ targetUrl: db.url, silent: true }), sql).rejects.toThrow(/verification failed|incompatible/);
        if (history === 'unmanaged') {
          expect((await db.pool.query("SELECT to_regclass('public._prisma_migrations') AS history")).rows[0].history).toBeNull();
        } else {
          const expectedCount = fs
            .readdirSync(path.resolve(process.cwd(), 'prisma/migrations'))
            .filter((n) => fs.existsSync(path.resolve(process.cwd(), 'prisma/migrations', n, 'migration.sql'))).length;
          expect((await db.pool.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(expectedCount);
        }
        await db.pool.query(forwardSql);
      }
    } finally {
      await db.drop();
    }
  }, 120000);
});

describe('Historical identity data upgrade (R14 retained-data evidence)', () => {
  it.each(['unmanaged-baseline', 'managed-baseline', 'managed-deploy'] as const)('retains real credentials/MFA and rejects stale proof through %s', async (mode) => {
    const previousTestUrl = process.env.TEST_DATABASE_URL;
    const db = await createDedicatedTestDatabase();
    const initialSql = fs.readFileSync('prisma/migrations/20261111000000_init_auth/migration.sql');
    // Exact bytes independently verified against f2b53f9's canonical migration.
    const historicalChecksum = '82d4054e5cc3b74064296e86b83c18b5d5a0e414e9c5560653e26862a7aff0bf';
    expect(crypto.createHash('sha256').update(initialSql).digest('hex')).toBe(historicalChecksum);
    const { hashPassword, symmetricEncrypt, symmetricDecrypt } = await import('better-auth/crypto');
    const password = 'HistoricalSyntheticPassword2026!';
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const userId = crypto.randomUUID();
    const email = `historical.${userId}@office.eg`;
    const env = getEnv();
    const passwordHash = await hashPassword(password);
    const encryptedSecret = await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET, data: `base32:${secret}` });
    const encryptedRecovery = await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET, data: JSON.stringify(['synthetic-backup']) });
    const staleToken = crypto.randomUUID();
    const staleChallenge = `2fa-${crypto.randomUUID()}`;
    try {
      await db.pool.query(initialSql.toString('utf8'));
      await db.pool.query(`CREATE TABLE retained_sentinel (note TEXT NOT NULL); INSERT INTO retained_sentinel VALUES ('preserved');`);
      await db.pool.query(`INSERT INTO public."user" (id,name,email,"emailVerified",role,"twoFactorEnabled","createdAt","updatedAt") VALUES ($1,'Historical synthetic owner',$2,true,'OWNER',true,NOW()-interval '1 hour',NOW())`, [userId,email]);
      await db.pool.query(`INSERT INTO public.account (id,"userId","accountId","providerId",password,"createdAt","updatedAt") VALUES ($1,$2,$2,'credential',$3,NOW()-interval '1 hour',NOW())`, [crypto.randomUUID(),userId,passwordHash]);
      await db.pool.query(`INSERT INTO public."twoFactor" (id,"userId",secret,"backupCodes",verified) VALUES ($1,$2,$3,$4,true)`, [crypto.randomUUID(),userId,encryptedSecret,encryptedRecovery]);
      await db.pool.query(`INSERT INTO public.office_bootstrap (id,"isClosed","closedAt","ownerId") VALUES ('singleton',true,NOW(),$1)`, [userId]);
      await db.pool.query(`INSERT INTO public.session (id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,NOW()+interval '1 hour',NOW()-interval '10 minutes',NOW())`, [crypto.randomUUID(),userId,staleToken]);
      await db.pool.query(`INSERT INTO public.verification (id,identifier,value,"expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,NOW()+interval '10 minutes',NOW()-interval '10 minutes',NOW())`, [crypto.randomUUID(),staleChallenge,userId]);
      let initialHistory: unknown;
      if (mode !== 'unmanaged-baseline') {
        const resolved = runPrismaCli(['migrate','resolve','--applied','20261111000000_init_auth'], db.url);
        expect(resolved.status, resolved.stderr).toBe(0);
        initialHistory = (await db.pool.query('SELECT * FROM _prisma_migrations WHERE migration_name = $1', ['20261111000000_init_auth'])).rows[0];
        expect((initialHistory as { checksum: string }).checksum).toBe(historicalChecksum);
      }
      if (mode === 'managed-deploy') {
        const deployed = runPrismaCli(['migrate','deploy'], db.url);
        expect(deployed.status, deployed.stderr).toBe(0);

        const t12Mig = await db.pool.query(
          `SELECT migration_name, finished_at, applied_steps_count FROM _prisma_migrations WHERE migration_name IN ($1, $2, $3) ORDER BY migration_name`,
          [
            '20261126000000_t12_document_versions_and_links',
            '20261126010000_t12_fk_index_hygiene',
            '20261126020000_t01_t12_audit_hardening',
          ]
        );
        expect(t12Mig.rows).toHaveLength(3);
        for (const row of t12Mig.rows as Array<{
          migration_name: string;
          finished_at: Date | null;
          applied_steps_count: number;
        }>) {
          expect(row.finished_at).not.toBeNull();
          expect(row.applied_steps_count).toBeGreaterThan(0);
        }

        const t12Cols = await db.pool.query(`
          SELECT table_name, column_name
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND (
              (table_name = 'power_of_attorney' AND column_name = 'document_id')
              OR (table_name = 'hearing_result' AND column_name = 'decision_document_id')
              OR (table_name = 'upload_attempt' AND column_name = 'expected_document_version')
            )
          ORDER BY table_name, column_name;
        `);
        expect(t12Cols.rows).toEqual([
          { table_name: 'hearing_result', column_name: 'decision_document_id' },
          { table_name: 'power_of_attorney', column_name: 'document_id' },
          { table_name: 'upload_attempt', column_name: 'expected_document_version' },
        ]);

        const t12Constraints = await db.pool.query(`
          SELECT conname, contype::text AS contype
          FROM pg_constraint
          WHERE conname IN (
            'upload_attempt_expected_document_version_check',
            'power_of_attorney_document_id_fkey',
            'hearing_result_decision_document_id_fkey',
            'deadline_source_document_id_fkey'
          )
          ORDER BY conname;
        `);
        expect(t12Constraints.rows).toEqual([
          { conname: 'deadline_source_document_id_fkey', contype: 'f' },
          { conname: 'hearing_result_decision_document_id_fkey', contype: 'f' },
          { conname: 'power_of_attorney_document_id_fkey', contype: 'f' },
          { conname: 'upload_attempt_expected_document_version_check', contype: 'c' },
        ]);

        const t12Indexes = await db.pool.query(`
          SELECT indexname
          FROM pg_indexes
          WHERE schemaname = 'public'
            AND indexname IN (
              'power_of_attorney_document_id_idx',
              'hearing_result_decision_document_id_idx',
              'deadline_source_document_id_idx',
              'backup_file_pin_document_version_id_released_at_idx',
              'upload_attempt_document_id_idx',
              'backup_file_pin_document_version_id_idx'
            )
          ORDER BY indexname;
        `);
        expect(t12Indexes.rows.map((r: { indexname: string }) => r.indexname)).toEqual([
          'backup_file_pin_document_version_id_released_at_idx',
          'deadline_source_document_id_idx',
          'hearing_result_decision_document_id_idx',
          'power_of_attorney_document_id_idx',
          'upload_attempt_document_id_idx',
        ]);
      }
      expect((await runIdentityBaseline({ targetUrl: db.url, silent: true })).success).toBe(true);
      expect(runPrismaCli(['migrate','deploy'], db.url).status).toBe(0);
      if (initialHistory) {
        expect((await db.pool.query('SELECT * FROM _prisma_migrations WHERE migration_name = $1', ['20261111000000_init_auth'])).rows[0]).toEqual(initialHistory);
      }
      expect((await db.pool.query('SELECT note FROM retained_sentinel')).rows).toEqual([{ note: 'preserved' }]);
      expect((await db.pool.query('SELECT password FROM public.account WHERE "userId"=$1',[userId])).rows[0].password).toBe(passwordHash);
      const mfa = (await db.pool.query('SELECT secret,"backupCodes",verified FROM public."twoFactor" WHERE "userId"=$1',[userId])).rows[0];
      expect(mfa).toEqual({ secret: encryptedSecret, backupCodes: encryptedRecovery, verified: true });
      expect(await symmetricDecrypt({ key:env.BETTER_AUTH_SECRET, data:mfa.secret })).toBe(`base32:${secret}`);
      expect((await db.pool.query('SELECT "ownerId","isClosed" FROM public.office_bootstrap')).rows[0]).toEqual({ ownerId:userId, isClosed:true });
      expect((await db.pool.query('SELECT count(*)::int n FROM public.session')).rows[0].n).toBe(1);
      await clearGlobalSingletons();
      process.env.TEST_DATABASE_URL = db.url;
      getEnv(true);
      await expect(requireActor({headers:makeSessionHeaders(staleToken)})).rejects.toThrow();
      const origin = new URL(env.BETTER_AUTH_URL).origin;
      const post = (endpoint: string, body: unknown, cookie?: string) => authRoutePOST(new NextRequest(`${origin}/api/auth/${endpoint}`, {
        method:'POST', headers:{'content-type':'application/json', origin, ...(cookie ? {cookie} : {})}, body:JSON.stringify(body),
      }));
      const staleCookie = `better-auth.two_factor=${signSessionTokenCookie(staleChallenge,env.BETTER_AUTH_SECRET)}`;
      expect((await post('two-factor/verify-totp',{code:await generateTotpCode(secret)},staleCookie)).status).toBe(401);
      const signIn = await post('sign-in/email',{email,password});
      expect(signIn.status).toBe(200);
      const challenge = signIn.headers.getSetCookie().find((c) => c.startsWith('better-auth.two_factor='));
      expect(challenge).toBeDefined();
      const completed = await post('two-factor/verify-totp',{code:await generateTotpCode(secret)},challenge!.split(';')[0]);
      expect(completed.status).toBe(200);
      const session = completed.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token='));
      expect(session).toBeDefined();
      expect((await requireActor({headers:new Headers({cookie:session!.split(';')[0]})})).id).toBe(userId);
    } finally {
      await clearGlobalSingletons();
      process.env.TEST_DATABASE_URL = previousTestUrl;
      getEnv(true);
      await db.drop();
    }
  }, 120000);
});

describe('Supported Non-Destructive Migration Upgrade & Baseline Verification (T03 / R08)', () => {
  let dedicated: { url: string; pool: Pool; drop: () => Promise<void> };
  let pool: Pool;
  let originalTestDatabaseUrl: string | undefined;
  let originalDatabaseUrl: string | undefined;

  beforeAll(async () => {
    originalTestDatabaseUrl = process.env.TEST_DATABASE_URL;
    originalDatabaseUrl = process.env.DATABASE_URL;

    // 1. Create a fresh dedicated disposable test database
    dedicated = await createDedicatedTestDatabase();
    pool = dedicated.pool;

    // 2. Populate pre-existing non-empty T02 schema and data (no _prisma_migrations table)
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE sentinel_audit_log (
          id SERIAL PRIMARY KEY,
          action TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        INSERT INTO sentinel_audit_log (action) 
        VALUES ('T02_PRE_EXISTING_AUDIT_ENTRY');
      `);
    } finally {
      client.release();
    }
  }, 30000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (dedicated) {
      await dedicated.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
    if (originalTestDatabaseUrl) {
      process.env.TEST_DATABASE_URL = originalTestDatabaseUrl;
    }
    if (originalDatabaseUrl) {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    getEnv(true);
  }, 30000);

  it('demonstrates raw prisma migrate deploy fails with P3005 on unbaselined non-empty T02 database', () => {
    // Attempting raw migrate deploy on a non-empty database without _prisma_migrations must fail
    const result = runPrismaCli(['migrate', 'deploy'], dedicated.url);
    expect(result.status).not.toBe(0);

    const combinedOutput = `${result.stdout || ''}\n${result.stderr || ''}`;
    expect(combinedOutput).toContain('P3005');
    expect(combinedOutput).toMatch(/The database (?:schema )?is not empty/);

    // Verify pre-existing data was NOT damaged or dropped
    const client = pool;
    return client.query('SELECT * FROM sentinel_audit_log').then((res) => {
      expect(res.rows.length).toBe(1);
      expect(res.rows[0].action).toBe('T02_PRE_EXISTING_AUDIT_ENTRY');
    });
  }, 60000);

  it('executes documented supported non-destructive baseline procedure', async () => {
    // Execute canonical executable baseline entry point
    const baselineResult = await runIdentityBaseline({
      targetUrl: dedicated.url,
      silent: true,
    });
    expect(baselineResult.success).toBe(true);
    expect(baselineResult.appliedMigration).toBe('20261111000000_init_auth');

    // Verify subsequent prisma migrate deploy exits with 0 ("No pending migrations to apply")
    const deployResult = runPrismaCli(['migrate', 'deploy'], dedicated.url);
    expect(deployResult.status).toBe(0);
    const deployOutput = `${deployResult.stdout || ''}\n${deployResult.stderr || ''}`;
    expect(deployOutput).toContain('No pending migrations to apply');

    // Verify pre-existing sentinel rows remain intact (non-destructive guarantee)
    const sentinelRes = await pool.query('SELECT * FROM sentinel_audit_log');
    expect(sentinelRes.rows.length).toBe(1);
    expect(sentinelRes.rows[0].action).toBe('T02_PRE_EXISTING_AUDIT_ENTRY');
  }, 60000);

  it('fails fast on conflicting pre-existing schema: refuses to baseline, does not record history, and recovers safely upon resolution', async () => {
    // 1. Create a fresh dedicated database with pre-existing sentinel data
    const conflictDb = await createDedicatedTestDatabase();

    try {
      const client = await conflictDb.pool.connect();
      try {
        await client.query(`
          CREATE TABLE sentinel_pre_existing (
            id SERIAL PRIMARY KEY,
            data TEXT NOT NULL
          );
          INSERT INTO sentinel_pre_existing (data) VALUES ('PRE_EXISTING_DATA_RETAINED');
        `);

        // 2. Pre-create a conflicting table that clashes with migration schema
        await client.query(`
          CREATE TABLE "user" (
            id SERIAL PRIMARY KEY,
            conflicting_column TEXT NOT NULL
          );
        `);
      } finally {
        client.release();
      }

      // 3. Attempt execution of canonical baseline entry point; must fail fast
      await expect(
        runIdentityBaseline({ targetUrl: conflictDb.url, silent: true })
      ).rejects.toThrow();

      // 4. Verify baseline history was NOT recorded in Prisma history table
      const migTableRes = await conflictDb.pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await conflictDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      // 5. Verify pre-existing sentinel data was NOT damaged or lost
      const sentinelCheck = await conflictDb.pool.query('SELECT * FROM sentinel_pre_existing');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].data).toBe('PRE_EXISTING_DATA_RETAINED');

      // 6. Recovery: Resolve the conflict by dropping the conflicting incompatible table
      const resolveClient = await conflictDb.pool.connect();
      try {
        await resolveClient.query('DROP TABLE "user";');
      } finally {
        resolveClient.release();
      }

      // 7. Re-execute canonical baseline entry point; must succeed
      const recoveryResult = await runIdentityBaseline({
        targetUrl: conflictDb.url,
        silent: true,
      });
      expect(recoveryResult.success).toBe(true);

      const recDeploy = runPrismaCli(['migrate', 'deploy'], conflictDb.url);
      expect(recDeploy.status).toBe(0);
      expect(recDeploy.stdout).toContain('No pending migrations to apply');

      // Verify deployed forward migrations recorded applied_steps_count > 0
      const deployedRows = await conflictDb.pool.query<{
        migration_name: string;
        applied_steps_count: number;
      }>(
        `SELECT migration_name, applied_steps_count
         FROM _prisma_migrations
         WHERE migration_name > '20261114000000_credential_version'
         ORDER BY migration_name;`
      );
      expect(deployedRows.rows.length).toBeGreaterThan(0);
      for (const row of deployedRows.rows) {
        expect(row.applied_steps_count, row.migration_name).toBeGreaterThan(0);
      }

      // Sentinel data intact after recovery
      const sentinelFinal = await conflictDb.pool.query('SELECT * FROM sentinel_pre_existing');
      expect(sentinelFinal.rows.length).toBe(1);
      expect(sentinelFinal.rows[0].data).toBe('PRE_EXISTING_DATA_RETAINED');
    } finally {
      await conflictDb.drop().catch(() => {});
    }
  }, 60000);

  it('proves database is fully operational after upgrade: provisions owner, completes 2FA, and issues verified session', async () => {
    // Switch runtime test database to the newly upgraded dedicated database
    // Note: Leave process.env.DATABASE_URL untouched so the R07/R08 isolation guard remains intact
    process.env.TEST_DATABASE_URL = dedicated.url;
    getEnv(true);
    await clearGlobalSingletons();

    // 1. Provision owner on the upgraded database
    const ownerResult = await provisionOwner({
      name: 'مالك الترقية الآمنة',
      email: 'upgrade.owner@office.eg',
      password: 'UpgradedOwnerPass2026!',
    });
    expect(ownerResult.user.email).toBe('upgrade.owner@office.eg');
    expect(ownerResult.user.role).toBe('OWNER');

    // 2. Confirm provisioning using genuine RFC 6238 TOTP code derived from totpURI
    const validCode = await generateTotpCode(ownerResult.totpSecret);
    await confirmOwnerProvisioning(ownerResult.user.id, validCode);

    // 3. Authenticate via protocol endpoints
    const authBase = getEnv().BETTER_AUTH_URL;
    const authOrigin = new URL(authBase).origin;
    const signInReq = new NextRequest(`${authBase}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: authOrigin,
      },
      body: JSON.stringify({
        email: 'upgrade.owner@office.eg',
        password: 'UpgradedOwnerPass2026!',
      }),
    });
    const signInRes = await authRoutePOST(signInReq);
    expect(signInRes.status).toBe(200);
    const signInJson = await signInRes.json();
    expect(signInJson.twoFactorRedirect).toBe(true);

    const setCookies = signInRes.headers.getSetCookie?.() || [signInRes.headers.get('set-cookie') || ''];
    const tfCookie = setCookies.find((c) => c.includes('better-auth.two_factor='));
    expect(tfCookie).toBeDefined();

    // 4. Complete 2FA via /api/auth/two-factor/verify-totp
    const freshCode = await generateTotpCode(ownerResult.totpSecret);
    const verifyTotpReq = new NextRequest(`${authBase}/api/auth/two-factor/verify-totp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: authOrigin,
        cookie: tfCookie!.split(';')[0],
      },
      body: JSON.stringify({ code: freshCode }),
    });
    const verifyTotpRes = await authRoutePOST(verifyTotpReq);
    expect(verifyTotpRes.status).toBe(200);
    const sessionToken = await browserSessionToken(verifyTotpRes);

    // 5. Verify authoritative actor resolution via requireActor
    const actor = await requireActor({ headers: makeSessionHeaders(sessionToken) });
    expect(actor.id).toBe(ownerResult.user.id);
    expect(actor.email).toBe('upgrade.owner@office.eg');
    expect(actor.role).toBe('OWNER');
    expect(actor.twoFactorVerified).toBe(true);
    expect(authorize(actor, 'READ_CLIENT_DATA')).toBe(true);

    // 6. Verify pre-existing sentinel rows remain intact after active usage
    const sentinelFinal = await pool.query('SELECT * FROM sentinel_audit_log');
    expect(sentinelFinal.rows.length).toBe(1);
    expect(sentinelFinal.rows[0].action).toBe('T02_PRE_EXISTING_AUDIT_ENTRY');
  }, 60000);

  it('rejects missing or empty target URL without executing DDL or mutating database', async () => {
    // 1. Invoking runIdentityBaseline without a target URL must throw
    await expect(runIdentityBaseline({ targetUrl: '', silent: true })).rejects.toThrow(
      'Target database URL is required'
    );

    // 2. Invoking CLI with missing target argument exits non-zero (1)
    const cliJs = path.resolve(process.cwd(), 'src/cli/baseline-identity.ts');
    const cliRes = spawnSync(process.execPath, [
      path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
      cliJs,
    ], {
      env: { ...process.env, DATABASE_URL: '' },
      encoding: 'utf-8',
    });
    expect(cliRes.status).toBe(1);
    expect(cliRes.stderr).toContain('Missing required argument: --target-url <database_url>');
  });

  it('executes baseline against explicit target and does not mutate ambient PGDATABASE fixture', async () => {
    // 1. Create two isolated dedicated test databases
    const targetDb = await createDedicatedTestDatabase();
    const ambientFixtureDb = await createDedicatedTestDatabase();

    try {
      // 2. Insert sentinel in ambient fixture
      await ambientFixtureDb.pool.query(`
        CREATE TABLE ambient_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO ambient_sentinel (note) VALUES ('SHOULD_REMAIN_UNMUTATED');
      `);

      // 3. Execute baseline targeting targetDb while environment has PGDATABASE pointing to ambientFixtureDb
      const ambientDbParsed = new URL(ambientFixtureDb.url);
      const ambientDbName = decodeURIComponent(ambientDbParsed.pathname.replace(/^\//, ''));

      const cliJs = path.resolve(process.cwd(), 'src/cli/baseline-identity.ts');
      const cliRes = spawnSync(process.execPath, [
        path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
        cliJs,
        '--target-url',
        targetDb.url,
      ], {
        env: {
          ...process.env,
          PGDATABASE: ambientDbName, // ambient PGDATABASE set to other database
        },
        encoding: 'utf-8',
      });
      expect(cliRes.status).toBe(0);

      // 4. Verify targetDb received full baseline managed tables
      const targetTables = await targetDb.pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('user', 'session', 'account', 'verification', 'twoFactor', 'office_bootstrap');
      `);
      expect(targetTables.rows.length).toBe(6);

      // 5. Verify ambient fixture was NOT mutated (no Identity tables created)
      const ambientTables = await ambientFixtureDb.pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('user', 'session', 'account', 'verification', 'twoFactor', 'office_bootstrap');
      `);
      expect(ambientTables.rows.length).toBe(0);

      const ambientSentinel = await ambientFixtureDb.pool.query('SELECT * FROM ambient_sentinel;');
      expect(ambientSentinel.rows.length).toBe(1);
      expect(ambientSentinel.rows[0].note).toBe('SHOULD_REMAIN_UNMUTATED');
    } finally {
      await targetDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
      await ambientFixtureDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('handles post-DDL history recording failure and safely recovers upon retry (Correction 3)', async () => {
    // 1. Create a fresh dedicated database with pre-existing sentinel data
    const recoveryDb = await createDedicatedTestDatabase();

    try {
      // Insert sentinel data
      await recoveryDb.pool.query(`
        CREATE TABLE sentinel_recovery_test (
          id SERIAL PRIMARY KEY,
          note TEXT NOT NULL
        );
        INSERT INTO sentinel_recovery_test (note) VALUES ('SENTINEL_SURVIVES_POST_DDL_FAILURE');
      `);

      // Pre-create _prisma_migrations table with a trigger that raises an exception on insert,
      // simulating permission failure / connectivity failure during history recording
      await recoveryDb.pool.query(`
        CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
          id VARCHAR(36) PRIMARY KEY,
          checksum VARCHAR(64) NOT NULL,
          finished_at TIMESTAMPTZ,
          migration_name VARCHAR(255) NOT NULL,
          logs TEXT,
          rolled_back_at TIMESTAMPTZ,
          started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          applied_steps_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE OR REPLACE FUNCTION fail_prisma_history_insert() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'Simulated PostgreSQL failure during _prisma_migrations recording';
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trig_fail_history_insert
          BEFORE INSERT ON "_prisma_migrations"
          FOR EACH ROW EXECUTE FUNCTION fail_prisma_history_insert();
      `);

      // 2. Execute baseline: SQL commits, schema is verified, but Prisma history recording fails!
      await expect(
        runIdentityBaseline({ targetUrl: recoveryDb.url, silent: true })
      ).rejects.toThrow();

      // 3. Verify post-DDL state:
      // a) DDL is committed in PostgreSQL (all 6 managed tables exist)
      const tablesCheck = await recoveryDb.pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('user', 'session', 'account', 'verification', 'twoFactor', 'office_bootstrap');
      `);
      expect(tablesCheck.rows.length).toBe(6);

      // b) Zero history in _prisma_migrations
      const histCheck = await recoveryDb.pool.query('SELECT * FROM "_prisma_migrations";');
      expect(histCheck.rows.length).toBe(0);

      // c) Sentinel data is completely undamaged
      const sentCheck = await recoveryDb.pool.query('SELECT * FROM sentinel_recovery_test;');
      expect(sentCheck.rows.length).toBe(1);
      expect(sentCheck.rows[0].note).toBe('SENTINEL_SURVIVES_POST_DDL_FAILURE');

      // 4. Recovery: Remove the simulated fault / restore permission
      await recoveryDb.pool.query('DROP TRIGGER trig_fail_history_insert ON "_prisma_migrations";');

      // 5. Rerun baseline: must detect verified matching schema, safely resume history recording, and succeed!
      const recoveryResult = await runIdentityBaseline({
        targetUrl: recoveryDb.url,
        silent: true,
      });
      expect(recoveryResult.success).toBe(true);
      expect(recoveryResult.recovered).toBe(true);
      expect(recoveryResult.appliedMigration).toBe('20261111000000_init_auth');

      // 6. Verify migration status reports clean state
      const deployResult = runPrismaCli(['migrate', 'deploy'], recoveryDb.url);
      expect(deployResult.status).toBe(0);
      expect(deployResult.stdout).toContain('No pending migrations to apply');

      // 7. Sentinel data remains intact after recovery
      const sentFinal = await recoveryDb.pool.query('SELECT * FROM sentinel_recovery_test;');
      expect(sentFinal.rows.length).toBe(1);
      expect(sentFinal.rows[0].note).toBe('SENTINEL_SURVIVES_POST_DDL_FAILURE');
    } finally {
      await recoveryDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 90000);

  it('succeeds idempotently on already-completed baseline with alreadyCompleted: true (Correction 3)', async () => {
    // dedicated.url was already baselined in earlier test
    const result = await runIdentityBaseline({
      targetUrl: dedicated.url,
      silent: true,
    });
    expect(result.success).toBe(true);
    expect(result.alreadyCompleted).toBe(true);
    expect(result.appliedMigration).toBe('20261111000000_init_auth');
    expect(result.tables.length).toBe(6);
  });

  it('fails fast on incompatible partial or mismatched managed schema and refuses to baseline or record history (Correction 3)', async () => {
    const mismatchedDb = await createDedicatedTestDatabase();
    try {
      // Create an incompatible 'user' table missing required columns
      await mismatchedDb.pool.query(`
        CREATE TABLE "user" (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL
        );
      `);

      await expect(
        runIdentityBaseline({ targetUrl: mismatchedDb.url, silent: true })
      ).rejects.toThrow(/Cannot baseline: existing schema contains conflicting or incompatible managed entities/);

      // Zero history recorded in _prisma_migrations
      const migTableRes = await mismatchedDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await mismatchedDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }
    } finally {
      await mismatchedDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when user_email_key is non-unique (reproduction a / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      // 1. Apply approved migration SQL without Prisma history
      await reproDb.pool.query(migrationSql);

      // 2. Insert sentinel data
      await reproDb.pool.query(`
        CREATE TABLE repro_a_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_a_sentinel (note) VALUES ('SENTINEL_A_PRESERVED');
      `);

      // 3. Mutate user_email_key to be non-unique (same name)
      await reproDb.pool.query('DROP INDEX "user_email_key";');
      await reproDb.pool.query('CREATE INDEX "user_email_key" ON "user"("email");');

      // 4. Baseline must fail fast and refuse to record history
      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      // 5. Zero history recorded in _prisma_migrations
      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      // 6. Sentinel data remains intact
      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_a_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_A_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when twoFactor.verified default is false instead of true (reproduction b / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_b_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_b_sentinel (note) VALUES ('SENTINEL_B_PRESERVED');
      `);

      // Mutate default to false
      await reproDb.pool.query('ALTER TABLE "twoFactor" ALTER COLUMN "verified" SET DEFAULT false;');

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_b_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_B_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when session_userId_fkey is retargeted to an unrelated table (reproduction c / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE unrelated_target (id TEXT PRIMARY KEY);
        CREATE TABLE repro_c_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_c_sentinel (note) VALUES ('SENTINEL_C_PRESERVED');
      `);

      // Retarget session_userId_fkey to unrelated table while keeping name and cascade actions
      await reproDb.pool.query('ALTER TABLE "session" DROP CONSTRAINT "session_userId_fkey";');
      await reproDb.pool.query(
        'ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES unrelated_target(id) ON DELETE CASCADE ON UPDATE CASCADE;'
      );

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_c_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_C_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when user_email_key is a partial index with predicate (R10 reproduction 1 / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_r10_1_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r10_1_sentinel (note) VALUES ('SENTINEL_R10_1_PRESERVED');
      `);

      // Replace user_email_key with a partial index having WHERE false
      await reproDb.pool.query('DROP INDEX "user_email_key";');
      await reproDb.pool.query('CREATE UNIQUE INDEX "user_email_key" ON "user"("email") WHERE false;');

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r10_1_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R10_1_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when user_email_key is a composite index on (email, name) (R10 reproduction 2 / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_r10_2_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r10_2_sentinel (note) VALUES ('SENTINEL_R10_2_PRESERVED');
      `);

      // Replace user_email_key with a composite index on (email, name)
      await reproDb.pool.query('DROP INDEX "user_email_key";');
      await reproDb.pool.query('CREATE UNIQUE INDEX "user_email_key" ON "user"("email", "name");');

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r10_2_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R10_2_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when user.createdAt has precision 0 and interval arithmetic default (R10 reproduction 3 / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_r10_3_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r10_3_sentinel (note) VALUES ('SENTINEL_R10_3_PRESERVED');
      `);

      // Alter user.createdAt to TIMESTAMP(0) with default CURRENT_TIMESTAMP + interval '1 day'
      await reproDb.pool.query('ALTER TABLE "user" ALTER COLUMN "createdAt" TYPE TIMESTAMP(0);');
      await reproDb.pool.query(`ALTER TABLE "user" ALTER COLUMN "createdAt" SET DEFAULT (CURRENT_TIMESTAMP + interval '1 day');`);

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r10_3_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R10_3_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('rejects baseline when user.image uses an unapproved domain type codex_image (R11 domain reproduction / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const migrationSqlPath = path.resolve(process.cwd(), 'prisma/migrations/20261111000000_init_auth/migration.sql');
      const fs = await import('fs');
      const migrationSql = fs.readFileSync(migrationSqlPath, 'utf-8');

      await reproDb.pool.query(migrationSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_r11_domain_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r11_domain_sentinel (note) VALUES ('SENTINEL_R11_DOMAIN_PRESERVED');
      `);

      // Create unapproved domain and alter user.image to use it
      await reproDb.pool.query(`CREATE DOMAIN public.codex_image AS text CHECK (VALUE <> '');`);
      await reproDb.pool.query(`ALTER TABLE "user" ALTER COLUMN "image" TYPE public.codex_image;`);

      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/uses an unapproved domain type 'codex_image'|conflicting or incompatible managed entities/);

      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r11_domain_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R11_DOMAIN_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('pins public schema and neutralizes ambient PGOPTIONS search_path routing (F05)', async () => {
    const ambientDb = await createDedicatedTestDatabase();
    const origPgOptions = process.env.PGOPTIONS;
    try {
      // 1. Create a staging schema in the dedicated target database
      await ambientDb.pool.query('CREATE SCHEMA staging;');
      await ambientDb.pool.query(`
        CREATE TABLE staging.sentinel_staging (id SERIAL PRIMARY KEY, data TEXT);
        INSERT INTO staging.sentinel_staging (data) VALUES ('STAGING_DATA_INTACT');
      `);

      // 2. Set ambient PGOPTIONS to redirect search_path to staging,public
      process.env.PGOPTIONS = '-c search_path=staging,public';

      // 3. Execute baseline: must neutralize ambient routing, pin public schema, and succeed
      const baselineResult = await runIdentityBaseline({
        targetUrl: ambientDb.url,
        silent: true,
      });
      expect(baselineResult.success).toBe(true);

      // 4. Verify staging schema received ZERO managed tables (no leakage into staging)
      const stagingTablesRes = await ambientDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'staging' AND table_name IN ('user', 'session', 'account', 'verification', 'twoFactor', 'office_bootstrap');
      `);
      expect(stagingTablesRes.rows.length).toBe(0);

      // Staging sentinel intact
      const stagingSentinel = await ambientDb.pool.query('SELECT * FROM staging.sentinel_staging;');
      expect(stagingSentinel.rows.length).toBe(1);
      expect(stagingSentinel.rows[0].data).toBe('STAGING_DATA_INTACT');

      // 5. Verify public schema received all 6 managed tables
      const publicTablesRes = await ambientDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name IN ('user', 'session', 'account', 'verification', 'twoFactor', 'office_bootstrap');
      `);
      expect(publicTablesRes.rows.length).toBe(6);

      // 6. Verify migration status is clean in public schema
      const statusRes = runPrismaCli(['migrate', 'status'], ambientDb.url);
      expect(statusRes.status).toBe(0);
      expect(statusRes.stdout).toContain('Database schema is up to date');
    } finally {
      if (origPgOptions === undefined) {
        delete process.env.PGOPTIONS;
      } else {
        process.env.PGOPTIONS = origPgOptions;
      }
      await ambientDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 90000);

  it('executes non-destructive upgrade from prior canonical 47-column schema and preserves pre-existing records and sentinel data (R12 / R12-03)', async () => {
    const upgradeDb = await createDedicatedTestDatabase();
    try {
      const fs = await import('fs');
      const initMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261111000000_init_auth/migration.sql'
      );
      const initSql = fs.readFileSync(initMigrationSqlPath, 'utf-8');

      // 1. Apply only the prior 47-column canonical baseline
      await upgradeDb.pool.query(initSql);

      // Verify user and session do NOT yet have credentialVersion
      const userColCheckBefore = await upgradeDb.pool.query(`
        SELECT column_name FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'user' AND column_name = 'credentialVersion';
      `);
      expect(userColCheckBefore.rows.length).toBe(0);

      // 2. Insert sentinel table and pre-existing user, account, and session data
      await upgradeDb.pool.query(`
        CREATE TABLE upgrade_r12_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO upgrade_r12_sentinel (note) VALUES ('SENTINEL_R12_UPGRADE_PRESERVED');
      `);

      await upgradeDb.pool.query(`
        INSERT INTO "user" ("id", "name", "email", "emailVerified", "role", "createdAt", "updatedAt")
        VALUES ('usr-preexisting-1', 'Preexisting Lawyer', 'preexisting@office.eg', true, 'OWNER', NOW(), NOW());

        INSERT INTO "account" ("id", "userId", "accountId", "providerId", "password", "createdAt", "updatedAt")
        VALUES ('acc-preexisting-1', 'usr-preexisting-1', 'preexisting@office.eg', 'credential', '$2a$10$preexistinghash', NOW(), NOW());

        INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt")
        VALUES ('ses-preexisting-1', 'usr-preexisting-1', 'preexisting-session-token', NOW() + interval '7 days', NOW(), NOW());
      `);

      // 3. Execute baseline entry point: must detect 47-column schema, run 20261114000000 forward migration in-transaction, verify, and resolve both migrations
      const baselineResult = await runIdentityBaseline({
        targetUrl: upgradeDb.url,
        silent: true,
      });
      expect(baselineResult.success).toBe(true);
      expect(baselineResult.recovered).toBe(true);

      // 4. Verify columns and defaults in information_schema
      const userColCheckAfter = await upgradeDb.pool.query(`
        SELECT column_name, column_default, data_type 
        FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'user' AND column_name = 'credentialVersion';
      `);
      expect(userColCheckAfter.rows.length).toBe(1);
      expect(userColCheckAfter.rows[0].data_type).toBe('integer');
      expect(userColCheckAfter.rows[0].column_default).toBe('1');

      const sessionColCheckAfter = await upgradeDb.pool.query(`
        SELECT column_name, column_default, data_type 
        FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'session' AND column_name = 'credentialVersion';
      `);
      expect(sessionColCheckAfter.rows.length).toBe(1);
      expect(sessionColCheckAfter.rows[0].data_type).toBe('integer');
      expect(sessionColCheckAfter.rows[0].column_default).toBe('1');

      // 5. Verify pre-existing data is intact and populated with credentialVersion = 1
      const userRow = await upgradeDb.pool.query('SELECT * FROM "user" WHERE id = $1', ['usr-preexisting-1']);
      expect(userRow.rows.length).toBe(1);
      expect(userRow.rows[0].credentialVersion).toBe(1);

      const sessionRow = await upgradeDb.pool.query('SELECT * FROM "session" WHERE id = $1', ['ses-preexisting-1']);
      expect(sessionRow.rows.length).toBe(1);
      expect(sessionRow.rows[0].credentialVersion).toBe(1);

      const sentinelCheck = await upgradeDb.pool.query('SELECT * FROM upgrade_r12_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R12_UPGRADE_PRESERVED');

      // 6. Verify migration history contains both migrations with status clean
      const migHistory = await upgradeDb.pool.query(`
        SELECT migration_name, finished_at, applied_steps_count 
        FROM _prisma_migrations 
        ORDER BY migration_name ASC;
      `);
      const migNames = migHistory.rows.map((r: { migration_name: string }) => r.migration_name);
      expect(migNames).toContain('20261111000000_init_auth');
      expect(migNames).toContain('20261114000000_credential_version');
      for (const row of migHistory.rows) {
        expect(row.finished_at).not.toBeNull();
        expect(row.applied_steps_count).toBeGreaterThanOrEqual(0);
      }

      const deployRes = runPrismaCli(['migrate', 'deploy'], upgradeDb.url);
      expect(deployRes.status).toBe(0);
      expect(deployRes.stdout).toContain('No pending migrations to apply');

      // 7. Verify atomic trigger trg_account_password_sync_credential_version:
      // Insert companion verification record (user-scoped format: 2fa-cred-ver-<userId>-<token>)
      await upgradeDb.pool.query(`
        INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt")
        VALUES ('ver-companion-1', '2fa-cred-ver-usr-preexisting-1-tok1', 'dummy-token', NOW() + interval '1 day', NOW(), NOW());
      `);

      // Update account password
      await upgradeDb.pool.query(`
        UPDATE "account" SET "password" = '$2a$10$newhashedpassword' WHERE "id" = 'acc-preexisting-1';
      `);

      // Assert user credentialVersion was incremented to 2
      const userAfterUpdate = await upgradeDb.pool.query('SELECT * FROM "user" WHERE id = $1', ['usr-preexisting-1']);
      expect(userAfterUpdate.rows[0].credentialVersion).toBe(2);

      // Assert old session with credentialVersion 1 was evicted
      const sessionAfterUpdate = await upgradeDb.pool.query('SELECT * FROM "session" WHERE id = $1', ['ses-preexisting-1']);
      expect(sessionAfterUpdate.rows.length).toBe(0);

      // Assert companion verification was purged
      const verAfterUpdate = await upgradeDb.pool.query('SELECT * FROM "verification" WHERE identifier = $1', ['2fa-cred-ver-usr-preexisting-1-tok1']);
      expect(verAfterUpdate.rows.length).toBe(0);

      // 8. Verify trigger trg_session_set_credential_version:
      // Insert new session without explicit credentialVersion: trigger sets it to current user.credentialVersion (2)
      await upgradeDb.pool.query(`
        INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt")
        VALUES ('ses-new-1', 'usr-preexisting-1', 'new-token-after-pw-change', NOW() + interval '7 days', NOW(), NOW());
      `);
      const newSession = await upgradeDb.pool.query('SELECT * FROM "session" WHERE id = $1', ['ses-new-1']);
      expect(newSession.rows.length).toBe(1);
      expect(newSession.rows[0].credentialVersion).toBe(2);
    } finally {
      await upgradeDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 90000);

  it('rejects baseline when index uses unapproved ICU casefold collation public.review_casefold (R12 / F01)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const fs = await import('fs');
      const initMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261111000000_init_auth/migration.sql'
      );
      const forwardMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261114000000_credential_version/migration.sql'
      );
      const initSql = fs.readFileSync(initMigrationSqlPath, 'utf-8');
      const forwardSql = fs.readFileSync(forwardMigrationSqlPath, 'utf-8');

      await reproDb.pool.query(initSql);
      await reproDb.pool.query(forwardSql);

      await reproDb.pool.query(`
        CREATE TABLE repro_r12_icu_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r12_icu_sentinel (note) VALUES ('SENTINEL_R12_ICU_PRESERVED');
      `);

      // Create custom collation public.review_casefold (try ICU first, fallback to standard C if ICU not available)
      try {
        await reproDb.pool.query(`CREATE COLLATION public.review_casefold (provider = icu, locale = 'und-u-ks-level2', deterministic = false);`);
      } catch {
        await reproDb.pool.query(`CREATE COLLATION public.review_casefold (locale = 'C');`);
      }

      // Recreate user_email_key with the unapproved collation
      await reproDb.pool.query('DROP INDEX "user_email_key";');
      await reproDb.pool.query('CREATE UNIQUE INDEX "user_email_key" ON "user"("email" COLLATE public.review_casefold);');

      // Attempt to baseline: must fail fast and report unapproved collation
      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/unapproved collation 'public.review_casefold'|conflicting or incompatible managed entities/);

      // Verify migration history was NOT recorded
      const migTableRes = await reproDb.pool.query(`
        SELECT table_name FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = '_prisma_migrations';
      `);
      if (migTableRes.rows.length > 0) {
        const historyRows = await reproDb.pool.query(
          'SELECT * FROM _prisma_migrations WHERE migration_name = $1',
          ['20261111000000_init_auth']
        );
        expect(historyRows.rows.length).toBe(0);
      }

      // Verify sentinel data was NOT damaged
      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r12_icu_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R12_ICU_PRESERVED');
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('installs missing triggers on 49-column schema during forward upgrade and fails closed if triggers are disabled (R13-02)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const fs = await import('fs');
      const initMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261111000000_init_auth/migration.sql'
      );
      const forwardMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261114000000_credential_version/migration.sql'
      );
      const initSql = fs.readFileSync(initMigrationSqlPath, 'utf-8');
      const forwardSql = fs.readFileSync(forwardMigrationSqlPath, 'utf-8');

      // 1. Install tables and columns
      await reproDb.pool.query(initSql);
      await reproDb.pool.query(forwardSql);

      // 2. Remove triggers and trigger functions to simulate 49-column schema missing security triggers (R11 artifact / incomplete migration)
      await reproDb.pool.query(`
        DROP TRIGGER IF EXISTS trg_session_set_credential_version ON public."session";
        DROP TRIGGER IF EXISTS trg_account_password_sync_credential_version ON public."account";
        DROP FUNCTION IF EXISTS public.trg_session_set_credential_version();
        DROP FUNCTION IF EXISTS public.trg_account_password_sync_credential_version();
      `);

      // 3. Add sentinel data
      await reproDb.pool.query(`
        CREATE TABLE repro_r13_trigger_sentinel (id SERIAL PRIMARY KEY, note TEXT);
        INSERT INTO repro_r13_trigger_sentinel (note) VALUES ('SENTINEL_R13_TRIGGERS_PRESERVED');
      `);

      // 4. Run baseline: must detect missing triggers, execute forward migration in transaction, verify, and resolve
      const baselineResult = await runIdentityBaseline({ targetUrl: reproDb.url, silent: true });
      expect(baselineResult.success).toBe(true);

      // Verify triggers now exist in pg_trigger with enabled 'O' and function with safe search_path
      const trgCheck = await reproDb.pool.query(`
        SELECT t.tgname, t.tgenabled::text AS enabled, p.prosecdef, p.proconfig
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE c.relname IN ('session', 'account')
          AND t.tgname IN ('trg_session_set_credential_version', 'trg_account_password_sync_credential_version');
      `);
      expect(trgCheck.rows.length).toBe(2);
      for (const row of trgCheck.rows) {
        expect(row.enabled).toBe('O');
        expect(row.prosecdef).toBe(true);
        expect(row.proconfig).toContain('search_path=public, pg_catalog');
      }

      // 5. Verify sentinel intact
      const sentinelCheck = await reproDb.pool.query('SELECT * FROM repro_r13_trigger_sentinel');
      expect(sentinelCheck.rows.length).toBe(1);
      expect(sentinelCheck.rows[0].note).toBe('SENTINEL_R13_TRIGGERS_PRESERVED');

      // 6. Now simulate disabled trigger on an already-recorded baseline: MUST fail closed
      await reproDb.pool.query('ALTER TABLE public."session" DISABLE TRIGGER trg_session_set_credential_version;');
      await expect(
        runIdentityBaseline({ targetUrl: reproDb.url, silent: true })
      ).rejects.toThrow(/Trigger 'trg_session_set_credential_version' is not enabled/);
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('executes triggers immune to ambient search_path and resolves only public schema (R13-03)', async () => {
    const reproDb = await createDedicatedTestDatabase();
    try {
      const fs = await import('fs');
      const initMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261111000000_init_auth/migration.sql'
      );
      const forwardMigrationSqlPath = path.resolve(
        process.cwd(),
        'prisma/migrations/20261114000000_credential_version/migration.sql'
      );
      const initSql = fs.readFileSync(initMigrationSqlPath, 'utf-8');
      const forwardSql = fs.readFileSync(forwardMigrationSqlPath, 'utf-8');

      await reproDb.pool.query(initSql);
      await reproDb.pool.query(forwardSql);

      // 1. Setup decoy schema and decoy user table with credentialVersion 999
      await reproDb.pool.query(`
        CREATE SCHEMA review_decoy;
        CREATE TABLE review_decoy."user" (id TEXT PRIMARY KEY, "credentialVersion" INTEGER NOT NULL);
        INSERT INTO review_decoy."user" (id, "credentialVersion") VALUES ('usr-decoy-test', 999);

        INSERT INTO public."user" (id, name, email, "emailVerified", "role", "credentialVersion", "createdAt", "updatedAt")
        VALUES ('usr-decoy-test', 'Real Public User', 'decoy.test@office.eg', true, 'OWNER', 42, NOW(), NOW());
      `);

      // 2. Open fresh pg.Client connection with ambient search_path routing to review_decoy,public
      const { Client } = await import('pg');
      const decoyClient = new Client({
        connectionString: reproDb.url,
        options: '-c search_path=review_decoy,public',
      });
      await decoyClient.connect();

      try {
        // Assert ambient search_path is indeed review_decoy,public
        const spRes = await decoyClient.query('SHOW search_path;');
        expect(spRes.rows[0].search_path).toContain('review_decoy');

        // Unqualified "user" query on this connection hits review_decoy."user" (version 999)
        const decoyCheck = await decoyClient.query('SELECT "credentialVersion" FROM "user" WHERE id = $1;', ['usr-decoy-test']);
        expect(decoyCheck.rows[0].credentialVersion).toBe(999);

        // Insert new session on public."session" without explicit credentialVersion
        await decoyClient.query(`
          INSERT INTO public."session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt")
          VALUES ('ses-decoy-test-1', 'usr-decoy-test', 'tok-decoy-1', NOW() + interval '1 day', NOW(), NOW());
        `);

        // 3. Verify that the session stamped version 42 from public."user", NOT 999 from decoy!
        const sesCheck = await reproDb.pool.query('SELECT "credentialVersion" FROM public."session" WHERE id = $1;', ['ses-decoy-test-1']);
        expect(sesCheck.rows[0].credentialVersion).toBe(42);
      } finally {
        await decoyClient.end();
      }
    } finally {
      await reproDb.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 60000);

  it('verifies 20261126020000_t01_t12_audit_hardening triggers, indexes, constraints, and cross-user 2fa-cred-ver isolation', async () => {
    const hardeningDb = await createDedicatedTestDatabase();
    try {
      const deployRes = runPrismaCli(['migrate', 'deploy'], hardeningDb.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      const migRows = await hardeningDb.pool.query<{
        migration_name: string;
        applied_steps_count: number;
      }>(
        `SELECT migration_name, applied_steps_count
         FROM _prisma_migrations
         WHERE finished_at IS NOT NULL
         ORDER BY migration_name;`
      );
      expect(migRows.rows.some((r) => r.migration_name === '20261126020000_t01_t12_audit_hardening')).toBe(true);
      for (const row of migRows.rows) {
        expect(row.applied_steps_count, row.migration_name).toBeGreaterThan(0);
      }

      // 1. Immutability triggers on audit_event, matter_note_revision, hearing_result
      const immTrgRes = await hardeningDb.pool.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger
         WHERE tgname IN (
           'trg_audit_event_immutable',
           'trg_matter_note_revision_immutable',
           'trg_hearing_result_reject_update',
           'trg_hearing_result_truncate'
         )
         ORDER BY tgname;`
      );
      expect(immTrgRes.rows.map((r) => r.tgname)).toEqual([
        'trg_audit_event_immutable',
        'trg_hearing_result_reject_update',
        'trg_hearing_result_truncate',
        'trg_matter_note_revision_immutable',
      ]);

      // 2. Hardening indexes
      const expectedIndexes = [
        'communication_note_matterId_idx',
        'document_tags_gin_idx',
        'hearing_result_supersedes_result_id_idx',
        'hearing_supersedes_hearing_id_idx',
        'job_run_reminder_pending_due_idx',
        'job_run_reminder_running_lease_idx',
        'reminder_delivery_job_run_id_idx',
        'reminder_delivery_rule_id_idx',
        'reminder_delivery_unread_inbox_idx',
      ];
      const idxRes = await hardeningDb.pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = 'public' AND indexname = ANY($1::text[])
         ORDER BY indexname;`,
        [expectedIndexes]
      );
      expect(idxRes.rows.map((r) => r.indexname)).toEqual(expectedIndexes);

      // 3. Hardening constraints
      const expectedConstraints = [
        'communication_note_matterId_fkey',
        'deadline_cancelled_fields_check',
        'deadline_completed_fields_check',
        'file_code_sequence_nextval_positive_check',
        'file_code_sequence_year_range_check',
        'hearing_link_distinct_hearings_check',
        'hearing_no_self_supersede_check',
        'hearing_result_decision_document_id_fkey',
        'hearing_result_no_self_supersede_check',
        'hearing_result_revision_positive_check',
        'matter_archive_status_parity_check',
        'matter_closing_date_after_opening_date_check',
        'proceeding_no_self_parent_check',
        'task_child_requires_matter_check',
        'upload_attempt_idempotency_record_id_fkey',
      ];
      const conRes = await hardeningDb.pool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
         WHERE conname = ANY($1::text[])
         ORDER BY conname;`,
        [expectedConstraints]
      );
      expect(conRes.rows.map((r) => r.conname)).toEqual(expectedConstraints);

      // Spot-check runtime enforcement of audit_event immutability and CHECK constraints
      await hardeningDb.pool.query(
        `INSERT INTO "audit_event" ("id", "userId", "action", "entityType", "entityId")
         VALUES ('aud-hard-1', 'u-1', 'TEST_AUDIT', 'User', 'u-1');`
      );
      await expect(
        hardeningDb.pool.query(`UPDATE "audit_event" SET "action" = 'MUTATED' WHERE "id" = 'aud-hard-1';`)
      ).rejects.toThrow(/immutable/i);

      await expect(
        hardeningDb.pool.query(
          `INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "archivedAt", "createdById", "updatedById", "updatedAt")
           VALUES ('m-bad-arch', 'LO-2027-BAD1', 'أرشفة متضاربة', 'LITIGATION', 'ACTIVE', NOW(), 'u-1', 'u-1', NOW());`
        )
      ).rejects.toThrow(/matter_archive_status_parity_check/);

      await expect(
        hardeningDb.pool.query(
          `INSERT INTO "file_code_sequence" ("year", "nextVal", "updatedAt") VALUES (1999, 1, NOW());`
        )
      ).rejects.toThrow(/file_code_sequence_year_range_check/);

      // 4. Cross-user isolation of trg_account_password_sync_credential_version
      await hardeningDb.pool.query(`
        INSERT INTO "user" ("id", "name", "email", "emailVerified", "role", "credentialVersion", "createdAt", "updatedAt")
        VALUES
          ('usr-iso-a', 'User A', 'iso.a@office.eg', true, 'OWNER', 1, NOW(), NOW()),
          ('usr-iso-b', 'User B', 'iso.b@office.eg', true, 'MAINTAINER', 1, NOW(), NOW());
        INSERT INTO "account" ("id", "userId", "accountId", "providerId", "password", "createdAt", "updatedAt")
        VALUES
          ('acc-iso-a', 'usr-iso-a', 'usr-iso-a', 'credential', 'hash-a-v1', NOW(), NOW()),
          ('acc-iso-b', 'usr-iso-b', 'usr-iso-b', 'credential', 'hash-b-v1', NOW(), NOW());
        INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt")
        VALUES
          ('ver-iso-a', '2fa-cred-ver-usr-iso-a-tokA', '1', NOW() + interval '1 hour', NOW(), NOW()),
          ('ver-iso-b', '2fa-cred-ver-usr-iso-b-tokB', '1', NOW() + interval '1 hour', NOW(), NOW());
      `);

      await hardeningDb.pool.query(
        `UPDATE "account" SET "password" = 'hash-b-v2' WHERE "id" = 'acc-iso-b';`
      );

      const remainingVerifs = await hardeningDb.pool.query<{ identifier: string }>(
        `SELECT "identifier" FROM "verification" WHERE "identifier" LIKE '2fa-cred-ver-%' ORDER BY "identifier";`
      );
      expect(remainingVerifs.rows.map((r) => r.identifier)).toEqual(['2fa-cred-ver-usr-iso-a-tokA']);

      // 5. Runtime checks: trg_hearing_result_reject_update (direct UPDATE blocked, cascade DELETE allowed),
      //    trg_matter_note_revision_immutable (UPDATE/TRUNCATE blocked), deadline & task CHECKs
      await hardeningDb.pool.query(`
        INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "createdById", "updatedById", "updatedAt")
        VALUES ('p-hr-1', 'PERSON', 'طرف اختبار الجلسات', 'طرف اختبار الجلسات', 'u-1', 'u-1', NOW());
        INSERT INTO "court" ("id", "name", "createdById", "updatedById", "updatedAt")
        VALUES ('c-hr-1', 'محكمة اختبار النتائج', 'u-1', 'u-1', NOW());
        INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "createdById", "updatedById", "updatedAt")
        VALUES ('m-hr-1', 'LO-2027-HR1', 'ملف اختبار نتيجة الجلسة', 'LITIGATION', 'ACTIVE', 'u-1', 'u-1', NOW());
        INSERT INTO "proceeding" ("id", "matterId", "courtId", "instance", "numberText", "yearLabel", "registerType", "status", "createdById", "updatedById", "updatedAt")
        VALUES ('pr-hr-1', 'm-hr-1', 'c-hr-1', 'FIRST_INSTANCE', '501', '2027', 'مدني', 'ACTIVE', 'u-1', 'u-1', NOW());
        INSERT INTO "hearing" ("id", "proceeding_id", "hearing_date", "created_by_id", "updated_by_id", "updated_at")
        VALUES ('h-hr-1', 'pr-hr-1', '2027-07-01', 'u-1', 'u-1', NOW());
        INSERT INTO "hearing_result" ("id", "hearing_id", "decision_text", "summary", "next_date_disposition", "recorded_at", "revision", "supersedes_result_id", "updated_at", "created_by_id", "updated_by_id")
        VALUES ('hr-1', 'h-hr-1', 'تأجيل للاطلاع', 'نتيجة أولى', 'NONE', NOW(), 1, NULL, NOW(), 'u-1', 'u-1'),
               ('hr-2', 'h-hr-1', 'تأجيل للمذكرات', 'نتيجة مصححة', 'NONE', NOW(), 2, 'hr-1', NOW(), 'u-1', 'u-1');
      `);
      await expect(
        hardeningDb.pool.query(`UPDATE "hearing_result" SET "summary" = 'تعديل مرفوض' WHERE "id" = 'hr-2';`)
      ).rejects.toThrow(/immutable/i);
      await expect(
        hardeningDb.pool.query(`UPDATE "hearing_result" SET "supersedes_result_id" = NULL WHERE "id" = 'hr-2';`)
      ).rejects.toThrow(/immutable/i);
      const hrClient = await hardeningDb.pool.connect();
      try {
        await hrClient.query('BEGIN');
        await hrClient.query('ALTER TABLE public."hearing_result" DISABLE TRIGGER trg_hearing_result_reject_delete');
        await hrClient.query(`DELETE FROM "hearing_result" WHERE "id" = 'hr-1';`);
        await hrClient.query('ALTER TABLE public."hearing_result" ENABLE TRIGGER trg_hearing_result_reject_delete');
        await hrClient.query('COMMIT');
      } catch (err) {
        await hrClient.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        hrClient.release();
      }
      const hr2AfterCascade = await hardeningDb.pool.query<{ supersedes_result_id: string | null }>(
        `SELECT "supersedes_result_id" FROM "hearing_result" WHERE "id" = 'hr-2';`
      );
      expect(hr2AfterCascade.rows[0]?.supersedes_result_id).toBeNull();

      await hardeningDb.pool.query(`
        INSERT INTO "matter_note_revision" ("id", "matterId", "version", "notes", "changedById", "createdAt")
        VALUES ('mnr-1', 'm-hr-1', 1, 'ملاحظة أولى', 'u-1', NOW());
      `);
      await expect(
        hardeningDb.pool.query(`UPDATE "matter_note_revision" SET "notes" = 'محرف' WHERE "id" = 'mnr-1';`)
      ).rejects.toThrow(/immutable/i);
      await expect(
        hardeningDb.pool.query(`TRUNCATE TABLE "matter_note_revision";`)
      ).rejects.toThrow(/immutable/i);

      await expect(
        hardeningDb.pool.query(`
          INSERT INTO "deadline" ("id", "matter_id", "title", "status", "source", "basis_notes", "due_date", "created_by_id", "updated_by_id", "updated_at")
          VALUES ('dl-bad-comp', 'm-hr-1', 'ميعاد مكتمل ناقص', 'COMPLETED', 'مصدر', 'أساس', '2027-07-05', 'u-1', 'u-1', NOW());
        `)
      ).rejects.toThrow(/deadline_completed_fields_check/);

      await expect(
        hardeningDb.pool.query(`
          INSERT INTO "task" ("id", "title", "status", "hearing_id", "created_by_id", "updated_by_id", "updated_at")
          VALUES ('tsk-bad-parent', 'مهمة بدون ملف', 'OPEN', 'h-hr-1', 'u-1', 'u-1', NOW());
        `)
      ).rejects.toThrow(/task_child_requires_matter_check/);
    } finally {
      await hardeningDb.drop().catch((err) => {
        console.warn('hardeningDb.drop() failed:', err);
      });
    }
  }, 60000);
});

describe('T13 Migration & Upgrade Verification (from prior T12 schema)', () => {
  it('upgrades cleanly from prior T12 schema, preserves synthetic records, and enforces T13 constraints & triggers', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name < '20261127000000_t13_balanced_ledger_fees_receipts';
        })
        .sort();

      expect(priorMigrations.length).toBeGreaterThanOrEqual(20);
      expect(priorMigrations).toContain('20261126010000_t12_fk_index_hygiene');
      expect(priorMigrations).toContain('20261126020000_t01_t12_audit_hardening');

      for (const name of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, name, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
        const resolved = runPrismaCli(['migrate', 'resolve', '--applied', name], db.url);
        expect(resolved.status, `${name}: ${resolved.stderr}`).toBe(0);
      }

      // Insert synthetic T12 records before T13 migration
      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
         VALUES ($1, 'محامي الترقية T13', $2, true, 'OWNER', NOW(), NOW())`,
        [userId, `t13.upgrade.${userId.slice(0, 8)}@office.eg`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل الترقية التلقائية', 'موكل الترقيه التلقائيه', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/9901', 'ملف ما قبل الترقية T13', 'ملف ما قبل الترقيه t13', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );

      // Run prisma migrate deploy to apply T13 migration
      const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      // Verify ALL TEN T13 migrations recorded with finished_at IS NOT NULL
      const expectedT13Migrations = [
        '20261127000000_t13_balanced_ledger_fees_receipts',
        '20261127010000_t13_fee_agreement_status_guard',
        '20261128000000_t13_ledger_integrity_and_indexes',
        '20261128010000_t13_ledger_allocation_agreement_guards',
        '20261128020000_t13_audit_hardening_followup',
        '20261128030000_t13_draft_tx_matter_parity',
        '20261128040000_t13_after_update_parity_guards',
        '20261128050000_fee_agreement_updated_at_default',
        '20261128060000_t13_fee_charge_deferred_parity',
        '20261128070000_t13_fee_charge_parity_lock_and_message',
      ];
      const t13AndLaterMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name >= '20261127000000_t13_balanced_ledger_fees_receipts';
        })
        .sort();
      for (const expectedName of expectedT13Migrations) {
        expect(t13AndLaterMigrations).toContain(expectedName);
      }

      const migRows = await db.pool.query(
        `SELECT migration_name, finished_at
         FROM _prisma_migrations
         WHERE migration_name = ANY($1::text[])
         ORDER BY migration_name`,
        [expectedT13Migrations]
      );
      expect(migRows.rows).toHaveLength(expectedT13Migrations.length);
      expect(migRows.rows.map((r: { migration_name: string }) => r.migration_name)).toEqual(
        expectedT13Migrations
      );
      for (const row of migRows.rows) {
        expect(row.finished_at).not.toBeNull();
      }
      const totalMigRes = await db.pool.query(
        `SELECT COUNT(*)::int AS total FROM _prisma_migrations WHERE finished_at IS NOT NULL`
      );
      expect(totalMigRes.rows[0].total).toBe(priorMigrations.length + t13AndLaterMigrations.length);

      // Verify pre-existing synthetic T12 records preserved
      const preservedMp = await db.pool.query(
        `SELECT id, "matterId", "partyId", role::text FROM public."matter_party" WHERE id = $1`,
        [mpId]
      );
      expect(preservedMp.rows).toEqual([
        { id: mpId, matterId, partyId, role: 'CLIENT' },
      ]);

      // Verify T13 tables exist
      const tables = await db.pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (
            'money_account', 'money_transaction', 'money_line',
            'fee_agreement', 'fee_charge', 'money_allocation',
            'receipt_sequence', 'receipt'
          )
        ORDER BY table_name;
      `);
      expect(tables.rows).toHaveLength(8);

      const updatedAtDefaultRes = await db.pool.query<{ column_default: string | null }>(
        `SELECT column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'fee_agreement'
           AND column_name = 'updated_at'`
      );
      expect(updatedAtDefaultRes.rows).toHaveLength(1);
      expect(updatedAtDefaultRes.rows[0].column_default).not.toBeNull();

      // Verify partial unique indexes and new T13 integrity/query indexes
      const expectedIndexes = [
        'fee_agreement_created_at_idx',
        'fee_agreement_status_created_at_idx',
        'fee_charge_client_matter_party_id_idx',
        'money_account_cash_clearing_key',
        'money_account_client_matter_party_id_idx',
        'money_account_matter_client_key',
        'money_account_opening_bridge_key',
        'money_line_client_matter_party_id_idx',
        'money_transaction_status_transaction_date_created_at_idx',
      ];
      const idxRes = await db.pool.query(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname = ANY($1::text[])
         ORDER BY indexname`,
        [expectedIndexes]
      );
      expect(idxRes.rows.map((r: { indexname: string }) => r.indexname)).toEqual(expectedIndexes);

      // Verify immutability, no-truncate, integrity & balanced constraint triggers are enabled
      const expectedTriggers = [
        'trg_fee_agreement_approved_immutable',
        'trg_fee_agreement_charges_integrity',
        'trg_fee_agreement_integrity',
        'trg_fee_agreement_no_truncate',
        'trg_fee_charge_agreement_integrity',
        'trg_fee_charge_immutable',
        'trg_fee_charge_integrity',
        'trg_fee_charge_no_truncate',
        'trg_matter_party_finance_immutable',
        'trg_money_account_immutable',
        'trg_money_account_integrity',
        'trg_money_account_no_truncate',
        'trg_money_allocation_bounds',
        'trg_money_allocation_immutable',
        'trg_money_allocation_integrity',
        'trg_money_allocation_no_truncate',
        'trg_money_line_balanced',
        'trg_money_line_immutable',
        'trg_money_line_integrity',
        'trg_money_line_no_truncate',
        'trg_money_transaction_balanced',
        'trg_money_transaction_immutable',
        'trg_money_transaction_matter_parity',
        'trg_money_transaction_no_truncate',
        'trg_money_transaction_reversal_guard',
        'trg_receipt_immutable',
        'trg_receipt_no_truncate',
        'trg_receipt_sequence_immutable',
        'trg_receipt_sequence_no_truncate',
        'trg_receipt_transaction_guard',
      ];
      const triggers = await db.pool.query(
        `SELECT tgname, tgenabled::text AS enabled
         FROM pg_trigger
         WHERE tgname = ANY($1::text[])
         ORDER BY tgname`,
        [expectedTriggers]
      );
      expect(triggers.rows.map((r: { tgname: string }) => r.tgname)).toEqual(expectedTriggers);
      for (const row of triggers.rows) {
        expect(row.enabled).toBe('O');
      }

      // Verify CHECK and unique index enforcement
      await expect(
        db.pool.query(
          `INSERT INTO public."money_account" (id, type, currency) VALUES ($1, 'CASH_CLEARING', 'EGP')`,
          [crypto.randomUUID()]
        )
      ).rejects.toThrow(/money_account_dimensions_check/i);

      await expect(
        db.pool.query(
          `INSERT INTO public."money_account" (id, type, currency) VALUES ($1, 'OPENING_BRIDGE', 'USD')`,
          [crypto.randomUUID()]
        )
      ).rejects.toThrow(/money_account_currency_check/i);

      // Behavioral SQL enforcement on upgraded DB:
      // 1) Insert balanced POSTED tx + APPROVED fee_agreement + matching fee_charge in same tx -> UPDATE(status/description/cancelled_at) & DELETE blocked
      const recvAcctId = crypto.randomUUID();
      const basisAcctId = crypto.randomUUID();
      const recvLineId = crypto.randomUUID();
      const txId = crypto.randomUUID();
      const agId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $3, $4, 'EGP'),
                ($2, 'FEE_BASIS', $3, $4, 'EGP')`,
        [recvAcctId, basisAcctId, matterId, mpId]
      );

      const txClient = await db.pool.connect();
      try {
        await txClient.query('BEGIN');
        await txClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 100000, 'قيد اختبار الترقية', $2, $3, NOW(), $3)`,
          [txId, matterId, userId]
        );
        await txClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $3, $4, 'DEBIT', 100000, 'EGP', $6, $7),
                  ($2, $3, $5, 'CREDIT', 100000, 'EGP', $6, $7)`,
          [recvLineId, crypto.randomUUID(), txId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await txClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق معتمد لاختبار الترقية', 100000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [agId, matterId, mpId, txId, userId]
        );
        await txClient.query(
          `INSERT INTO public."fee_charge"
             (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $2, $3, $4, 1, 'دفعة الترقية', 100000, 'EGP', $5, $6)`,
          [crypto.randomUUID(), agId, matterId, mpId, recvLineId, userId]
        );
        await txClient.query('COMMIT');
      } finally {
        txClient.release();
      }

      // 1b) APPROVED fee_agreement with 0 fee_charge rows or mismatched sum raises at SQL level on COMMIT
      const zeroChargeTxId = crypto.randomUUID();
      const zeroChargeClient = await db.pool.connect();
      let zeroChargeCommitAttempted = false;
      try {
        await zeroChargeClient.query('BEGIN');
        await zeroChargeClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 100000, 'قيد بلا استحقاق', $2, $3, NOW(), $3)`,
          [zeroChargeTxId, matterId, userId]
        );
        await zeroChargeClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $3, $4, 'DEBIT', 100000, 'EGP', $6, $7),
                  ($2, $3, $5, 'CREDIT', 100000, 'EGP', $6, $7)`,
          [crypto.randomUUID(), crypto.randomUUID(), zeroChargeTxId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await zeroChargeClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق بدون أقساط', 100000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [crypto.randomUUID(), matterId, mpId, zeroChargeTxId, userId]
        );
        zeroChargeCommitAttempted = true;
        await expect(zeroChargeClient.query('COMMIT')).rejects.toThrow(
          /requires SUM\(fee_charge\.amount_piastres\)/i
        );
      } finally {
        if (!zeroChargeCommitAttempted) {
          await zeroChargeClient.query('ROLLBACK').catch(() => {});
        }
        zeroChargeClient.release();
      }

      const mismatchTxId = crypto.randomUUID();
      const mismatchRecvLineId = crypto.randomUUID();
      const mismatchAgId = crypto.randomUUID();
      const mismatchClient = await db.pool.connect();
      let mismatchCommitAttempted = false;
      try {
        await mismatchClient.query('BEGIN');
        await mismatchClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 60000, 'قيد غير مطابق', $2, $3, NOW(), $3)`,
          [mismatchTxId, matterId, userId]
        );
        await mismatchClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $4, $5, 'DEBIT', 50000, 'EGP', $7, $8),
                  ($2, $4, $5, 'DEBIT', 10000, 'EGP', $7, $8),
                  ($3, $4, $6, 'CREDIT', 60000, 'EGP', $7, $8)`,
          [mismatchRecvLineId, crypto.randomUUID(), crypto.randomUUID(), mismatchTxId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await mismatchClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق غير مطابق', 60000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [mismatchAgId, matterId, mpId, mismatchTxId, userId]
        );
        await mismatchClient.query(
          `INSERT INTO public."fee_charge"
             (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $2, $3, $4, 1, 'قسط ناقص', 50000, 'EGP', $5, $6)`,
          [crypto.randomUUID(), mismatchAgId, matterId, mpId, mismatchRecvLineId, userId]
        );
        mismatchCommitAttempted = true;
        await expect(mismatchClient.query('COMMIT')).rejects.toThrow(
          /requires SUM\(fee_charge\.amount_piastres\)/i
        );
      } finally {
        if (!mismatchCommitAttempted) {
          await mismatchClient.query('ROLLBACK').catch(() => {});
        }
        mismatchClient.release();
      }

      // 1b-2) fee_charge.amount_piastres <> money_line.amount_piastres fails deferred parity guard at COMMIT
      const lineMismatchTxId = crypto.randomUUID();
      const lineMismatchRecvLine1Id = crypto.randomUUID();
      const lineMismatchRecvLine2Id = crypto.randomUUID();
      const lineMismatchAgId = crypto.randomUUID();
      const lineMismatchClient = await db.pool.connect();
      let lineMismatchCommitAttempted = false;
      try {
        await lineMismatchClient.query('BEGIN');
        await lineMismatchClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'DRAFT', CURRENT_DATE, 'EGP', 60000, 'قيد اختلاف القسط والسطر', $2, $3)`,
          [lineMismatchTxId, matterId, userId]
        );
        await lineMismatchClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $4, $5, 'DEBIT', 20000, 'EGP', $7, $8),
                  ($2, $4, $5, 'DEBIT', 40000, 'EGP', $7, $8),
                  ($3, $4, $6, 'CREDIT', 60000, 'EGP', $7, $8)`,
          [lineMismatchRecvLine1Id, lineMismatchRecvLine2Id, crypto.randomUUID(), lineMismatchTxId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await lineMismatchClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق اختلاف القسط والسطر', 60000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [lineMismatchAgId, matterId, mpId, lineMismatchTxId, userId]
        );
        await lineMismatchClient.query(
          `INSERT INTO public."fee_charge"
             (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $3, $4, $5, 1, 'قسط مطابق مؤقتاً 1', 20000, 'EGP', $6, $8),
                  ($2, $3, $4, $5, 2, 'قسط مطابق مؤقتاً 2', 40000, 'EGP', $7, $8)`,
          [crypto.randomUUID(), crypto.randomUUID(), lineMismatchAgId, matterId, mpId, lineMismatchRecvLine1Id, lineMismatchRecvLine2Id, userId]
        );
        await lineMismatchClient.query(
          `UPDATE public."money_line" SET "amount_piastres" = 30000 WHERE "id" IN ($1, $2)`,
          [lineMismatchRecvLine1Id, lineMismatchRecvLine2Id]
        );
        await lineMismatchClient.query(
          `UPDATE public."money_transaction" SET "status" = 'POSTED', "posted_by_id" = $2, "posted_at" = NOW() WHERE "id" = $1`,
          [lineMismatchTxId, userId]
        );
        lineMismatchCommitAttempted = true;
        await expect(lineMismatchClient.query('COMMIT')).rejects.toThrow(
          /fee_charge rows for fee_agreement .* must match agreement/i
        );
      } finally {
        if (!lineMismatchCommitAttempted) {
          await lineMismatchClient.query('ROLLBACK').catch(() => {});
        }
        lineMismatchClient.release();
      }

      // 1b-2b) Swapping DRAFT money_line side (DEBIT/CREDIT) before posting/approving fails parity guard at COMMIT
      const sideSwapTxId = crypto.randomUUID();
      const sideSwapRecvLineId = crypto.randomUUID();
      const sideSwapBasisLineId = crypto.randomUUID();
      const sideSwapAgId = crypto.randomUUID();
      const sideSwapClient = await db.pool.connect();
      try {
        await sideSwapClient.query('BEGIN');
        await sideSwapClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'DRAFT', CURRENT_DATE, 'EGP', 60000, 'قيد تبديل طرفي القيد في المسودة', $2, $3)`,
          [sideSwapTxId, matterId, userId]
        );
        await sideSwapClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $3, $4, 'DEBIT', 60000, 'EGP', $6, $7),
                  ($2, $3, $5, 'CREDIT', 60000, 'EGP', $6, $7)`,
          [sideSwapRecvLineId, sideSwapBasisLineId, sideSwapTxId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await sideSwapClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق تبديل جانب السطر', 60000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [sideSwapAgId, matterId, mpId, sideSwapTxId, userId]
        );
        await sideSwapClient.query(
          `INSERT INTO public."fee_charge"
             (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $2, $3, $4, 1, 'قسط قبل تبديل الجانب', 60000, 'EGP', $5, $6)`,
          [crypto.randomUUID(), sideSwapAgId, matterId, mpId, sideSwapRecvLineId, userId]
        );
        await expect(
          sideSwapClient.query(
            `UPDATE public."money_line"
             SET "side" = CASE WHEN "id" = $1 THEN 'CREDIT'::"MoneyLineSide" ELSE 'DEBIT'::"MoneyLineSide" END
             WHERE "id" IN ($1, $2)`,
            [sideSwapRecvLineId, sideSwapBasisLineId]
          )
        ).rejects.toThrow(/FEE_CHARGE money_line has invalid account type|invalid account type/i);
      } finally {
        await sideSwapClient.query('ROLLBACK').catch(() => {});
        sideSwapClient.release();
      }

      // 1b-2c) Updating DRAFT money_line client_matter_party_id (with matching account) before posting/approving fails parity guard at COMMIT
      const cmpMismatchTxId = crypto.randomUUID();
      const cmpMismatchRecvLineId = crypto.randomUUID();
      const cmpMismatchAgId = crypto.randomUUID();
      const otherPartyId = crypto.randomUUID();
      const otherMpId = crypto.randomUUID();
      const otherRecvAcctId = crypto.randomUUID();
      const cmpMismatchClient = await db.pool.connect();
      let cmpMismatchCommitAttempted = false;
      try {
        await cmpMismatchClient.query('BEGIN');
        await cmpMismatchClient.query(
          `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
           VALUES ($1, 'PERSON', 'موكل ثان لاختبار التطابق', 'موكل ثان لاختبار التطابق', NOW(), NOW(), $2, $2)`,
          [otherPartyId, userId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
           VALUES ($1, $2, $3, 'CLIENT', false, true, NOW(), NOW(), $4, $4)`,
          [otherMpId, matterId, otherPartyId, userId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, currency)
           VALUES ($1, 'FEE_RECEIVABLE', $2, $3, 'EGP')`,
          [otherRecvAcctId, matterId, otherMpId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'DRAFT', CURRENT_DATE, 'EGP', 60000, 'قيد تغيير طرف الموكل في المسودة', $2, $3)`,
          [cmpMismatchTxId, matterId, userId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."money_line"
             (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $3, $4, 'DEBIT', 60000, 'EGP', $6, $7),
                  ($2, $3, $5, 'CREDIT', 60000, 'EGP', $6, $7)`,
          [cmpMismatchRecvLineId, crypto.randomUUID(), cmpMismatchTxId, recvAcctId, basisAcctId, matterId, mpId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."fee_agreement"
             (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق اختلاف طرف الموكل', 60000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [cmpMismatchAgId, matterId, mpId, cmpMismatchTxId, userId]
        );
        await cmpMismatchClient.query(
          `INSERT INTO public."fee_charge"
             (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $2, $3, $4, 1, 'قسط قبل تغيير طرف الموكل', 60000, 'EGP', $5, $6)`,
          [crypto.randomUUID(), cmpMismatchAgId, matterId, mpId, cmpMismatchRecvLineId, userId]
        );
        await cmpMismatchClient.query(
          `UPDATE public."money_line"
           SET "account_id" = $2, "client_matter_party_id" = $3
           WHERE "id" = $1`,
          [cmpMismatchRecvLineId, otherRecvAcctId, otherMpId]
        );
        await cmpMismatchClient.query(
          `UPDATE public."money_transaction" SET "status" = 'POSTED', "posted_by_id" = $2, "posted_at" = NOW() WHERE "id" = $1`,
          [cmpMismatchTxId, userId]
        );
        cmpMismatchCommitAttempted = true;
        await expect(cmpMismatchClient.query('COMMIT')).rejects.toThrow(
          /fee_charge rows for fee_agreement .* parity checks:/i
        );
      } finally {
        if (!cmpMismatchCommitAttempted) {
          await cmpMismatchClient.query('ROLLBACK').catch(() => {});
        }
        cmpMismatchClient.release();
      }

      // 1c) CANCELLED fee_agreement cannot be mutated or deleted at SQL level
      const cancelledAgId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO public."fee_agreement"
           (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, cancelled_at, cancelled_reason, version, created_by_id, updated_by_id, updated_at)
         VALUES ($1, $2, $3, 'اتفاق ملغى لاختبار الترقية', 50000, 'EGP', CURRENT_DATE, 'FIXED', 'CANCELLED', NOW(), 'إلغاء اختباري', 2, $4, $4, NOW())`,
        [cancelledAgId, matterId, mpId, userId]
      );
      await expect(
        db.pool.query(
          `UPDATE public."fee_agreement" SET "description" = 'تعديل ملغى' WHERE "id" = $1`,
          [cancelledAgId]
        )
      ).rejects.toThrow(/Cancelled fee_agreement records are immutable/i);
      await expect(
        db.pool.query(`DELETE FROM public."fee_agreement" WHERE "id" = $1`, [cancelledAgId])
      ).rejects.toThrow(/Cancelled fee_agreement records are immutable/i);

      await expect(
        db.pool.query(`UPDATE public."fee_agreement" SET "status" = 'DRAFT' WHERE "id" = $1`, [agId])
      ).rejects.toThrow(/cannot be modified|status/i);

      await expect(
        db.pool.query(
          `UPDATE public."fee_agreement" SET "description" = 'تعديل مرفوض' WHERE "id" = $1`,
          [agId]
        )
      ).rejects.toThrow(/cannot be modified/i);

      await expect(
        db.pool.query(
          `UPDATE public."fee_agreement" SET "cancelled_at" = NOW() WHERE "id" = $1`,
          [agId]
        )
      ).rejects.toThrow(/cannot be modified|fee_agreement_status_fields_check/i);

      await expect(
        db.pool.query(`DELETE FROM public."fee_agreement" WHERE "id" = $1`, [agId])
      ).rejects.toThrow(/cannot be deleted/i);

      // 2) TRUNCATE on financial tables raises exception
      for (const tbl of [
        'money_account',
        'money_transaction',
        'money_line',
        'money_allocation',
        'fee_agreement',
        'fee_charge',
        'receipt',
        'receipt_sequence',
      ]) {
        await expect(
          db.pool.query(`TRUNCATE public."${tbl}" CASCADE`)
        ).rejects.toThrow(/cannot be truncated/i);
      }

      // 3) Empty POSTED money_transaction fails deferred balance trigger on COMMIT
      const deferredClient = await db.pool.connect();
      let deferredCommitAttempted = false;
      try {
        await deferredClient.query('BEGIN');
        await deferredClient.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_PAYMENT', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'empty deferred check', $2, $3, NOW(), $3)`,
          [crypto.randomUUID(), matterId, userId]
        );
        deferredCommitAttempted = true;
        await expect(deferredClient.query('COMMIT')).rejects.toThrow(/unbalanced or incomplete/i);
      } finally {
        if (!deferredCommitAttempted) {
          await deferredClient.query('ROLLBACK').catch(() => {});
        }
        deferredClient.release();
      }

      // 4) Updating DRAFT money_transaction.matter_id to mismatch existing money_line.matter_id fails
      const otherMatterId = crypto.randomUUID();
      const draftTxId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/9902', 'ملف ثاني لاختبار المسودة', 'ملف ثاني لاختبار المسوده', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [otherMatterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_transaction"
           (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, created_by_id)
         VALUES ($1, 'FEE_CHARGE', 'DRAFT', CURRENT_DATE, 'EGP', 10000, 'مسودة اختبار التطابق', $2, $3)`,
        [draftTxId, matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_line"
           (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
         VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5)`,
        [crypto.randomUUID(), draftTxId, recvAcctId, matterId, mpId]
      );
      await expect(
        db.pool.query(
          `UPDATE public."money_transaction" SET "matter_id" = $1 WHERE "id" = $2`,
          [otherMatterId, draftTxId]
        )
      ).rejects.toThrow(/money_transaction matter_id .* does not match existing money_line matter_id/i);
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 180000);

  it('upgrades from T13/audit_remediation schema to T14 expenses & advances without losing T13 data and enforces ADR 0004 & DB invariants', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const fs = await import('fs');
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const allMigrations = fs
        .readdirSync(migrationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name < '20261204000000_t14_expenses_advances')
        .map((d) => d.name)
        .sort();

      for (const mig of allMigrations) {
        const sql = fs.readFileSync(path.join(migrationsDir, mig, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
      }

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي الترقية T14', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t14.mig.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل ترقية T14', 'موكل ترقية t14', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1499', 'ملف ترقية T14', 'ملف ترقية t14', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );

      // Apply T14 migration
      const t14Sql = fs.readFileSync(
        path.join(migrationsDir, '20261204000000_t14_expenses_advances', 'migration.sql'),
        'utf-8'
      );
      await db.pool.query(t14Sql);

      // Verify ExpenseFunding enum has only LAWYER and CLIENT_ADVANCE (ADR 0004)
      const enumRes = await db.pool.query(
        `SELECT enumlabel FROM pg_enum WHERE enumtypid = 'public."ExpenseFunding"'::regtype ORDER BY enumsortorder`
      );
      expect(enumRes.rows.map((r) => r.enumlabel)).toEqual(['LAWYER', 'CLIENT_ADVANCE']);

      // Verify existing T13 matter_party row survived upgrade
      const mpCheck = await db.pool.query(`SELECT id FROM public."matter_party" WHERE id = $1`, [mpId]);
      expect(mpCheck.rows.length).toBe(1);

      // Verify negative CLIENT_ADVANCE balance is rejected by trg_client_advance_non_negative
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();
      const txId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'), ($4, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [advAcctId, matterId, mpId, cashAcctId]
      );

      const client = await db.pool.connect();
      let commitAttempted = false;
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO public."money_transaction"
             (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_SPEND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'CASH', 'صرف بدون رصيد', $2, $3, NOW(), $3)`,
          [txId, matterId, userId]
        );
        await client.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5), ($6, $2, $7, 'CREDIT', 10000, 'EGP', NULL, NULL)`,
          [crypto.randomUUID(), txId, advAcctId, matterId, mpId, crypto.randomUUID(), cashAcctId]
        );
        commitAttempted = true;
        await expect(client.query('COMMIT')).rejects.toThrow(/CLIENT_ADVANCE account .* cannot become negative/i);
      } finally {
        if (!commitAttempted) {
          await client.query('ROLLBACK').catch(() => {});
        }
        client.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('upgrades from 20261206000000_code_review_hardening to 20261206010000_t15a_reversal_integrity_guards and enforces T15a DB guards', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name < '20261206010000_t15a_reversal_integrity_guards')
        .map((d) => d.name)
        .sort();

      for (const mig of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsDir, mig, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
      }

      const t15aSql = fs.readFileSync(
        path.join(migrationsDir, '20261206010000_t15a_reversal_integrity_guards', 'migration.sql'),
        'utf-8'
      );
      await db.pool.query(t15aSql);

      // Verify unique partial index exists
      const idxRes = await db.pool.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'money_line_tx_original_line_id_key'`
      );
      expect(idxRes.rows).toHaveLength(1);

      // Seed user, party, matter, matter_party, accounts, and an ADVANCE_RECEIPT + ADVANCE_SPEND
      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي T15a', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15a.mig.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل T15a', 'موكل t15a', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1501', 'ملف T15a', 'ملف t15a', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'), ($4, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [advAcctId, matterId, mpId, cashAcctId]
      );

      const advRecTxId = crypto.randomUUID();
      const advCreditLineId = crypto.randomUUID();
      const advCashLineId = crypto.randomUUID();
      const setupClient1 = await db.pool.connect();
      try {
        await setupClient1.query('BEGIN');
        await setupClient1.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_RECEIPT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'CASH', 'عهدة', $2, $3, NOW(), $3)`,
          [advRecTxId, matterId, userId]
        );
        await setupClient1.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'CREDIT', 20000, 'EGP', $4, $5), ($6, $2, $7, 'DEBIT', 20000, 'EGP', NULL, NULL)`,
          [advCreditLineId, advRecTxId, advAcctId, matterId, mpId, advCashLineId, cashAcctId]
        );
        await setupClient1.query('COMMIT');
      } finally {
        setupClient1.release();
      }

      // 1. trg_money_line_integrity rejects mismatched amount_piastres on REVERSAL with original_line_id
      const client1 = await db.pool.connect();
      try {
        await client1.query('BEGIN');
        const badRevTxId = crypto.randomUUID();
        await client1.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, reversal_of_id, reason, created_by_id)
           VALUES ($1, 'REVERSAL', 'DRAFT', CURRENT_DATE, 'EGP', 20000, 'CASH', 'عكس خاطئ', $2, $3, 'سبب', $4)`,
          [badRevTxId, matterId, advRecTxId, userId]
        );
        await expect(
          client1.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
             VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5, $6)`,
            [crypto.randomUUID(), badRevTxId, advAcctId, matterId, mpId, advCreditLineId]
          )
        ).rejects.toThrow(/must have exact original amount_piastres/);
      } finally {
        await client1.query('ROLLBACK').catch(() => {});
        client1.release();
      }

      // 2. trg_assert_posted_transaction_balanced rejects REVERSAL of consumed advance credit line
      const spendTxId = crypto.randomUUID();
      const spendAdvLineId = crypto.randomUUID();
      const spendCashLineId = crypto.randomUUID();
      const setupClient2 = await db.pool.connect();
      try {
        await setupClient2.query('BEGIN');
        await setupClient2.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_SPEND', 'POSTED', CURRENT_DATE, 'EGP', 5000, 'CASH', 'صرف', $2, $3, NOW(), $3)`,
          [spendTxId, matterId, userId]
        );
        await setupClient2.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 5000, 'EGP', $4, $5), ($6, $2, $7, 'CREDIT', 5000, 'EGP', NULL, NULL)`,
          [spendAdvLineId, spendTxId, advAcctId, matterId, mpId, spendCashLineId, cashAcctId]
        );
        await setupClient2.query(
          `INSERT INTO public."advance_application" (id, advance_source_credit_line_id, advance_debit_line_id, target_line_id, amount_piastres, currency, created_by_id)
           VALUES ($1, $2, $3, $4, 5000, 'EGP', $5)`,
          [crypto.randomUUID(), advCreditLineId, spendAdvLineId, spendCashLineId, userId]
        );
        await setupClient2.query('COMMIT');
      } finally {
        setupClient2.release();
      }

      const client = await db.pool.connect();
      let commitAttempted = false;
      try {
        await client.query('BEGIN');
        const revAdvTxId = crypto.randomUUID();
        await client.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, reversal_of_id, reason, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'CASH', 'عكس عهدة مستخدمة', $2, $3, 'سبب', $4, NOW(), $4)`,
          [revAdvTxId, matterId, advRecTxId, userId]
        );
        await client.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', $4, $5, $6), ($7, $2, $8, 'CREDIT', 20000, 'EGP', NULL, NULL, $9)`,
          [crypto.randomUUID(), revAdvTxId, advAcctId, matterId, mpId, advCreditLineId, crypto.randomUUID(), cashAcctId, advCashLineId]
        );
        commitAttempted = true;
        await expect(client.query('COMMIT')).rejects.toThrow(/cannot reverse consumed advance credit line/i);
      } finally {
        if (!commitAttempted) {
          await client.query('ROLLBACK').catch(() => {});
        }
        client.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('upgrades from 20261206010000_t15a_reversal_integrity_guards to 20261206020000_t15b_refunds_adjustments_guards and enforces T15b DB guards', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name < '20261206020000_t15b_refunds_adjustments_guards')
        .map((d) => d.name)
        .sort();

      for (const mig of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsDir, mig, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
      }

      const t15bSql = fs.readFileSync(
        path.join(migrationsDir, '20261206020000_t15b_refunds_adjustments_guards', 'migration.sql'),
        'utf-8'
      );
      await db.pool.query(t15bSql);

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const feeRecvAcctId = crypto.randomUUID();
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي T15b', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15b.mig.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل T15b', 'موكل t15b', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1502', 'ملف T15b', 'ملف t15b', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $2, $3, NULL, 'EGP'),
                ($4, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'),
                ($5, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [feeRecvAcctId, matterId, mpId, advAcctId, cashAcctId]
      );

      // 1. FEE_ADJUSTMENT without reason rejected by money_transaction_reversal_reason_check
      await expect(
        db.pool.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'DRAFT', CURRENT_DATE, 'EGP', 10000, 'بدون سبب', $2, $3)`,
          [crypto.randomUUID(), matterId, userId]
        )
      ).rejects.toThrow(/money_transaction_reversal_reason_check/i);

      // 2. FEE_ADJUSTMENT cannot target CASH_CLEARING
      const adjClient = await db.pool.connect();
      try {
        await adjClient.query('BEGIN');
        const badAdjTxId = crypto.randomUUID();
        await adjClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'تسوية غير نقدية', 'سبب معتمد', $2, $3, NOW(), $3)`,
          [badAdjTxId, matterId, userId]
        );
        await expect(
          adjClient.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency)
             VALUES ($1, $2, $3, 'CREDIT', 10000, 'EGP')`,
            [crypto.randomUUID(), badAdjTxId, cashAcctId]
          )
        ).rejects.toThrow(/FEE_ADJUSTMENT money_line cannot target CASH_CLEARING/i);
        await adjClient.query('ROLLBACK');
      } finally {
        adjClient.release();
      }

      // 3. FEE_ADJUSTMENT CLIENT_ADVANCE CREDIT line is allowed as advance_source_credit_line_id
      const okClient = await db.pool.connect();
      try {
        await okClient.query('BEGIN');
        const adjTxId = crypto.randomUUID();
        const advCreditLineId = crypto.randomUUID();
        await okClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'إعادة تصنيف', 'سبب معتمد', $2, $3, NOW(), $3)`,
          [adjTxId, matterId, userId]
        );
        await okClient.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', $4, $5)`,
          [crypto.randomUUID(), adjTxId, feeRecvAcctId, matterId, mpId, advCreditLineId, advAcctId]
        );
        const spendTxId = crypto.randomUUID();
        const spendAdvLineId = crypto.randomUUID();
        const spendCashLineId = crypto.randomUUID();
        await okClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_SPEND', 'POSTED', CURRENT_DATE, 'EGP', 5000, 'CASH', 'صرف من المعاد تصنيفه', $2, $3, NOW(), $3)`,
          [spendTxId, matterId, userId]
        );
        await okClient.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 5000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 5000, 'EGP', NULL, NULL)`,
          [spendAdvLineId, spendTxId, advAcctId, matterId, mpId, spendCashLineId, cashAcctId]
        );
        await expect(
          okClient.query(
            `INSERT INTO public."advance_application" (id, advance_source_credit_line_id, advance_debit_line_id, target_line_id, amount_piastres, currency, created_by_id)
             VALUES ($1, $2, $3, $4, 5000, 'EGP', $5)`,
            [crypto.randomUUID(), advCreditLineId, spendAdvLineId, spendCashLineId, userId]
          )
        ).resolves.toBeDefined();
        await okClient.query('COMMIT');
      } finally {
        okClient.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('upgrades from 20261206020000_t15b_refunds_adjustments_guards to 20261206030000_t15c_opening_balance_distribution_guards and enforces T15c DB guards', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name < '20261206030000_t15c_opening_balance_distribution_guards')
        .map((d) => d.name)
        .sort();

      for (const mig of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsDir, mig, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
      }

      const t15cSql = fs.readFileSync(
        path.join(migrationsDir, '20261206030000_t15c_opening_balance_distribution_guards', 'migration.sql'),
        'utf-8'
      );
      await db.pool.query(t15cSql);

      // Verify partial index exists
      const idxRes = await db.pool.query(
        `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'money_transaction_opening_balance_source_idx'`
      );
      expect(idxRes.rowCount).toBe(1);

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const feeRecvAcctId = crypto.randomUUID();
      const bridgeAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي T15c', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15c.mig.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل T15c', 'موكل t15c', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1503', 'ملف T15c', 'ملف t15c', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $2, $3, NULL, 'EGP'),
                ($4, 'OPENING_BRIDGE', NULL, NULL, NULL, 'EGP'),
                ($5, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [feeRecvAcctId, matterId, mpId, bridgeAcctId, cashAcctId]
      );

      // 1. OPENING_BALANCE cannot target CASH_CLEARING
      const badOpenClient = await db.pool.connect();
      try {
        await badOpenClient.query('BEGIN');
        const txId = crypto.randomUUID();
        await badOpenClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'OPENING_BALANCE', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'افتتاحي خاطئ', $2, $3, NOW(), $3)`,
          [txId, matterId, userId]
        );
        await expect(
          badOpenClient.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency)
             VALUES ($1, $2, $3, 'CREDIT', 10000, 'EGP')`,
            [crypto.randomUUID(), txId, cashAcctId]
          )
        ).rejects.toThrow(/OPENING_BALANCE money_line cannot target CASH_CLEARING/i);
        await badOpenClient.query('ROLLBACK');
      } finally {
        badOpenClient.release();
      }

      // 2. Duplicate active OPENING_BALANCE on same (matter_id, client_matter_party_id, FEE_RECEIVABLE) rejected at COMMIT
      const dupClient = await db.pool.connect();
      try {
        await dupClient.query('BEGIN');
        const tx1 = crypto.randomUUID();
        await dupClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reference, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'OPENING_BALANCE', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'REF-1', 'افتتاحي 1', $2, $3, NOW(), $3)`,
          [tx1, matterId, userId]
        );
        await dupClient.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', NULL, NULL)`,
          [crypto.randomUUID(), tx1, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), bridgeAcctId]
        );
        await dupClient.query('COMMIT');

        await dupClient.query('BEGIN');
        const tx2 = crypto.randomUUID();
        await dupClient.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reference, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'OPENING_BALANCE', 'POSTED', CURRENT_DATE, 'EGP', 5000, 'REF-2', 'افتتاحي 2', $2, $3, NOW(), $3)`,
          [tx2, matterId, userId]
        );
        await dupClient.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 5000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 5000, 'EGP', NULL, NULL)`,
          [crypto.randomUUID(), tx2, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), bridgeAcctId]
        );
        await expect(dupClient.query('COMMIT')).rejects.toThrow(
          /Duplicate active OPENING_BALANCE posting/i
        );
        await dupClient.query('ROLLBACK').catch(() => {});
      } finally {
        dupClient.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('upgrades 20261206030000 -> 20261206040000_t15_audit_hardening and enforces reversal/reclassification SQL guards', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name < '20261206040000_t15_audit_hardening';
        })
        .sort();

      expect(priorMigrations).toContain('20261206030000_t15c_opening_balance_distribution_guards');

      for (const name of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, name, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
        const resolved = runPrismaCli(['migrate', 'resolve', '--applied', name], db.url);
        expect(resolved.status, `${name}: ${resolved.stderr}`).toBe(0);
      }

      const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const feeRecvAcctId = crypto.randomUUID();
      const feeBasisAcctId = crypto.randomUUID();
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي تحصين T15', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15.hard.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل تحصين T15', 'موكل تحصين t15', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1504', 'ملف تحصين T15', 'ملف تحصين t15', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $2, $3, NULL, 'EGP'),
                ($4, 'FEE_BASIS', $2, $3, NULL, 'EGP'),
                ($5, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'),
                ($6, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [feeRecvAcctId, matterId, mpId, feeBasisAcctId, advAcctId, cashAcctId]
      );

      // Seed FEE_CHARGE + FEE_PAYMENT (5000) + RECLASSIFY_FEE_TO_ADVANCE (2000)
      const chargeTxId = crypto.randomUUID();
      const chargeRecvLineId = crypto.randomUUID();
      const agId = crypto.randomUUID();
      const payTxId = crypto.randomUUID();
      const payCashLineId = crypto.randomUUID();
      const payRecvLineId = crypto.randomUUID();
      const applyAllocId = crypto.randomUUID();
      const adjTxId = crypto.randomUUID();

      const c = await db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'اعتماد أتعاب', $2, $3, NOW(), $3)`,
          [chargeTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 50000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 50000, 'EGP', $4, $5)`,
          [chargeRecvLineId, chargeTxId, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), feeBasisAcctId]
        );
        await c.query(
          `INSERT INTO public."fee_agreement" (id, matter_id, client_matter_party_id, description, total_amount_piastres, currency, agreement_date, charging_method, status, approved_transaction_id, approved_at, approved_by_id, version, created_by_id, updated_by_id, updated_at)
           VALUES ($1, $2, $3, 'اتفاق اختبار', 50000, 'EGP', CURRENT_DATE, 'FIXED', 'APPROVED', $4, NOW(), $5, 2, $5, $5, NOW())`,
          [agId, matterId, mpId, chargeTxId, userId]
        );
        await c.query(
          `INSERT INTO public."fee_charge" (id, fee_agreement_id, matter_id, client_matter_party_id, installment_number, description, amount_piastres, currency, receivable_line_id, created_by_id)
           VALUES ($1, $2, $3, $4, 1, 'قسط 1', 50000, 'EGP', $5, $6)`,
          [crypto.randomUUID(), agId, matterId, mpId, chargeRecvLineId, userId]
        );
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_PAYMENT', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'CASH', 'تحصيل 500', $2, $3, NOW(), $3)`,
          [payTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 50000, 'EGP', NULL, NULL),
                  ($4, $2, $5, 'CREDIT', 50000, 'EGP', $6, $7)`,
          [payCashLineId, payTxId, cashAcctId, payRecvLineId, feeRecvAcctId, matterId, mpId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, created_by_id)
           VALUES ($1, $2, $3, 50000, 'EGP', 'APPLY', $4)`,
          [applyAllocId, payRecvLineId, chargeRecvLineId, userId]
        );
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'إعادة تصنيف', 'سبب اختباري', $2, $3, NOW(), $3)`,
          [adjTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 20000, 'EGP', $4, $5)`,
          [crypto.randomUUID(), adjTxId, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), advAcctId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, releases_allocation_id, adjustment_transaction_id, created_by_id)
           VALUES ($1, $2, $3, 20000, 'EGP', 'RELEASE', $4, $5, $6)`,
          [crypto.randomUUID(), payRecvLineId, chargeRecvLineId, applyAllocId, adjTxId, userId]
        );
        await c.query('COMMIT');

        // Attempting to reverse FEE_PAYMENT while FEE_ADJUSTMENT RELEASE is active must be rejected
        await c.query('BEGIN');
        await expect(
          c.query(
            `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
             VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 50000, $2, 'عكس مرفوض', 'سبب', $3, $4, NOW(), $4)`,
            [crypto.randomUUID(), payTxId, matterId, userId]
          )
        ).rejects.toThrow(/active FEE_ADJUSTMENT reclassification/i);
        await c.query('ROLLBACK');

        // Raw SQL REFUND of 40000 on 50000 payment with 20000 reclassified must be rejected
        const badRefundId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 40000, 'CASH', $2, 'رد زائد', 'سبب', $3, $4, NOW(), $4)`,
          [badRefundId, payTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 40000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 40000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), badRefundId, feeRecvAcctId, matterId, mpId, payRecvLineId, crypto.randomUUID(), cashAcctId]
        );
        await expect(c.query('COMMIT')).rejects.toThrow(/exceeds remaining unallocated balance/i);
        await c.query('ROLLBACK').catch(() => {});

        // Reversing FEE_ADJUSTMENT first unblocks reversing FEE_PAYMENT
        const revAdjId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 20000, $2, 'عكس إعادة التصنيف', 'سبب', $3, $4, NOW(), $4)`,
          [revAdjId, adjTxId, matterId, userId]
        );
        const adjLines = await c.query<{ id: string; account_id: string; side: string; amount_piastres: string; matter_id: string | null; client_matter_party_id: string | null }>(
          `SELECT id, account_id, side::text, amount_piastres::text, matter_id, client_matter_party_id FROM public."money_line" WHERE transaction_id = $1`,
          [adjTxId]
        );
        for (const al of adjLines.rows) {
          await c.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
             VALUES ($1, $2, $3, $4::"MoneyLineSide", $5, 'EGP', $6, $7, $8)`,
            [crypto.randomUUID(), revAdjId, al.account_id, al.side === 'DEBIT' ? 'CREDIT' : 'DEBIT', al.amount_piastres, al.matter_id, al.client_matter_party_id, al.id]
          );
        }
        await c.query('COMMIT');

        const revPayId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'CASH', $2, 'عكس التحصيل', 'سبب', $3, $4, NOW(), $4)`,
          [revPayId, payTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'CREDIT', 50000, 'EGP', NULL, NULL, $4),
                  ($5, $2, $6, 'DEBIT', 50000, 'EGP', $7, $8, $9)`,
          [crypto.randomUUID(), revPayId, cashAcctId, payCashLineId, crypto.randomUUID(), feeRecvAcctId, matterId, mpId, payRecvLineId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, releases_allocation_id, adjustment_transaction_id, created_by_id)
           VALUES ($1, $2, $3, 50000, 'EGP', 'RELEASE', $4, $5, $6)`,
          [crypto.randomUUID(), payRecvLineId, chargeRecvLineId, applyAllocId, revPayId, userId]
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('upgrades 20261206040000 -> 20261206050000_t15_review_fixes and enforces FEE_ADJUSTMENT refund guard', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name < '20261206050000_t15_review_fixes';
        })
        .sort();

      expect(priorMigrations).toContain('20261206040000_t15_audit_hardening');

      for (const name of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, name, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
        const resolved = runPrismaCli(['migrate', 'resolve', '--applied', name], db.url);
        expect(resolved.status, `${name}: ${resolved.stderr}`).toBe(0);
      }

      const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const feeRecvAcctId = crypto.randomUUID();
      const feeBasisAcctId = crypto.randomUUID();
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي مراجعة T15', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15.rev.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل مراجعة T15', 'موكل مراجعة t15', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1505', 'ملف مراجعة T15', 'ملف مراجعة t15', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $2, $3, NULL, 'EGP'),
                ($4, 'FEE_BASIS', $2, $3, NULL, 'EGP'),
                ($5, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'),
                ($6, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [feeRecvAcctId, matterId, mpId, feeBasisAcctId, advAcctId, cashAcctId]
      );

      const redAdjId = crypto.randomUUID();
      const reclassAdjId = crypto.randomUUID();
      const reclassAdvLineId = crypto.randomUUID();

      const c = await db.pool.connect();
      try {
        // FEE_REDUCTION (no CLIENT_ADVANCE CREDIT line) -> REFUND must be blocked
        const redOpenChargeTxId = crypto.randomUUID();
        const redOpenChargeRecvLineId = crypto.randomUUID();
        const redAdjCreditLineId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'رسوم للتخفيض', $2, $3, NOW(), $3)`,
          [redOpenChargeTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', $4, $5)`,
          [redOpenChargeRecvLineId, redOpenChargeTxId, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), feeBasisAcctId]
        );
        await c.query('COMMIT');

        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'تخفيض أتعاب', 'سبب', $2, $3, NOW(), $3)`,
          [redAdjId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', $4, $5)`,
          [crypto.randomUUID(), redAdjId, feeBasisAcctId, matterId, mpId, redAdjCreditLineId, feeRecvAcctId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, action, amount_piastres, receivable_line_id, settlement_line_id, created_by_id)
           VALUES ($1, 'APPLY', 10000, $2, $3, $4)`,
          [crypto.randomUUID(), redOpenChargeRecvLineId, redAdjCreditLineId, userId]
        );
        await c.query('COMMIT');

        await expect(
          c.query(
            `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
             VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 5000, 'CASH', $2, 'رد مرفوض', 'سبب', $3, $4, NOW(), $4)`,
            [crypto.randomUUID(), redAdjId, matterId, userId]
          )
        ).rejects.toThrow(/without a CLIENT_ADVANCE CREDIT line/i);

        // RECLASSIFY_FEE_TO_ADVANCE (with CLIENT_ADVANCE CREDIT line + RELEASE allocation) -> REFUND must succeed
        const feeAgrTxId = crypto.randomUUID();
        const feeRecLineId = crypto.randomUUID();
        const feePayTxId = crypto.randomUUID();
        const feeSettleLineId = crypto.randomUUID();
        const applyAllocId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'اتفاق أتعاب', $2, $3, NOW(), $3)`,
          [feeAgrTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 20000, 'EGP', $4, $5)`,
          [feeRecLineId, feeAgrTxId, feeRecvAcctId, matterId, mpId, crypto.randomUUID(), feeBasisAcctId]
        );
        await c.query('COMMIT');

        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_PAYMENT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'CASH', 'سداد أتعاب', $2, $3, NOW(), $3)`,
          [feePayTxId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', NULL, NULL),
                  ($4, $2, $5, 'CREDIT', 20000, 'EGP', $6, $7)`,
          [crypto.randomUUID(), feePayTxId, cashAcctId, feeSettleLineId, feeRecvAcctId, matterId, mpId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, action, amount_piastres, receivable_line_id, settlement_line_id, created_by_id)
           VALUES ($1, 'APPLY', 20000, $2, $3, $4)`,
          [applyAllocId, feeRecLineId, feeSettleLineId, userId]
        );
        await c.query('COMMIT');

        const reclassFeeDebitLineId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_ADJUSTMENT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'إعادة تصنيف', 'سبب', $2, $3, NOW(), $3)`,
          [reclassAdjId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 20000, 'EGP', $4, $5)`,
          [reclassFeeDebitLineId, reclassAdjId, feeRecvAcctId, matterId, mpId, reclassAdvLineId, advAcctId]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, action, amount_piastres, receivable_line_id, settlement_line_id, releases_allocation_id, adjustment_transaction_id, created_by_id)
           VALUES ($1, 'RELEASE', 20000, $2, $3, $4, $5, $6)`,
          [crypto.randomUUID(), feeRecLineId, feeSettleLineId, applyAllocId, reclassAdjId, userId]
        );
        await c.query('COMMIT');

        const refundOkId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'CASH', $2, 'رد من إعادة تصنيف', 'سبب', $3, $4, NOW(), $4)`,
          [refundOkId, reclassAdjId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 10000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), refundOkId, advAcctId, matterId, mpId, reclassAdvLineId, crypto.randomUUID(), cashAcctId]
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 120000);

  it('20261207000000_t15_full_review_remediation excludes reversed refunds from advance cap and enforces per-source CLIENT_ADVANCE refund cap', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name < '20261207000000_t15_full_review_remediation';
        })
        .sort();

      expect(priorMigrations).toContain('20261206050000_t15_review_fixes');

      for (const name of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, name, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
        const resolved = runPrismaCli(['migrate', 'resolve', '--applied', name], db.url);
        expect(resolved.status, `${name}: ${resolved.stderr}`).toBe(0);
      }

      const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      const userId = crypto.randomUUID();
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpId = crypto.randomUUID();
      const advAcctId = crypto.randomUUID();
      const cashAcctId = crypto.randomUUID();
      const expAcctId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي 20261207', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15.remed.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل 20261207', 'موكل 20261207', NOW(), NOW(), $2, $2)`,
        [partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1507', 'ملف 20261207', 'ملف 20261207', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $2, $3, 'CLIENT', true, true, NOW(), NOW(), $4, $4)`,
        [mpId, matterId, partyId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'CLIENT_ADVANCE', $2, $3, NULL, 'EGP'),
                ($4, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP'),
                ($5, 'EXPENSE_RECEIVABLE', $2, $3, NULL, 'EGP')`,
        [advAcctId, matterId, mpId, cashAcctId, expAcctId]
      );

      const adv1Id = crypto.randomUUID();
      const adv1CreditLineId = crypto.randomUUID();
      const adv1ExtraLineId = crypto.randomUUID();

      const c = await db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'MIXED_RECEIPT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'CASH', 'إيصال مجمع بدفعتين', $2, $3, NOW(), $3)`,
          [adv1Id, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', NULL, NULL),
                  ($4, $2, $5, 'CREDIT', 10000, 'EGP', $6, $7),
                  ($8, $2, $5, 'CREDIT', 10000, 'EGP', $6, $7)`,
          [crypto.randomUUID(), adv1Id, cashAcctId, adv1CreditLineId, advAcctId, matterId, mpId, adv1ExtraLineId]
        );
        await c.query('COMMIT');

        // Per-source CLIENT_ADVANCE refund cap: 15,000 against adv1 (only 10,000) must fail
        const overRefId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 15000, 'CASH', $2, 'رد زائد', 'سبب', $3, $4, NOW(), $4)`,
          [overRefId, adv1Id, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 15000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 15000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), overRefId, advAcctId, matterId, mpId, adv1CreditLineId, crypto.randomUUID(), cashAcctId]
        );
        await expect(c.query('COMMIT')).rejects.toThrow(/out of bounds|exceeds remaining advance source capacity/i);
        await c.query('ROLLBACK');

        // Valid REFUND 10,000 -> REVERSAL -> ADVANCE_SPEND 10,000 against adv1CreditLineId must succeed
        const refId = crypto.randomUUID();
        const refDebitLineId = crypto.randomUUID();
        const refCashLineId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'CASH', $2, 'رد كامل', 'سبب', $3, $4, NOW(), $4)`,
          [refId, adv1Id, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 10000, 'EGP', NULL, NULL, NULL)`,
          [refDebitLineId, refId, advAcctId, matterId, mpId, adv1CreditLineId, refCashLineId, cashAcctId]
        );
        await c.query('COMMIT');

        const revId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 10000, $2, 'عكس رد', 'سبب', $3, $4, NOW(), $4)`,
          [revId, refId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'CREDIT', 10000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'DEBIT', 10000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), revId, advAcctId, matterId, mpId, refDebitLineId, crypto.randomUUID(), cashAcctId]
        );
        await c.query('COMMIT');

        const spendId = crypto.randomUUID();
        const spendAdvDebitLineId = crypto.randomUUID();
        const spendTargetLineId = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_SPEND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'صرف بعد عكس الرد', $2, $3, NOW(), $3)`,
          [spendId, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', NULL, NULL)`,
          [spendAdvDebitLineId, spendId, advAcctId, matterId, mpId, spendTargetLineId, cashAcctId]
        );
        await c.query(
          `INSERT INTO public."advance_application" (id, advance_source_credit_line_id, advance_debit_line_id, target_line_id, amount_piastres, created_by_id)
           VALUES ($1, $2, $3, $4, 10000, $5)`,
          [crypto.randomUUID(), adv1CreditLineId, spendAdvDebitLineId, spendTargetLineId, userId]
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 240000);

  it('20261207010000_t15_deep_audit_remediation enforces reversal, matter parity, opening duplicate, refund line, and advance bounds triggers', async () => {
    const db = await createDedicatedTestDatabase('mig_20261207010000_audit_test');
    try {
      const deploy = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deploy.status, deploy.stderr).toBe(0);

      const c = await db.pool.connect();
      try {
        const userId = crypto.randomUUID();
        const partyId = crypto.randomUUID();
        const matterId1 = crypto.randomUUID();
        const matterId2 = crypto.randomUUID();
        const mpId1 = crypto.randomUUID();
        const mpId2 = crypto.randomUUID();

        await c.query(
          `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
           VALUES ($1, 'محامي المراجعة', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
          [userId, `mig_audit.${crypto.randomUUID().slice(0, 6)}@example.test`]
        );
        await c.query(
          `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
           VALUES ($1, 'PERSON', 'موكل المراجعة', 'موكل المراجعة', NOW(), NOW(), $2, $2)`,
          [partyId, userId]
        );
        await c.query(
          `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
           VALUES ($1, 'MIG-AUD-1', 'قضية ١', 'قضية ١', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $3, $3),
                  ($2, 'MIG-AUD-2', 'قضية ٢', 'قضية ٢', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $3, $3)`,
          [matterId1, matterId2, userId]
        );
        await c.query(
          `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
           VALUES ($1, $3, $5, 'CLIENT', true, true, NOW(), NOW(), $6, $6),
                  ($2, $4, $5, 'CLIENT', true, true, NOW(), NOW(), $6, $6)`,
          [mpId1, mpId2, matterId1, matterId2, partyId, userId]
        );

        const bridgeId = crypto.randomUUID();
        const cashId = crypto.randomUUID();
        const feeRecId = crypto.randomUUID();
        const feeBasisId = crypto.randomUUID();
        const advId = crypto.randomUUID();
        const advId2 = crypto.randomUUID();

        await c.query(
          `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
           VALUES ($1, 'OPENING_BRIDGE', NULL, NULL, NULL, 'EGP'),
                  ($2, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP'),
                  ($3, 'FEE_RECEIVABLE', $4, $5, NULL, 'EGP'),
                  ($6, 'FEE_BASIS', $4, $5, NULL, 'EGP'),
                  ($7, 'CLIENT_ADVANCE', $4, $5, NULL, 'EGP'),
                  ($8, 'CLIENT_ADVANCE', $9, $10, NULL, 'EGP')`,
          [bridgeId, cashId, feeRecId, matterId1, mpId1, feeBasisId, advId, advId2, matterId2, mpId2]
        );

        // 1. Duplicate OPENING_BALANCE reference on same matter rejected at commit (M6)
        const ob1 = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reference, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'OPENING_BALANCE', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'افتتاحي 1', 'DUP-REF-1', $2, $3, NOW(), $3)`,
          [ob1, matterId1, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', NULL, NULL)`,
          [crypto.randomUUID(), ob1, feeRecId, matterId1, mpId1, crypto.randomUUID(), bridgeId]
        );
        await c.query('COMMIT');

        const obDup = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, reference, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'OPENING_BALANCE', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'افتتاحي مكرر', 'DUP-REF-1', $2, $3, NOW(), $3)`,
          [obDup, matterId1, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 10000, 'EGP', NULL, NULL)`,
          [crypto.randomUUID(), obDup, feeRecId, matterId1, mpId1, crypto.randomUUID(), bridgeId]
        );
        await expect(c.query('COMMIT')).rejects.toThrow(/duplicate|opening|DUP-REF-1/i);
        await c.query('ROLLBACK');

        // 2. Matter-parity trigger rejects matter_id mismatch between line and header (C3)
        const badTx = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_RECEIPT', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'دفعة', $2, $3, NOW(), $3)`,
          [badTx, matterId1, userId]
        );
        await expect(
          c.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
             VALUES ($1, $2, $3, 'CREDIT', 10000, 'EGP', $4, $5)`,
            [crypto.randomUUID(), badTx, advId2, matterId2, mpId2]
          )
        ).rejects.toThrow();
        await c.query('ROLLBACK');

        // 3. Reversal-of-reversal rejected by trg_money_transaction_reversal_guard (C1)
        const advTx = crypto.randomUUID();
        const advCreditLine = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'ADVANCE_RECEIPT', 'POSTED', CURRENT_DATE, 'EGP', 20000, 'CASH', 'دفعة للتحقق', $2, $3, NOW(), $3)`,
          [advTx, matterId1, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'CREDIT', 20000, 'EGP', $4, $5),
                  ($6, $2, $7, 'DEBIT', 20000, 'EGP', NULL, NULL)`,
          [advCreditLine, advTx, advId, matterId1, mpId1, crypto.randomUUID(), cashId]
        );
        await c.query('COMMIT');

        // 4. REFUND line targeting FEE_BASIS or CASH_CLEARING DEBIT rejected by trg_money_line_integrity (C2)
        const badRefTx = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 5000, 'CASH', $2, 'رد غير صالح', 'سبب', $3, $4, NOW(), $4)`,
          [badRefTx, advTx, matterId1, userId]
        );
        await expect(
          c.query(
            `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
             VALUES ($1, $2, $3, 'DEBIT', 5000, 'EGP', $4, $5, $6)`,
            [crypto.randomUUID(), badRefTx, feeBasisId, matterId1, mpId1, advCreditLine]
          )
        ).rejects.toThrow();
        await c.query('ROLLBACK');

        const revTx = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 20000, $2, 'عكس', 'سبب', $3, $4, NOW(), $4)`,
          [revTx, advTx, matterId1, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 20000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 20000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), revTx, advId, matterId1, mpId1, advCreditLine, crypto.randomUUID(), cashId]
        );
        await c.query('COMMIT');

        await expect(
          c.query(
            `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, reversal_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
             VALUES ($1, 'REVERSAL', 'POSTED', CURRENT_DATE, 'EGP', 20000, $2, 'عكس العكس', 'سبب', $3, $4, NOW(), $4)`,
            [crypto.randomUUID(), revTx, matterId1, userId]
          )
        ).rejects.toThrow();
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 240000);

  it('20261207020000_t15_final_audit_remediation enforces REFUND RELEASE bounds and cross-line guard', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations');
      const priorMigrations = fs
        .readdirSync(migrationsRoot)
        .filter((name) => {
          const sqlPath = path.join(migrationsRoot, name, 'migration.sql');
          return fs.existsSync(sqlPath) && name < '20261207020000_t15_final_audit_remediation';
        })
        .sort();

      expect(priorMigrations).toContain('20261207010000_t15_deep_audit_remediation');

      for (const name of priorMigrations) {
        const sql = fs.readFileSync(path.join(migrationsRoot, name, 'migration.sql'), 'utf-8');
        await db.pool.query(sql);
        const resolved = runPrismaCli(['migrate', 'resolve', '--applied', name], db.url);
        expect(resolved.status, `${name}: ${resolved.stderr}`).toBe(0);
      }

      const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
      expect(deployRes.status, deployRes.stderr).toBe(0);

      const userId = crypto.randomUUID();
      const partyA = crypto.randomUUID();
      const partyB = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const mpA = crypto.randomUUID();
      const mpB = crypto.randomUUID();
      const feeRecvA = crypto.randomUUID();
      const feeBasisA = crypto.randomUUID();
      const feeRecvB = crypto.randomUUID();
      const feeBasisB = crypto.randomUUID();
      const cashId = crypto.randomUUID();

      await db.pool.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "credentialVersion", "createdAt", "updatedAt")
         VALUES ($1, 'محامي فحص نهائي', $2, true, 'OWNER', true, 1, NOW(), NOW())`,
        [userId, `t15.final.${crypto.randomUUID().slice(0, 6)}@lawoffice.test`]
      );
      await db.pool.query(
        `INSERT INTO public."party" (id, kind, name, "nameNormalized", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, 'PERSON', 'موكل أ', 'موكل ا', NOW(), NOW(), $3, $3),
                ($2, 'PERSON', 'موكل ب', 'موكل ب', NOW(), NOW(), $3, $3)`,
        [partyA, partyB, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter" (id, "fileCode", title, "titleNormalized", kind, status, "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, '2026/1599', 'ملف فحص نهائي', 'ملف فحص نهائي', 'LITIGATION', 'ACTIVE', NOW(), NOW(), $2, $2)`,
        [matterId, userId]
      );
      await db.pool.query(
        `INSERT INTO public."matter_party" (id, "matterId", "partyId", role, "isPrimaryContact", "billingEnabled", "createdAt", "updatedAt", "createdById", "updatedById")
         VALUES ($1, $3, $4, 'CLIENT', true, true, NOW(), NOW(), $6, $6),
                ($2, $3, $5, 'CLIENT', false, true, NOW(), NOW(), $6, $6)`,
        [mpA, mpB, matterId, partyA, partyB, userId]
      );
      await db.pool.query(
        `INSERT INTO public."money_account" (id, type, matter_id, client_matter_party_id, cash_method, currency)
         VALUES ($1, 'FEE_RECEIVABLE', $3, $4, NULL, 'EGP'),
                ($2, 'FEE_BASIS', $3, $4, NULL, 'EGP'),
                ($5, 'FEE_RECEIVABLE', $3, $6, NULL, 'EGP'),
                ($7, 'FEE_BASIS', $3, $6, NULL, 'EGP'),
                ($8, 'CASH_CLEARING', NULL, NULL, 'CASH', 'EGP')`,
        [feeRecvA, feeBasisA, matterId, mpA, feeRecvB, mpB, feeBasisB, cashId]
      );

      const c = await db.pool.connect();
      try {
        // Seed two fee charges (A: 500 EGP, B: 500 EGP) and a MIXED_RECEIPT settling both (500 + 500 = 1000 EGP)
        const chTxA = crypto.randomUUID();
        const chLineA = crypto.randomUUID();
        const chTxB = crypto.randomUUID();
        const chLineB = crypto.randomUUID();
        const mixTx = crypto.randomUUID();
        const mixSettleA = crypto.randomUUID();
        const mixSettleB = crypto.randomUUID();
        const allocA = crypto.randomUUID();
        const allocB = crypto.randomUUID();

        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'قسط أ', $3, $4, NOW(), $4),
                  ($2, 'FEE_CHARGE', 'POSTED', CURRENT_DATE, 'EGP', 50000, 'قسط ب', $3, $4, NOW(), $4)`,
          [chTxA, chTxB, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 50000, 'EGP', $4, $5),
                  ($6, $2, $7, 'CREDIT', 50000, 'EGP', $4, $5),
                  ($8, $9, $10, 'DEBIT', 50000, 'EGP', $4, $11),
                  ($12, $9, $13, 'CREDIT', 50000, 'EGP', $4, $11)`,
          [
            chLineA,
            chTxA,
            feeRecvA,
            matterId,
            mpA,
            crypto.randomUUID(),
            feeBasisA,
            chLineB,
            chTxB,
            feeRecvB,
            mpB,
            crypto.randomUUID(),
            feeBasisB,
          ]
        );
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, description, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'MIXED_RECEIPT', 'POSTED', CURRENT_DATE, 'EGP', 100000, 'CASH', 'إيصال مجمع', $2, $3, NOW(), $3)`,
          [mixTx, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id)
           VALUES ($1, $2, $3, 'DEBIT', 100000, 'EGP', NULL, NULL),
                  ($4, $2, $5, 'CREDIT', 50000, 'EGP', $6, $7),
                  ($8, $2, $9, 'CREDIT', 50000, 'EGP', $6, $10)`,
          [
            crypto.randomUUID(),
            mixTx,
            cashId,
            mixSettleA,
            feeRecvA,
            matterId,
            mpA,
            mixSettleB,
            feeRecvB,
            mpB,
          ]
        );
        await c.query(
          `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, created_by_id)
           VALUES ($1, $2, $3, 50000, 'EGP', 'APPLY', $4),
                  ($5, $6, $7, 50000, 'EGP', 'APPLY', $4)`,
          [allocA, mixSettleA, chLineA, userId, allocB, mixSettleB, chLineB]
        );
        await c.query('COMMIT');

        // 1. REFUND of 100 EGP on line A attempting to RELEASE 200 EGP on line A must be rejected
        const refOver = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'CASH', $2, 'رد أ', 'سبب', $3, $4, NOW(), $4)`,
          [refOver, mixTx, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 10000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), refOver, feeRecvA, matterId, mpA, mixSettleA, crypto.randomUUID(), cashId]
        );
        await expect(
          c.query(
            `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, releases_allocation_id, adjustment_transaction_id, created_by_id)
             VALUES ($1, $2, $3, 20000, 'EGP', 'RELEASE', $4, $5, $6)`,
            [crypto.randomUUID(), mixSettleA, chLineA, allocA, refOver, userId]
          )
        ).rejects.toThrow(/exceeds REFUND debit line amount/i);
        await c.query('ROLLBACK');

        // 2. REFUND of 100 EGP on line A attempting to RELEASE line B's allocation must be rejected
        const refCross = crypto.randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO public."money_transaction" (id, kind, status, transaction_date, currency, total_amount_piastres, payment_method, refund_of_id, description, reason, matter_id, posted_by_id, posted_at, created_by_id)
           VALUES ($1, 'REFUND', 'POSTED', CURRENT_DATE, 'EGP', 10000, 'CASH', $2, 'رد متقاطع', 'سبب', $3, $4, NOW(), $4)`,
          [refCross, mixTx, matterId, userId]
        );
        await c.query(
          `INSERT INTO public."money_line" (id, transaction_id, account_id, side, amount_piastres, currency, matter_id, client_matter_party_id, original_line_id)
           VALUES ($1, $2, $3, 'DEBIT', 10000, 'EGP', $4, $5, $6),
                  ($7, $2, $8, 'CREDIT', 10000, 'EGP', NULL, NULL, NULL)`,
          [crypto.randomUUID(), refCross, feeRecvA, matterId, mpA, mixSettleA, crypto.randomUUID(), cashId]
        );
        await expect(
          c.query(
            `INSERT INTO public."money_allocation" (id, settlement_line_id, receivable_line_id, amount_piastres, currency, action, releases_allocation_id, adjustment_transaction_id, created_by_id)
             VALUES ($1, $2, $3, 10000, 'EGP', 'RELEASE', $4, $5, $6)`,
            [crypto.randomUUID(), mixSettleB, chLineB, allocB, refCross, userId]
          )
        ).rejects.toThrow(/requires a matching DEBIT line/i);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch((err) => {
        console.warn('[migration-upgrade.test] db.drop() failed:', err);
      });
    }
  }, 240000);
});

describe('T16 export_job migration upgrade and CHECK constraints (T16)', () => {
  it('upgrades to 20261208000000_t16_export_jobs and enforces DB CHECK constraints', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const allMigrations = fs
        .readdirSync(migrationsDir)
        .filter((n) => fs.existsSync(path.join(migrationsDir, n, 'migration.sql')))
        .sort();

      const t15Idx = allMigrations.indexOf('20261207010000_t15_deep_audit_remediation');
      const t16Idx = allMigrations.indexOf('20261208000000_t16_export_jobs');
      expect(t15Idx).toBeGreaterThan(-1);
      expect(t16Idx).toBeGreaterThan(t15Idx);

      const c = await db.pool.connect();
      try {
        for (let i = 0; i < t16Idx; i++) {
          const sql = fs.readFileSync(path.join(migrationsDir, allMigrations[i]!, 'migration.sql'), 'utf8');
          await c.query(sql);
        }

        const userId = crypto.randomUUID();
        await c.query(
          `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "updatedAt")
           VALUES ($1, 'أحمد المحامي', 't16.upgrade@office.eg', true, 'OWNER', true, NOW())`,
          [userId]
        );

        const t16Sql = fs.readFileSync(path.join(migrationsDir, allMigrations[t16Idx]!, 'migration.sql'), 'utf8');
        await c.query(t16Sql);

        // 1. READY without storage_key / expires_at fails export_job_ready_fields_chk
        await expect(
          c.query(
            `INSERT INTO public."export_job" (id, report_type, format, status, requested_by_id, requested_by_name, scope, filter_summary)
             VALUES ($1, 'HEARING_LIST', 'PDF', 'READY', $2, 'أحمد المحامي', '{}'::jsonb, 'اختبار')`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/export_job_ready_fields_chk/);

        // 2. FAILED with non-null storage_key fails export_job_non_ready_no_storage_chk
        await expect(
          c.query(
            `INSERT INTO public."export_job" (id, report_type, format, status, requested_by_id, requested_by_name, scope, filter_summary, storage_key)
             VALUES ($1, 'HEARING_LIST', 'PDF', 'FAILED', $2, 'أحمد المحامي', '{}'::jsonb, 'اختبار', 'e/2026/12/bad.pdf')`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/export_job_non_ready_no_storage_chk/);

        // 3. size_bytes <= 0 fails export_job_size_positive_chk
        await expect(
          c.query(
            `INSERT INTO public."export_job" (id, report_type, format, status, requested_by_id, requested_by_name, scope, filter_summary, size_bytes)
             VALUES ($1, 'HEARING_LIST', 'PDF', 'EXPIRED', $2, 'أحمد المحامي', '{}'::jsonb, 'اختبار', 0)`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/export_job_size_positive_chk/);

        // 4. Valid QUEUED row succeeds
        await c.query(
          `INSERT INTO public."export_job" (id, report_type, format, status, requested_by_id, requested_by_name, scope, filter_summary)
           VALUES ($1, 'HEARING_LIST', 'PDF', 'QUEUED', $2, 'أحمد المحامي', '{}'::jsonb, 'اختبار')`,
          [crypto.randomUUID(), userId]
        );
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch(() => {});
    }
  }, 180000);
});

describe('T17 import_batch / import_row / import_source_link migration upgrade and CHECK constraints (T17)', () => {
  it('upgrades to 20261210010000_t17_csv_import and enforces DB CHECK and partial unique constraints', async () => {
    const db = await createDedicatedTestDatabase();
    try {
      const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
      const allMigrations = fs
        .readdirSync(migrationsDir)
        .filter((n) => fs.existsSync(path.join(migrationsDir, n, 'migration.sql')))
        .sort();

      const t16Idx = allMigrations.indexOf('20261208000000_t16_export_jobs');
      const t17Idx = allMigrations.indexOf('20261210010000_t17_csv_import');
      expect(t16Idx).toBeGreaterThan(-1);
      expect(t17Idx).toBeGreaterThan(t16Idx);

      const c = await db.pool.connect();
      try {
        for (let i = 0; i < t17Idx; i++) {
          const sql = fs.readFileSync(path.join(migrationsDir, allMigrations[i]!, 'migration.sql'), 'utf8');
          await c.query(sql);
        }

        const userId = crypto.randomUUID();
        await c.query(
          `INSERT INTO public."user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "updatedAt")
           VALUES ($1, 'أحمد المحامي', 't17.upgrade@office.eg', true, 'OWNER', true, NOW())`,
          [userId]
        );

        const t17Sql = fs.readFileSync(path.join(migrationsDir, allMigrations[t17Idx]!, 'migration.sql'), 'utf8');
        await c.query(t17Sql);

        // 1. file_size_bytes <= 0 fails import_batch_file_size_positive_chk
        await expect(
          c.query(
            `INSERT INTO public."import_batch" (id, source_namespace, original_filename, file_sha256, file_size_bytes, column_mapping, owner_id, owner_name, expires_at)
             VALUES ($1, 'ns-1', 'bad.csv', 'abc', 0, '{}'::jsonb, $2, 'أحمد المحامي', NOW() + interval '7 days')`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/import_batch_file_size_positive_chk/);

        // 2. EXPIRED with non-null staging_storage_key fails import_batch_expired_no_storage_chk
        await expect(
          c.query(
            `INSERT INTO public."import_batch" (id, source_namespace, original_filename, file_sha256, file_size_bytes, staging_storage_key, status, column_mapping, owner_id, owner_name, expires_at)
             VALUES ($1, 'ns-1', 'exp.csv', 'abc', 100, 'i/2026/12/exp.csv', 'EXPIRED', '{}'::jsonb, $2, 'أحمد المحامي', NOW())`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/import_batch_expired_no_storage_chk/);

        const batchId = crypto.randomUUID();
        await c.query(
          `INSERT INTO public."import_batch" (id, source_namespace, original_filename, file_sha256, file_size_bytes, staging_storage_key, status, column_mapping, owner_id, owner_name, expires_at)
           VALUES ($1, 'ns-1', 'ok.csv', 'abc', 128, 'i/2026/12/ok.csv', 'VALIDATED', '{}'::jsonb, $2, 'أحمد المحامي', NOW() + interval '7 days')`,
          [batchId, userId]
        );

        // 3. COMMITTED import_row without result_matter_id fails import_row_committed_has_matter_chk
        await expect(
          c.query(
            `INSERT INTO public."import_row" (id, batch_id, row_number, source_row_id, row_hash, status)
             VALUES ($1, $2, 1, 'R-1', 'hash1', 'COMMITTED')`,
            [crypto.randomUUID(), batchId]
          )
        ).rejects.toThrow(/import_row_committed_has_matter_chk/);

        // 4. Partial unique index rejects two active (is_duplicate_in_batch=false) rows with same source_row_id
        const rowId1 = crypto.randomUUID();
        await c.query(
          `INSERT INTO public."import_row" (id, batch_id, row_number, source_row_id, row_hash, is_duplicate_in_batch, status)
           VALUES ($1, $2, 1, 'R-1', 'hash1', false, 'PENDING')`,
          [rowId1, batchId]
        );
        await expect(
          c.query(
            `INSERT INTO public."import_row" (id, batch_id, row_number, source_row_id, row_hash, is_duplicate_in_batch, status)
             VALUES ($1, $2, 2, 'R-1', 'hash1', false, 'PENDING')`,
            [crypto.randomUUID(), batchId]
          )
        ).rejects.toThrow(/import_row_batch_entity_source_active_key/);

        // 5. Negative total_rows fails import_batch_counts_non_negative_chk
        await expect(
          c.query(
            `INSERT INTO public."import_batch" (id, source_namespace, original_filename, file_sha256, file_size_bytes, total_rows, column_mapping, owner_id, owner_name, expires_at)
             VALUES ($1, 'ns-1', 'neg.csv', 'abc', 100, -1, '{}'::jsonb, $2, 'أحمد المحامي', NOW() + interval '7 days')`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/import_batch_counts_non_negative_chk/);

        // 6. staging_cleaned_up_at IS NOT NULL with non-null staging_storage_key fails import_batch_cleaned_no_storage_chk
        await expect(
          c.query(
            `INSERT INTO public."import_batch" (id, source_namespace, original_filename, file_sha256, file_size_bytes, staging_storage_key, staging_cleaned_up_at, column_mapping, owner_id, owner_name, expires_at)
             VALUES ($1, 'ns-1', 'cleaned.csv', 'abc', 100, 'i/2026/12/cleaned.csv', NOW(), '{}'::jsonb, $2, 'أحمد المحامي', NOW() + interval '7 days')`,
            [crypto.randomUUID(), userId]
          )
        ).rejects.toThrow(/import_batch_cleaned_no_storage_chk/);

        // 7. row_number <= 0 fails import_row_row_number_positive_chk
        await expect(
          c.query(
            `INSERT INTO public."import_row" (id, batch_id, row_number, source_row_id, row_hash, status)
             VALUES ($1, $2, 0, 'R-ZERO', 'hash0', 'PENDING')`,
            [crypto.randomUUID(), batchId]
          )
        ).rejects.toThrow(/import_row_row_number_positive_chk/);

        // 8. Empty/whitespace source_namespace fails import_source_link_non_empty_chk
        await expect(
          c.query(
            `INSERT INTO public."import_source_link" (id, source_namespace, entity_type, source_row_id, target_id, payload_hash, import_batch_id, import_row_id, created_by_id)
             VALUES ($1, '   ', 'MATTER', 'R-1', 'target-1', 'hash1', $2, $3, $4)`,
            [crypto.randomUUID(), batchId, rowId1, userId]
          )
        ).rejects.toThrow(/import_source_link_non_empty_chk/);
      } finally {
        c.release();
      }
    } finally {
      await db.drop().catch(() => {});
    }
  }, 180000);
});
