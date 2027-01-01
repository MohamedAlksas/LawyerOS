import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { getMatterDetailExtras } from '@/modules/matters/matter-detail-read-service';
import { getTodayOverview } from '@/modules/productivity';
import { listTodaySection } from '@/modules/productivity/today-sections';
import { createSyntheticActor, createSyntheticMaintainer, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';

it('D: guarded Cairo day totals, deduplicated previews and complete bounded lists', async () => {
  setupTestEncryptionKeys();
  const actor = createSyntheticActor();
  const db = getPrismaClient();
  const now = new Date('2009-01-14T22:10:00Z'); // 15 January in Cairo
  const today = new Date('2009-01-15T00:00:00Z');
  const past = new Date('2009-01-12T00:00:00Z');
  const next = new Date('2009-01-16T00:00:00Z');
  const id = randomUUID().slice(0, 8);
  const audit = { createdById: actor.id, updatedById: actor.id };
  await expect(listTodaySection(createSyntheticMaintainer(), 'tasks', 1, now)).rejects.toThrow();
  const matter = await db.matter.create({ data: {
    ...audit, fileCode: 'LO-D-' + id, title: 'قضية اختبار', kind: 'LITIGATION', status: 'ACTIVE',
  } });
  const courtIds: string[] = [];
  try {
    const court = await db.court.create({ data: { ...audit, name: 'محكمة اختبار ' + id } });
    courtIds.push(court.id);
    const proceeding = await db.proceeding.create({ data: {
      ...audit, matterId: matter.id, courtId: court.id, instance: 'FIRST_INSTANCE',
      numberText: '010', yearLabel: '2009', registerType: 'مدني', status: 'ACTIVE',
    } });
    const zero = await getTodayOverview(actor, { now });
    expect(zero.cairoToday).toBe('2009-01-15');
    expect(zero.agenda.hearings).toHaveLength(0);
    const linked = { ...audit, matterId: matter.id };
    const task = (i: number) => ({ ...linked, title: 'مهمة ' + i, dueDate: today });
    await db.task.createMany({ data: Array.from({ length: 200 }, (_, i) => task(i)) });
    const atCap = await getTodayOverview(actor, { now });
    expect(atCap.agenda.datedTasks).toHaveLength(200);
    expect(atCap.agenda.dailyOverflow?.tasks).toBeUndefined();
    await db.task.createMany({ data: [
      ...Array.from({ length: 105 }, (_, i) => task(i + 200)),
      { ...task(305), dueDate: next },
      { ...task(306), dueDate: null },
    ] });
    await db.deadline.createMany({ data: Array.from({ length: 204 }, (_, i) => ({
      ...linked, title: 'موعد ' + i, dueDate: i === 203 ? today : past,
      status: 'CONFIRMED' as const, source: 'اختبار', basisNotes: 'مراجعة',
      confirmedById: actor.id, confirmedByName: actor.name, confirmedAt: now,
    })) });
    await db.hearing.createMany({ data: Array.from({ length: 120 }, (_, i) => ({
      ...audit, proceedingId: proceeding.id, hearingDate: today, hearingTime: i === 0 ? '11:30' : null,
      status: 'SCHEDULED' as const,
    })) });
    const history = await getMatterDetailExtras(actor, matter.id);
    expect(history.hearingCount).toBe(120);
    expect(history.hearings).toHaveLength(100);
    await db.hearing.createMany({ data: Array.from({ length: 81 }, () => ({
      ...audit, proceedingId: proceeding.id, hearingDate: today, status: 'SCHEDULED' as const,
    })) });
    const { agenda, operatingAlerts } = await getTodayOverview(actor, { now });
    expect(agenda.dailyOverflow).toMatchObject({ hearings: 201, untimed: 200, deadlines: 204, tasks: 305 });
    expect(agenda.dailyOverflow?.undated).toBeUndefined();
    expect(agenda.overdueDeadlines).toHaveLength(200);
    expect(agenda.confirmedDeadlines).toHaveLength(1);
    expect(operatingAlerts.overdueDeadlinesCount).toBe(203);
    expect(agenda.datedTasks).toHaveLength(200);
    for (const [section, total] of [['tasks', 305], ['deadlines', 204], ['hearings', 201], ['untimed', 200]] as const) {
      const ids = new Set<string>();
      for (let page = 1; page <= Math.ceil(total / 50); page++) {
        const results = await listTodaySection(actor, section, page, now);
        expect(results.hasNext).toBe(page * 50 < total);
        expect(results.rows.length).toBeLessThanOrEqual(50);
        results.rows.forEach(row => ids.add(row.id));
      }
      expect(ids.size).toBe(total);
    }
  } finally {
    await cleanupMatterFixtures(db, [matter.id]);
    await cleanupReferenceFixtures(db, { courtIds });
  }
}, 30_000);
