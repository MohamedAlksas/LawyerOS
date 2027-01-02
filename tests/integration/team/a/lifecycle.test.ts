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
import {
  admitLawyerSession,
  lawyerScope,
  recoverLawyerSession,
} from '@/modules/identity/team/access';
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
    expect((await verifySchemaEquivalence(client)).errors.join(' ')).toContain(
      "user.role' unexpected default",
    );
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query(`UPDATE _prisma_migrations SET checksum='invalid'
      WHERE migration_name='20270102000000_team_identity'`);
    expect((await verifySchemaEquivalence(client)).errors).toContain(
      'Invalid team identity migration history',
    );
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
  const key = { userId: user.id, sessionId: active.id, headers: new Headers() };
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  await expect(db.$transaction((tx) => admitLawyerSession(tx, key))).rejects.toThrow(
    AuthorizationError,
  );
  await recordStrongAuthProof(db, {
    ...key,
    credentialVersion: user.credentialVersion,
    method: 'password_totp',
    verifiedAt: new Date(),
    freshUntil: new Date(Date.now() + 540000),
  });
  const login = await db.$transaction((tx) => admitLawyerSession(tx, key));
  const cookie = login.profileCookie!;
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'strict', path: '/' });
  const profile = cookie.name + '=' + cookie.value;
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  key.headers.set('cookie', profile + 'x');
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  key.headers.set('cookie', profile);
  await db.$transaction(async (tx) => {
    const scope = await lawyerScope(tx, key);
    scope.assertCanCreateMatter();
  });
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
  await expect(db.$transaction((tx) => lawyerScope(tx, linkedKey))).rejects.toThrow(
    AuthorizationError,
  );
  const cookieName = process.env.BETTER_AUTH_URL?.startsWith('https:')
    ? REMEMBERED_BROWSER_COOKIE_HTTPS
    : REMEMBERED_BROWSER_COOKIE_HTTP;
  const headers = new Headers({ cookie: cookieName + '=' + browserToken });
  const trusted = await db.$transaction((tx) => admitLawyerSession(tx, { ...linkedKey, headers }));
  const second = trusted.profileCookie!;
  headers.set('cookie', headers.get('cookie') + '; ' + second.name + '=' + second.value);
  await db.$transaction((tx) => lawyerScope(tx, { ...linkedKey, headers }));

  const signInWithPasskey = (headers?: Headers) =>
    db.$transaction(async (tx) => {
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + 3600000);
      await tx.session.create({ data: { id, token: randomUUID(), userId: user.id, expiresAt } });
      await tx.verification.create({
        data: {
          id: randomUUID(),
          identifier: 'passkey-uv-session:' + id,
          value: 'no-step-up',
          expiresAt,
        },
      });
      await admitLawyerSession(tx, { userId: user.id, sessionId: id, headers });
      return id;
    });
  await signInWithPasskey();
  await signInWithPasskey(key.headers);
  const sibling = await signInWithPasskey(headers);
  const duplicate = new Headers({ cookie: profile + '; ' + profile });
  await expect(signInWithPasskey(duplicate)).rejects.toThrow(AuthorizationError);
  await expect(db.$transaction((tx) => lawyerScope(tx, { ...key, headers }))).rejects.toThrow(
    AuthorizationError,
  );
  await expect(signInWithPasskey()).rejects.toThrow(AuthorizationError);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(5);
  const cmd = { memberId, revision: 2 };
  const view = await manageTeam(owner, { ...cmd, operation: 'sessions' });
  if (!('devices' in view) || !view.devices) throw new Error('inventory missing');
  expect(view.devices).toHaveLength(3);
  expect(view.sessions).toHaveLength(5);
  expect(JSON.stringify(view)).not.toContain(browserToken);
  expect(JSON.stringify(view)).not.toContain(second.value);
  expect(JSON.stringify(view)).not.toContain(active.id);
  const deviceId = view.devices.find((d) => d.remembered)!.deviceId;
  const revokeDevice = { ...cmd, operation: 'revokeDevice', deviceId };
  await expect(manageTeam(owner, { ...revokeDevice, revision: 1 })).rejects.toThrow(TeamConflict);
  await expect(manageTeam(owner, { ...revokeDevice, deviceId: '0'.repeat(64) })).rejects.toThrow(
    TeamConflict,
  );
  await manageTeam(owner, revokeDevice);
  await expect(manageTeam(owner, revokeDevice)).rejects.toThrow(TeamConflict);
  expect(await db.session.count({ where: { id: { in: [sibling, linked.id] } } })).toBe(0);
  expect(await db.rememberedBrowser.count({ where: { id: grant.id, revokedAt: null } })).toBe(0);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(3);
  await db.$transaction((tx) => lawyerScope(tx, key));
  const update = { memberId, revision: 2, operation: 'policy', policy: presetPolicy('reader') };
  const edits = await Promise.allSettled([manageTeam(owner, update), manageTeam(owner, update)]);
  expect(edits.filter((e) => e.status === 'fulfilled')).toHaveLength(1);
  await expect(db.$transaction((tx) => lawyerScope(tx, key))).rejects.toThrow(AuthorizationError);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  expect(
    await db.verification.count({ where: { identifier: 'team-session-admission:' + active.id } }),
  ).toBe(0);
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

