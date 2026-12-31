import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { visibleClient } from '@/lib/visible-entries';
import { changeRecovery, listTrash, RecoveryError, type RecoveryKind } from '@/modules/recovery';
import { createSyntheticActor } from '../helpers/party-test-helper';
import { createDedicatedTestDatabase } from '../helpers/test-db';

describe('Reversible mistaken entries', () => {
  let database: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let db: PrismaClient;
  let office: PrismaClient;
  const actor = createSyntheticActor({
    id: randomUUID(),
    sessionId: randomUUID(),
    name: 'اختبار',
    email: 'recovery@office.test',
    twoFactorVerified: true,
  });
  const by = { createdById: actor.id, updatedById: actor.id };
  const matter = () =>
    db.matter.create({
      data: {
        ...by,
        kind: 'LITIGATION',
        title: 'قضية تجريبية',
        fileCode: randomUUID(),
        status: 'ACTIVE',
      },
    });
  const command = (kind: RecoveryKind, id: string, version = 1) => ({
    kind,
    id,
    version,
    reason: 'خطأ تجريبي',
    idempotencyKey: randomUUID(),
  });
  const mark = (kind: RecoveryKind, id: string) =>
    changeRecovery(actor, command(kind, id), false, db);
  const restore = (kind: RecoveryKind, id: string) =>
    changeRecovery(actor, command(kind, id, 2), true, db);
  beforeAll(async () => {
    database = await createDedicatedTestDatabase();
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: database.url },
      stdio: 'pipe',
    });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.url }) });
    office = visibleClient(db);
    await db.user.create({
      data: {
        id: actor.id,
        name: actor.name,
        email: actor.email,
        role: 'OWNER',
        emailVerified: true,
      },
    });
  }, 120000);
  afterAll(async () => {
    await db?.$disconnect();
    await database?.drop();
  }, 60000);

  it('retains identifiers, filters direct reads, rejects writes, replays exactly once and protects stale versions', async () => {
    const { id, fileCode } = await matter();
    const req = command('Matter', id);
    const maintainer = { ...actor, role: 'MAINTAINER' as const };
    await expect(changeRecovery(maintainer, req, false, db)).rejects.toThrow(RecoveryError);
    await expect(listTrash(maintainer, '', 1, db)).rejects.toThrow(RecoveryError);
    await expect(changeRecovery(actor, { ...req, reason: '  ' }, false, db)).rejects.toThrow(
      RecoveryError
    );
    await changeRecovery(actor, req, false, db);
    await changeRecovery(actor, req, false, db);
    expect(await office.matter.findUnique({ where: { id } })).toBeNull();
    expect(await office.matter.count({ where: { fileCode } })).toBe(0);
    expect(await db.matter.findUnique({ where: { id } })).toMatchObject({
      fileCode,
      version: 2,
      trashedById: actor.id,
    });
    expect((await listTrash(actor, '', 1, db)).items).toContainEqual(
      expect.objectContaining({ kind: 'Matter', id, reason: req.reason })
    );
    await expect(
      db.task.create({ data: { ...by, title: 'متابعة', matterId: id } })
    ).rejects.toThrow();
    await expect(
      office.matter.update({ where: { id }, data: { title: 'تعديل' } })
    ).rejects.toThrow();
    await restore('Matter', id);
    await expect(changeRecovery(actor, req, false, db)).rejects.toThrow(RecoveryError);
    expect(await office.matter.findUnique({ where: { id } })).toMatchObject({
      fileCode,
      version: 3,
      trashReason: null,
    });
    expect(await db.auditEvent.count({ where: { entityId: id } })).toBe(2);
  });

  it('protects parent records and filters hearing rows, counts, predicates and reminder jobs', async () => {
    const { id: matterId } = await matter();
    const court = await db.court.create({ data: { ...by, name: 'تجريبي', code: 'R1' } });
    const proceeding = await db.proceeding.create({
      data: { ...by, matterId, courtId: court.id, instance: 'FIRST_INSTANCE', status: 'DRAFT' },
    });
    await expect(mark('Matter', matterId)).rejects.toThrow(RecoveryError);
    await mark('Proceeding', proceeding.id);
    expect(await office.proceeding.count({ where: { matterId } })).toBe(0);
    await restore('Proceeding', proceeding.id);
    const where = { id: proceeding.id };
    await db.proceeding.update({ where, data: { status: 'ACTIVE' } });
    await db.reminderRule.createMany({
      data: [{ eventType: 'HEARING', dayOffset: 1 }],
      skipDuplicates: true,
    });
    const hearingDate = new Date('2050-03-01');
    const { id } = await db.hearing.create({
      data: { ...by, proceedingId: proceeding.id, hearingDate },
    });
    await mark('Hearing', id);
    expect(
      await office.proceeding.findUnique({ where, include: { hearings: true, _count: true } })
    ).toMatchObject({ hearings: [], _count: { hearings: 0 } });
    expect(await office.proceeding.count({ where: { hearings: { some: { id } } } })).toBe(0);
    expect(await office.hearing.findUnique({ where: { id } })).toBeNull();
    await restore('Hearing', id);
    expect(await office.hearing.findUnique({ where: { id } })).toMatchObject({
      hearingDate,
      status: 'SCHEDULED',
    });
    expect(await db.jobRun.count({ where: { sourceId: id, status: 'PENDING' } })).toBe(1);
    await changeRecovery(actor, command('Hearing', id, 3), false, db);
    expect(await db.jobRun.count({ where: { sourceId: id, status: 'PENDING' } })).toBe(0);
    await db.hearing.create({ data: { ...by, proceedingId: proceeding.id, hearingDate } });
    await expect(changeRecovery(actor, command('Hearing', id, 4), true, db)).rejects.toThrow(
      RecoveryError
    );
    expect((await listTrash(actor, 'Hearing', 1, db)).total).toBe(1);
  });

  it('supports independent parties, tasks and draft deadlines and rejects linked or completed entries', async () => {
    const { id: matterId } = await matter();
    const party = await db.party.create({
      data: { ...by, name: 'تجربة', nameNormalized: 'تجربة', kind: 'PERSON' },
    });
    const deadline = await db.deadline.create({ data: { ...by, matterId, title: 'مسودة' } });
    const task = await db.task.create({ data: { ...by, title: 'مهمة' } });
    for (const [kind, id] of [
      ['Party', party.id],
      ['Deadline', deadline.id],
      ['Task', task.id],
    ] as const) {
      await mark(kind, id);
      expect((await listTrash(actor, kind, 1, db)).items[0].id).toBe(id);
      await restore(kind, id);
      expect((await listTrash(actor, kind, 1, db)).total).toBe(0);
    }
    const linked = await db.task.create({
      data: { ...by, title: 'مرتبطة', deadlineId: deadline.id, matterId },
    });
    await expect(mark('Task', linked.id)).rejects.toThrow(RecoveryError);
    await expect(
      changeRecovery(actor, command('Deadline', deadline.id, 3), false, db)
    ).rejects.toThrow(RecoveryError);
    const done = await db.task.create({
      data: {
        ...by,
        title: 'منتهية',
        status: 'DONE',
        completedAt: new Date(),
        completedById: actor.id,
      },
    });
    await expect(mark('Task', done.id)).rejects.toThrow(RecoveryError);
  });

  it('commits only one transition across competing tabs', async () => {
    const { id } = await matter();
    const outcomes = await Promise.allSettled([mark('Matter', id), mark('Matter', id)]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { entityId: id } })).toBe(1);
  });
});
