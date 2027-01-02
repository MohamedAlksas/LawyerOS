import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { verifySchemaEquivalence } from '@/cli/baseline-identity';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { createDedicatedTestDatabase } from '../../../helpers/test-db';
import { recordStrongAuthProof } from '@/modules/identity/passkeys';
import { manageTeam, TeamConflict } from '@/modules/identity/team/service';
import { enrollLawyer } from '@/modules/identity/team/enrollment';
import { presetPolicy } from '@/modules/identity/team/policy';
import { type Actor, AuthorizationError } from '@/modules/identity/types';
import { POST } from '@/app/api/team/route';
import { admitLawyerSession, lawyerScope } from '@/modules/identity/team/access';
import {
  hashRememberedBrowserToken,
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
} from '@/modules/identity/remembered-browsers';

vi.mock('@/modules/identity/team/gate', () => ({ requireTeam: () => {}, teamEnabled: () => true }));

const owner: Actor = {
  id: randomUUID(),
  role: 'OWNER',
  name: 'مالك تجريبي',
  email: 'owner@example.test',
  sessionId: randomUUID(),
  twoFactorVerified: true,
};
const policy = presetPolicy('office');
const invite = { operation: 'invite', name: 'محام تجريبي', email: 'lawyer@example.test', policy };
let database: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
let db: PrismaClient;
const prior = globalThis.__lawoffice_prisma;
beforeAll(async () => {
  database = await createDedicatedTestDatabase();
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: database.url },
    stdio: 'pipe',
  });
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.url }) });
  globalThis.__lawoffice_prisma = db;
  await db.user.create({
    data: {
      id: owner.id,
      role: 'OWNER',
      name: owner.name,
      email: owner.email,
      twoFactorEnabled: true,
    },
  });
  await db.officeBootstrap.create({ data: { id: 'singleton', ownerId: owner.id, isClosed: true } });
  await db.session.create({
    data: {
      id: owner.sessionId,
      token: randomUUID(),
      userId: owner.id,
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  await recordStrongAuthProof(db, {
    sessionId: owner.sessionId,
    userId: owner.id,
    credentialVersion: 1,
    method: 'password_totp',
    verifiedAt: new Date(),
    freshUntil: new Date(Date.now() + 540000),
  });
}, 120000);
afterAll(async () => {
  globalThis.__lawoffice_prisma = prior;
  await db?.$disconnect();
  await database?.drop();
}, 60000);

async function issue(email: string) {
  const issued = await manageTeam(owner, { ...invite, email });
  if (!('token' in issued) || !issued.token || !issued.member)
    throw new Error('invitation missing');
  return { token: issued.token, memberId: issued.member.id, revision: issued.member.revision };
}

it('checks the role contract against completed, pinned history and rejects a restored owner default', async () => {
  const client = new Client({ connectionString: database.url });
  await client.connect();
  try {
    expect((await verifySchemaEquivalence(client)).errors).toEqual([]);
    await client.query('BEGIN');
    await client.query(`ALTER TABLE "user" ALTER COLUMN role SET DEFAULT 'OWNER'`);
    expect((await verifySchemaEquivalence(client)).errors.join(' ')).toContain("user.role' unexpected default");
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query(`UPDATE _prisma_migrations SET checksum='invalid'
      WHERE migration_name='20270102000000_team_identity'`);
    expect((await verifySchemaEquivalence(client)).errors).toContain('Invalid team identity migration history');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}, 30000);

it('requires explicit roles, owner binding, strong proof and strict input', async () => {
  await expect(
    database.pool.query(
      `INSERT INTO "user" (id,name,email,"updatedAt") VALUES ('missing','missing','missing@example.test',now())`,
    ),
  ).rejects.toMatchObject({ code: '23502' });
  await expect(manageTeam({ ...owner, role: 'MAINTAINER' }, invite)).rejects.toThrow(
    AuthorizationError,
  );
  await expect(manageTeam({ ...owner, sessionId: 'rb:stale' }, invite)).rejects.toThrow(
    AuthorizationError,
  );
  await expect(manageTeam({ ...owner, sessionId: randomUUID() }, invite)).rejects.toThrow(
    AuthorizationError,
  );
  await expect(manageTeam(owner, { ...invite, role: 'OWNER' })).rejects.toThrow();
  await expect(manageTeam(owner, { ...invite, email: owner.email.toUpperCase() })).rejects.toThrow(
    TeamConflict,
  );
  expect(await db.teamMember.count()).toBe(0);
  const stale = await db.session.create({
    data: {
      id: randomUUID(),
      userId: owner.id,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  try {
    await expect(manageTeam({ ...owner, sessionId: stale.id }, invite)).rejects.toMatchObject({
      code: 'SESSION_NOT_FRESH',
    });
    expect(await db.teamMember.count()).toBe(0);
  } finally {
    await db.session.delete({ where: { id: stale.id } });
  }
  const crossSite = new Request('https://office.test/api/team', {
    method: 'POST',
    headers: {
      origin: 'https://other.test',
      host: 'office.test',
      'content-type': 'application/json',
    },
    body: JSON.stringify(invite),
  });
  expect((await POST(crossSite)).status).toBe(403);
});

it('consumes the correct invitation and TOTP once then invalidates only this lawyer on policy change and suspension', async () => {
  const email = invite.email;
  const { token, memberId } = await issue(email);
  const begin = { operation: 'begin', token, email };
  await expect(enrollLawyer({ ...begin, email: owner.email })).rejects.toThrow(AuthorizationError);
  const setup = await enrollLawyer(begin);
  if (!setup.secret || !setup.token) throw new Error('no factor setup');
  await expect(enrollLawyer(begin)).rejects.toThrow(AuthorizationError);
  const code = await createOTP(base32.decode(setup.secret), { digits: 6, period: 30 }).totp();
  const finish = { operation: 'finish', email, token: setup.token, code, password: randomUUID() };
  await expect(enrollLawyer({ ...finish, role: 'OWNER' })).rejects.toThrow();
  const outcomes = await Promise.allSettled([enrollLawyer(finish), enrollLawyer(finish)]);
  const wins = outcomes.filter((r) => r.status === 'fulfilled');
  expect(wins).toHaveLength(1);
  expect(wins[0].value.backupCodes).toHaveLength(10);
  await expect(enrollLawyer(finish)).rejects.toThrow(AuthorizationError);
  const user = await db.user.findUniqueOrThrow({ where: { email }, include: { twoFactors: true } });
  expect(user).toMatchObject({
    role: 'LAWYER',
    twoFactorEnabled: true,
    emailVerified: false,
    twoFactors: [{ verified: true }],
  });
  expect(await db.user.count({ where: { role: 'OWNER' } })).toBe(1);
  expect(await db.teamMember.findUnique({ where: { id: memberId } })).toMatchObject({
    inviteHash: null,
    pendingFactor: null,
    status: 'ACTIVE',
  });
  const session = () =>
    db.session.create({
      data: {
        id: randomUUID(),
        token: randomUUID(),
        userId: user.id,
        expiresAt: new Date(Date.now() + 3600000),
      },
    });
  const active = await session();
  const key = { userId: user.id, sessionId: active.id };
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  await expect(db.$transaction((tx) => admitLawyerSession(tx, key))).rejects.toThrow(AuthorizationError);
  await recordStrongAuthProof(db, {
    ...key,
    credentialVersion: user.credentialVersion,
    method: 'password_totp',
    verifiedAt: new Date(),
    freshUntil: new Date(Date.now() + 540000),
  });
  await db.$transaction((tx) => admitLawyerSession(tx, key));
  await db.verification.deleteMany({ where: { identifier: 'strong-auth-proof:' + active.id } });
  const matter = await db.matter.create({
    data: {
      kind: 'LITIGATION',
      status: 'ACTIVE',
      fileCode: randomUUID(),
      title: 'ملف تجريبي',
      createdById: owner.id,
      updatedById: owner.id,
    },
  });
  await db.$transaction(async (tx) => {
    const scope = await lawyerScope(tx, key, 2);
    const item = await scope.forMatter(matter.id, 'office');
    item.assert('M01');
    expect(item.fields.identity).toBe(false);
    expect(() => item.assert('R07')).toThrow(AuthorizationError);
    const privateItem = await scope.forMatter(matter.id, 'financial');
    expect(() => privateItem.assert('M01')).toThrow(AuthorizationError);
  });
  await expect(db.$transaction((tx) => lawyerScope(tx, key, 1))).rejects.toThrow(TeamConflict);
  const browserToken = randomBytes(32).toString('base64url');
  const grant = await db.rememberedBrowser.create({
    data: {
      id: randomUUID(),
      tokenHash: hashRememberedBrowserToken(browserToken),
      userId: user.id,
      deviceLabel: 'test',
      authMethod: 'password_totp',
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  const linked = await session();
  await db.rememberedBrowserSession.create({
    data: { sessionId: linked.id, rememberedBrowserId: grant.id },
  });
  const linkedKey = { ...key, sessionId: linked.id };
  await expect(db.$transaction((tx) => lawyerScope(tx, linkedKey))).rejects.toThrow(AuthorizationError);
  const cookieName = process.env.BETTER_AUTH_URL?.startsWith('https:')
    ? REMEMBERED_BROWSER_COOKIE_HTTPS
    : REMEMBERED_BROWSER_COOKIE_HTTP;
  const headers = new Headers({ cookie: cookieName + '=' + browserToken });
  await db.$transaction((tx) => lawyerScope(tx, { ...linkedKey, headers }));

  const signInWithPasskey = () =>
    db.$transaction(async (tx) => {
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + 3600000);
      await tx.session.create({ data: { id, token: randomUUID(), userId: user.id, expiresAt } });
      await tx.verification.create({
        data: { id: randomUUID(), identifier: 'passkey-uv-session:' + id, value: 'no-step-up', expiresAt },
      });
      await admitLawyerSession(tx, { userId: user.id, sessionId: id });
    });
  await signInWithPasskey();
  await expect(signInWithPasskey()).rejects.toThrow(AuthorizationError);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(3);
  const update = { memberId, revision: 2, operation: 'policy', policy: presetPolicy('reader') };
  const edits = await Promise.allSettled([manageTeam(owner, update), manageTeam(owner, update)]);
  expect(edits.filter((e) => e.status === 'fulfilled')).toHaveLength(1);
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  expect(await db.verification.count({ where: { identifier: 'team-session-admission:' + active.id } })).toBe(0);
  expect(await db.rememberedBrowser.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
  await session();
  await manageTeam(owner, { memberId, revision: 3, operation: 'suspend' });
  expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  await manageTeam(owner, { memberId, revision: 4, operation: 'resume' });
  expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  expect(await db.session.count({ where: { userId: owner.id } })).toBe(1);
  const evidence = JSON.stringify([
    await db.auditEvent.findMany(),
    await manageTeam(owner, { operation: 'list' }),
  ]);
  for (const secret of [
    token,
    setup.secret,
    setup.token,
    finish.password,
    ...wins[0].value.backupCodes!,
  ])
    expect(evidence.includes(secret)).toBe(false);
}, 30000);

it('rejects stale, cancelled, expired and exhausted invitations without creating accounts', async () => {
  const email = 'other@example.test';
  const { token, memberId } = await issue(email);
  const claim = { operation: 'begin', email, token };
  await manageTeam(owner, { operation: 'cancel', memberId, revision: 1 });
  await expect(enrollLawyer(claim)).rejects.toThrow(AuthorizationError);
  const resent = await manageTeam(owner, { operation: 'reissue', memberId, revision: 2 });
  await expect(enrollLawyer(claim)).rejects.toThrow(AuthorizationError);
  if (!('token' in resent)) throw new Error('missing token');
  await db.teamMember.update({ where: { id: memberId }, data: { inviteUntil: new Date(0) } });
  await expect(enrollLawyer({ ...claim, token: resent.token })).rejects.toThrow(AuthorizationError);
  const valid = await manageTeam(owner, { operation: 'reissue', memberId, revision: 3 });
  if (!('token' in valid)) throw new Error('missing replacement');
  const setup = await enrollLawyer({ ...claim, token: valid.token });
  for (let i = 0; i < 5; i++) {
    await expect(
      enrollLawyer({
        operation: 'finish',
        email,
        token: setup.token,
        password: randomUUID(),
        code: 'x',
      }),
    ).rejects.toThrow(AuthorizationError);
  }
  expect(await db.teamMember.findUnique({ where: { id: memberId } })).toMatchObject({
    status: 'REVOKED',
    inviteHash: null,
    pendingFactor: null,
  });
  expect(await db.user.count({ where: { email } })).toBe(0);
});