async function enrollFixture() {
  const email = randomUUID() + '@example.test';
  const { memberId, token } = await issue(email);
  const setup = await enrollLawyer({ operation: 'begin', email, token });
  const code = await createOTP(base32.decode(setup.secret!), { digits: 6, period: 30 }).totp();
  const password = randomUUID();
  const result = await enrollLawyer({
    operation: 'finish',
    email,
    token: setup.token,
    code,
    password,
  });
  const user = await db.user.findUniqueOrThrow({ where: { email } });
  return { userId: user.id, memberId, password, codes: result.backupCodes! };
}

it('admits exactly one concurrent recovery, rejects forged evidence, blocks trust and never grants step-up', async () => {
  const { userId, memberId, password, codes } = await enrollFixture();
  const credentials = { password, code: codes[0] };
  const grant = await db.rememberedBrowser.create({
    data: {
      id: randomUUID(),
      userId,
      tokenHash: randomUUID(),
      deviceLabel: 'test',
      authMethod: 'password_totp',
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  await expect(recoverLawyerSession(userId, { ...credentials, remember: true })).rejects.toThrow(
    AuthorizationError,
  );
  await expect(
    recoverLawyerSession(userId, { ...credentials, password: randomUUID() }),
  ).rejects.toThrow(AuthorizationError);
  expect(await db.session.count({ where: { userId } })).toBe(0);
  const attempts = await Promise.allSettled([
    recoverLawyerSession(userId, credentials),
    recoverLawyerSession(userId, credentials),
  ]);
  const wins = attempts.filter((x) => x.status === 'fulfilled');
  expect(wins).toHaveLength(1);
  const { sessionId, profileCookie: cookie, token } = wins[0].value;
  const blocked = { userId, sessionId };
  await expect(db.$transaction((tx) => admitLawyerSession(tx, blocked))).rejects.toThrow(
    AuthorizationError,
  );
  const headers = new Headers({ cookie: cookie!.name + '=' + cookie!.value });
  await db.$transaction((tx) => lawyerScope(tx, { sessionId, userId, headers }));
  expect(await db.session.count({ where: { userId } })).toBe(1);
  expect(await db.rememberedBrowser.count({ where: { id: grant.id, revokedAt: null } })).toBe(0);
  expect(
    await db.verification.count({ where: { identifier: 'strong-auth-proof:' + sessionId } }),
  ).toBe(0);
  await expect(recoverLawyerSession(userId, credentials)).rejects.toThrow(AuthorizationError);
  const events = await db.auditEvent.findMany({
    where: { entityId: memberId, action: 'TEAM_RECOVERY_CODE_USED' },
  });
  expect(events).toHaveLength(1);
  // The previous two replays count towards the five-attempt lock.
  for (let i = 0; i < 3; i++)
    await expect(recoverLawyerSession(userId, credentials)).rejects.toThrow(AuthorizationError);
  await expect(recoverLawyerSession(userId, { password, code: codes[1] })).rejects.toThrow(
    AuthorizationError,
  );
  expect(
    (await db.twoFactor.findFirstOrThrow({ where: { userId } })).lockedUntil!.getTime(),
  ).toBeGreaterThan(Date.now());
  await db.twoFactor.updateMany({ where: { userId }, data: { lockedUntil: new Date(0) } });
  for (const secret of [token, password, codes[0], cookie!.value])
    expect(JSON.stringify(events).includes(secret)).toBe(false);
  await manageTeam(owner, { operation: 'suspend', memberId, revision: 2 });
  await expect(recoverLawyerSession(userId, { password, code: codes[1] })).rejects.toThrow(
    AuthorizationError,
  );
}, 30000);

it('authorizes creation without an existing matter and records only scoped, redacted entity changes atomically', async () => {
  const { userId, memberId, password, codes } = await enrollFixture();
  async function signIn(code: string) {
    const login = await recoverLawyerSession(userId, { password, code });
    const cookie = login.profileCookie!;
    return {
      userId,
      sessionId: login.sessionId,
      headers: new Headers({ cookie: cookie.name + '=' + cookie.value }),
    };
  }
  const key = await signIn(codes[0]);
  const audit = { createdById: userId, updatedById: userId };
  const matter = await db.$transaction(async (tx) => {
    const scope = await lawyerScope(tx, key);
    scope.assertCanCreateMatter();
    const created = await tx.matter.create({
      data: { ...audit, fileCode: randomUUID(), kind: 'LITIGATION', title: 'اختبار' },
    });
    const item = await scope.forMatter(created.id, 'office');
    expect(() => item.assert('M02')).toThrow(AuthorizationError);
    await item.record({
      action: 'M02',
      entityId: created.id,
      version: 1,
      requestId: randomUUID(),
      fields: ['title'],
    });
    return created;
  });
  const matterId = matter.id;
  const task = await db.task.create({
    data: { ...audit, matterId, title: 'test', teamAssignments: { create: { memberId } } },
  });
  const document = await db.document.create({
    data: { ...audit, matterId, title: 'test', titleNormalized: 'test', documentType: 'EVIDENCE' },
  });
  const taskChange = {
    action: 'T05' as const,
    entityId: task.id,
    version: 2,
    requestId: randomUUID(),
    fields: ['priority'],
    transition: { field: 'priority' as const, before: 'NORMAL', after: 'HIGH' },
  };
  const docChange = {
    action: 'D06' as const,
    entityId: document.id,
    version: 1,
    requestId: randomUUID(),
    fields: ['title'],
  };
  await db.$transaction(async (tx) => {
    const scope = await lawyerScope(tx, key);
    const item = await scope.forMatter(matterId, 'office');
    await expect(item.record(docChange)).rejects.toThrow(AuthorizationError);
    await tx.document.update({ where: { id: document.id }, data: { teamVisibility: 'SHARED' } });
    await item.record(docChange);
    await expect(item.record({ ...docChange, entityId: task.id })).rejects.toThrow(
      AuthorizationError,
    );
    await expect(item.record({ ...docChange, fields: ['password'] })).rejects.toThrow(
      AuthorizationError,
    );
    await expect(item.record({ ...docChange, version: 2 })).rejects.toThrow(TeamConflict);
    await expect(item.record({ ...docChange, action: 'D07' })).rejects.toThrow(AuthorizationError);
    await expect(
      item.record({ ...docChange, fields: ['title'], raw: 'private' } as typeof docChange),
    ).rejects.toThrow();
    const other = await tx.matter.create({
      data: { ...audit, fileCode: randomUUID(), kind: 'LITIGATION', title: 'other' },
    });
    const foreign = await scope.forMatter(other.id, 'office');
    await expect(foreign.record(docChange)).rejects.toThrow(AuthorizationError);
    await tx.task.update({ where: { id: task.id }, data: { priority: 'HIGH', version: 2 } });
    await expect(item.record({ ...taskChange, action: 'T06' })).rejects.toThrow(AuthorizationError);
    await expect(
      item.record({ ...taskChange, transition: { ...taskChange.transition, before: 'private' } }),
    ).rejects.toThrow(AuthorizationError);
    await item.record(taskChange);
  });
  expect(
    await db.auditEvent.findMany({ where: { requestId: taskChange.requestId } }),
  ).toMatchObject([
    {
      entityType: 'Task',
      entityId: task.id,
      userId,
      changedFields: {
        matterId,
        transition: taskChange.transition,
        fields: ['priority'],
        version: 2,
      },
    },
  ]);
  expect(await db.auditEvent.findMany({ where: { requestId: docChange.requestId } })).toMatchObject(
    [
      {
        entityType: 'Document',
        entityId: document.id,
        userId,
        changedFields: { matterId, fields: ['title'] },
      },
    ],
  );
  const requestId = randomUUID();
  await expect(
    db.$transaction(async (tx) => {
      const item = await (await lawyerScope(tx, key)).forMatter(matterId, 'office');
      await item.record({ ...docChange, requestId });
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await db.auditEvent.count({ where: { requestId } })).toBe(0);
  const limited = presetPolicy('office');
  limited.grants.M01 = 'assigned';
  await manageTeam(owner, { operation: 'policy', memberId, revision: 2, policy: limited });
  const restricted = await signIn(codes[1]);
  await db.$transaction(async (tx) => {
    const scope = await lawyerScope(tx, restricted);
    expect(() => scope.assertCanCreateMatter()).toThrow(AuthorizationError);
  });
}, 30000);
